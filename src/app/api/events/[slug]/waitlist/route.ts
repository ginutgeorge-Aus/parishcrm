import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { z } from "zod"
import { encrypt, hmacEmail } from "@/lib/crypto"
import { formTokenNonce, verifyFormToken } from "@/lib/formToken"
import { spendFormNonce, purgeExpiredFormNonces } from "@/lib/formNonce"
import { FORM_ALREADY_SUBMITTED_MESSAGE } from "@/lib/formNonceMessages"
import { verifyTurnstile } from "@/lib/turnstile"
import { eventPostThrottle } from "@/lib/eventRateLimit"
import { rateKeyFromRequest, auditIpFromRequest } from "@/lib/clientIp"
import { exceedsBodyLimit } from "@/lib/bodyLimit"
import { isRegistrationClosed } from "@/lib/eventClose"
import { featureNotFound } from "@/lib/featureFlags"

const MAX_BODY_BYTES = 100 * 1024

const BodySchema = z.object({
  ticketTypeId: z.number().int().positive(),
  name: z.string().min(1).max(100, "Name must be 100 characters or fewer"),
  email: z.string().email("Invalid email address").max(255, "Email must be 255 characters or fewer"),
  website: z.string().max(200, "Request field must be 200 characters or fewer").optional(),
  formToken: z.string().max(200, "Request field must be 200 characters or fewer").optional(),
  // Optional Cloudflare Turnstile response — only verified when
  // TURNSTILE_SECRET_KEY is configured; otherwise ignored (off by default).
  // Same defence-in-depth gate as the sibling register endpoint.
  turnstileToken: z.string().max(2048, "Verification token must be 2,048 characters or fewer").optional(),
})

// Event no longer accepting waitlist joins — past its close date or explicitly
// closed. Split out of POST() so the handler's early-exit gate reads as one step.
function eventCloseResponse(event: {
  date: Date | null
  endDate: Date | null
  registrationClosed: boolean
  registrationDeadline: Date | null
}): NextResponse | null {
  const closesAt = event.endDate ?? event.date
  if (closesAt && closesAt < new Date()) return NextResponse.json({ error: "Event not found" }, { status: 404 })
  if (isRegistrationClosed(event)) {
    return NextResponse.json({ error: "Registration for this event is closed." }, { status: 400 })
  }
  return null
}

/** Token scope for the waitlist form: its nonce is independent of the registration form's, so joining a waitlist never spends the registration token. */
const waitlistFormScope = (slug: string) => `event:${slug}:waitlist`

// Honeypot + signed timing token + optional CAPTCHA, in that order — same
// defence-in-depth gate as the sibling register endpoint. Returns the
// rejection response, or null when all three checks pass.
async function antiBotRejection(
  website: string | undefined,
  formToken: string | undefined,
  slug: string,
  turnstileToken: string | undefined,
  remoteIp: string | undefined,
): Promise<NextResponse | null> {
  if (website && website.trim().length > 0) return NextResponse.json({ error: "Waitlist failed" }, { status: 400 })
  switch (verifyFormToken(formToken, Date.now(), waitlistFormScope(slug), { requireNonce: true })) {
    case "ok":
      break
    case "tooFast":
      return NextResponse.json({ error: "Waitlist failed" }, { status: 400 })
    default: // missing | bad | expired
      return NextResponse.json({ error: "Your session expired. Please refresh the page and try again." }, { status: 400 })
  }

  // Optional CAPTCHA: defence-in-depth, same gate as register.
  // No-op unless TURNSTILE_SECRET_KEY is configured; when enabled, a missing/
  // invalid token is rejected like the honeypot — generic error, no hint which
  // check failed.
  if (!(await verifyTurnstile(turnstileToken, remoteIp))) {
    return NextResponse.json({ error: "Waitlist failed" }, { status: 400 })
  }
  return null
}

// Server-side parity with the public page's waitlist gate: only an
// actually sold-out ticket type may be waitlisted. `sold` counts non-CANCELLED
// quantity — the same rule as EVENT_CAPACITY_INCLUDE and the public page's
// `soldOutTypes` (capacity !== null && sold >= capacity). An unlimited type
// (capacity null) or one with spare seats is never sold out → register instead.
async function notSoldOutResponse(
  ticketTypeId: number,
  ticketType: { id: number; capacity: number | null } | undefined,
): Promise<NextResponse | null> {
  if (!ticketType) {
    return NextResponse.json({ error: "Invalid ticket type" }, { status: 400 })
  }
  const soldAgg = await prisma.registrationItem.aggregate({
    where: { ticketTypeId, registration: { paymentStatus: { not: "CANCELLED" } } },
    _sum: { quantity: true },
  })
  const sold = soldAgg._sum.quantity ?? 0
  if (ticketType.capacity === null || sold < ticketType.capacity) {
    return NextResponse.json(
      { error: "This ticket type still has seats available; please register instead." },
      { status: 400 },
    )
  }
  return null
}

/**
 * Blind index dedupes joins without decrypting: email is stored with a random
 * IV so the ciphertext differs each time, but hmacEmail is deterministic. The
 * @@unique(eventId, ticketTypeId, emailHash) rejects a repeat join ( A1).
 */
async function createWaitlistEntry(
  eventId: number,
  ticketTypeId: number,
  name: string,
  email: string,
  nonce: string,
): Promise<NextResponse> {
  // Single use: one rendered form can join the waitlist once. The nonce spend and the write share one
  // transaction: a failed write rolls the spend back (form stays resubmittable, no best-effort release
  // that could itself fail). A repeat join inserts nothing (skipDuplicates) but commits, keeping it spent.
  const spent = await prisma.$transaction(async (tx) => {
    if (!(await spendFormNonce(tx, nonce))) return false
    await tx.waitlist.createMany({
      data: [{
        eventId,
        ticketTypeId,
        name: name.trim(),
        email: encrypt(email),
        emailHash: hmacEmail(email),
      }],
      // Already on this waitlist: treat as success so we don't leak membership or
      // surface a scary error for a harmless repeat submit.
      skipDuplicates: true,
    })
    return true
  })
  // Waitlist-only traffic never reaches the registration persist purge, so expired rows are cleared here.
  if (spent) purgeExpiredFormNonces()
  if (!spent) return NextResponse.json({ error: FORM_ALREADY_SUBMITTED_MESSAGE }, { status: 400 })
  return NextResponse.json({ ok: true })
}

/**
 * Public, unauthenticated. Rate-limited 10 req/min/IP.
 *
 * Body (JSON): { ticketTypeId: number, name, email, website?, formToken?,
 * turnstileToken? } — `website`/`formToken`/`turnstileToken` are bot-protection
 * fields (honeypot + signed timing token + optional CAPTCHA), not waitlist data.
 *
 * Responses: `200 { ok: true }` (also returned on a harmless repeat join) |
 * `400 { error: string }` | `404` (event/ticket type not found, or Events turned off) | `413` (body
 * too large) | `429` (rate limited).
 */
export async function POST(req: NextRequest, props: { params: Promise<{ slug: string }> }) {
  const params = await props.params
  const ip = rateKeyFromRequest(req)
  const throttled = await eventPostThrottle("waitlist", ip)
  if (throttled) return throttled
  const off = await featureNotFound("events")
  if (off) return off
  if (exceedsBodyLimit(req, MAX_BODY_BYTES)) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 })
  }

  const event = await prisma.event.findUnique({
    where: { slug: params.slug },
    select: { id: true, isPublished: true, date: true, endDate: true, registrationClosed: true, registrationDeadline: true, ticketTypes: { select: { id: true, capacity: true } } },
  })
  if (!event?.isPublished) return NextResponse.json({ error: "Event not found" }, { status: 404 })
  const closeResponse = eventCloseResponse(event)
  if (closeResponse) return closeResponse

  let json: unknown
  try {
    json = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }

  const parsed = BodySchema.safeParse(json)
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 })
  const { ticketTypeId, name, email, website, formToken, turnstileToken } = parsed.data

  const botRejection = await antiBotRejection(website, formToken, params.slug, turnstileToken, auditIpFromRequest(req))
  if (botRejection) return botRejection

  const ticketType = event.ticketTypes.find(t => t.id === ticketTypeId)
  const soldOutError = await notSoldOutResponse(ticketTypeId, ticketType)
  if (soldOutError) return soldOutError

  // verifyFormToken (requireNonce) returned "ok" above, so the token carries a nonce.
  return createWaitlistEntry(event.id, ticketTypeId, name, email, formTokenNonce(formToken as string) as string)
}
