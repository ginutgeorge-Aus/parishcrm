import { ROSTER_RESPOND_TOKEN_RE } from "@/lib/rosterRespondPath"

/**
 * Shape of every token an unauthenticated route or action accepts, by kind. Each pattern matches
 * exactly what that kind's generator mints (alphabet and length), so no valid token is rejected.
 * Pure and client-safe. A malformed value must be refused before any DB query or rate-limit bucket.
 *
 * - registration: "REG-" + uppercase hex (mintRegistrationToken: 32 chars, legacy 12; upper bound leaves room)
 * - fundraiser: base64url entry token (mintEntryToken: 24 chars; historical bound 1-64 kept)
 * - volunteer: 18 random bytes, 24 base64url chars (generateVolunteerToken)
 * - venueCalendar: 24 random bytes, 32 base64url chars (mintCalendarToken)
 * - familyInvite: 32 random bytes, 43 base64url chars; last char carries 2 unused zero bits so only [048AEIMQUYcgkosw] (generateInviteToken)
 * - rosterFeed: 24 random bytes, 32 base64url chars (mintRosterFeedToken)
 * - rosterRespond: signed "payload.signature" token (issueRosterToken), capped at 512 chars
 */
export const PUBLIC_TOKEN_RES = {
  registration: /^REG-[0-9A-F]{12,64}$/,
  fundraiser: /^[A-Za-z0-9_-]{1,64}$/,
  volunteer: /^[A-Za-z0-9_-]{24}$/,
  venueCalendar: /^[A-Za-z0-9_-]{32}$/,
  familyInvite: /^[A-Za-z0-9_-]{42}[048AEIMQUYcgkosw]$/,
  rosterFeed: /^[A-Za-z0-9_-]{32}$/,
  rosterRespond: ROSTER_RESPOND_TOKEN_RE,
} as const satisfies Record<string, RegExp>

export type PublicTokenKind = keyof typeof PUBLIC_TOKEN_RES

/**
 * Runtime guard for an untrusted public token. TypeScript types vanish at runtime, so a caller can
 * send an object, array or oversized string that would otherwise reach Prisma or a rate-limit key.
 * @param kind which token generator's shape to require
 * @param v the untrusted value (route param, search param or action argument)
 * @returns true only for a string of the exact shape that kind mints
 */
export function isPublicToken(kind: PublicTokenKind, v: unknown): v is string {
  return typeof v === "string" && PUBLIC_TOKEN_RES[kind].test(v)
}
