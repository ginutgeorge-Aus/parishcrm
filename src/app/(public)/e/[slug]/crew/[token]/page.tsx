import { headers } from "next/headers"
import { prisma } from "@/lib/prisma"
import { rateLimit } from "@/lib/rateLimit"
import { rateKeyFromHeaders } from "@/lib/clientIp"
import { notFound } from "next/navigation"
import type { Metadata } from "next"
import { fillRates } from "@/lib/reports/eventAnalytics"
import { toFloat } from "@/lib/utils"
import { VolunteerView } from "@/components/events/VolunteerView"
import { hashToken } from "@/lib/tokenHash"
import { isPublicToken } from "@/lib/publicToken"
import { isEventEnded } from "@/lib/eventClose"

// Always current; never cached or indexed. The token is the only secret, so the
// page must not be crawled/archived. The link also expires once a one-off event is over (AUD-4-14).
export const dynamic = "force-dynamic"
export const metadata: Metadata = {
  title: "Event bookings",
  robots: { index: false, follow: false },
}

// The token is the only secret, so throttle guessing per client (same shape as the fundraiser page, #3312).
const LOOKUP_LIMIT = 20
const LOOKUP_WINDOW_MS = 60_000

type Props = { params: Promise<{ slug: string; token: string }> }

export default async function CrewPage({ params }: Readonly<Props>) {
  const { slug, token } = await params

  // Resolve by token (the secret). Selects attendee-facing fields only: registrant first/last names,
  // payment status and total amount, ticket types. It does NOT select email/phone/customAnswers/attendee rows,
  // but names and amounts are still personal data, hence the expiry below.
  // A null/empty token never matches (the column holds a digest or null), and an ended event 404s.
  if (!isPublicToken("volunteer", token)) notFound()
  if (!await rateLimit(`crew-page:${rateKeyFromHeaders(await headers())}`, LOOKUP_LIMIT, LOOKUP_WINDOW_MS)) notFound()
  // The column holds a SHA-256 digest of the token; legacy raw tokens are no longer accepted (#800).
  const event = await prisma.event.findFirst({
    where: { volunteerToken: hashToken(token) },
    select: {
      title: true,
      date: true,
      endDate: true,
      slug: true,
      ticketTypes: {
        select: {
          name: true,
          capacity: true,
          // CANCELLED releases seats — exclude from fill counts (matches capacity).
          registrationItems: {
            where: { registration: { paymentStatus: { not: "CANCELLED" } } },
            select: { quantity: true },
          },
        },
      },
      registrations: {
        where: { paymentStatus: { not: "CANCELLED" } },
        select: {
          firstName: true,
          lastName: true,
          paymentStatus: true,
          totalAmount: true,
          items: { select: { quantity: true, ticketType: { select: { name: true } } } },
        },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      },
    },
  })

  // Slug is validated to match so a token can't be surfaced under an arbitrary
  // path; the token remains the actual gate.
  if (event?.slug !== slug) notFound()
  if (isEventEnded(event)) notFound()

  return (
    <VolunteerView
      title={event.title}
      date={event.date}
      fills={fillRates(event.ticketTypes)}
      registrations={event.registrations.map((r) => ({
        firstName: r.firstName,
        lastName: r.lastName,
        paymentStatus: r.paymentStatus,
        totalAmount: toFloat(r.totalAmount),
        items: r.items,
      }))}
    />
  )
}
