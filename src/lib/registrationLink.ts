import { randomBytes } from "node:crypto"
import type { Prisma } from "@/lib/generated/prisma/client"
import { SendOutcome } from "@/lib/generated/prisma/enums"
import { PUBLIC_TOKEN_RES } from "@/lib/publicToken"

/** How long a registration receipt / pay-now link stays valid after registration (or after the last staff reminder). */
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** Registration public tokens are minted as "REG-" + 32 hex chars (128 bits; legacy 12-char tokens still resolve); the upper bound leaves room for a longer token. */
export const REGISTRATION_TOKEN_RE = PUBLIC_TOKEN_RES.registration

/**
 * Mint a registration public token: "REG-" + 32 uppercase hex chars (128-bit CSPRNG), matching REGISTRATION_TOKEN_RE.
 * @returns a new opaque token
 */
export function mintRegistrationToken(): string {
  return "REG-" + randomBytes(16).toString("hex").toUpperCase()
}

/** Shown when a pay-now link is malformed, unknown or past its 30-day window; gives the attendee a way forward. */
export const REGISTRATION_LINK_EXPIRED_MESSAGE =
  "This payment link is invalid or has expired. Please contact the church office to get a new link."

/**
 * Runtime guard for a public event slug argument. TypeScript types vanish at runtime, so a caller
 * can send an object (e.g. `{ not: "" }`) that Prisma would treat as a filter.
 * @param slug the untrusted slug argument
 * @returns true when it is a string
 */
export function isSlugArg(slug: unknown): slug is string {
  return typeof slug === "string"
}

/**
 * Earliest createdAt / reminder sentAt a token lookup will still match.
 * @returns the cut-off date, 30 days ago
 */
function tokenExpiryFloor(): Date {
  return new Date(Date.now() - TOKEN_TTL_MS)
}

/**
 * Prisma `where` for a public, event-scoped registration link lookup. The link expires 30 days after
 * registration unless a successful staff payment reminder was sent inside the same window, which
 * re-authorises it for a fresh 30 days. Shared by the success page and the pay-now action so an
 * expired link cannot start a checkout.
 * @param publicToken the registration's opaque token (already shape-checked by the caller)
 * @param eventId the event the registration must belong to
 * @returns the registration filter
 */
export function registrationLinkWhere(publicToken: string, eventId: number): Prisma.RegistrationWhereInput {
  const linkFloor = tokenExpiryFloor()
  return {
    publicToken,
    eventId,
    OR: [
      { createdAt: { gte: linkFloor } },
      { paymentReminders: { some: { status: SendOutcome.SUCCESS, sentAt: { gte: linkFloor } } } },
    ],
  }
}
