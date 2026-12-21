import { clearanceStatus, type ClearanceStatus } from "@/lib/clearanceStatus"

/** The slice of a person's WWCC row the warning needs. */
type WwccRow = { expiresAt: Date | null; verifiedAt: Date | null } | null

/**
 * AUD-5-37: why a roll-marker login should be checked, or null when it looks fine. Informational only:
 * nothing is blocked. A login with no linked person has unknown clearance; a linked person is
 * flagged when their WWCC is missing, unverified or expired (EXPIRING is still valid, so no warning).
 * @param linked whether the login is linked to a person record
 * @param wwcc the linked person's WWCC row, or null when they have none
 * @param today Sydney calendar date at UTC midnight
 */
export function teacherClearanceWarning(linked: boolean, wwcc: WwccRow, today: Date): string | null {
  if (!linked) return "Not linked to a person record, so the Working With Children Check cannot be checked."
  const s: ClearanceStatus = clearanceStatus(wwcc, today)
  if (s === "MISSING") return "No Working With Children Check on file."
  if (s === "UNVERIFIED") return "Working With Children Check is not verified."
  if (s === "EXPIRED") return "Working With Children Check has expired."
  return null
}
