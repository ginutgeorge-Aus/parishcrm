/** Fields the greeting-email status of a birthday/anniversary row depends on. */
export type GreetingRow = {
  hasEmail: boolean
  emailConsent: boolean
  noGreetings?: boolean
}

/**
 * Status label for a greeting row, in priority order: already sent, family opted out,
 * no email, no consent, else ready. Shared by the birthday and anniversary lists.
 * @param r - row flags
 * @param sent - whether this row was already emailed this session
 */
export function greetingReason(r: GreetingRow, sent: boolean): string {
  if (sent) return "Sent"
  if (r.noGreetings) return "No greetings"
  if (!r.hasEmail) return "No email"
  if (!r.emailConsent) return "No consent"
  return "Ready"
}

/**
 * True when a greeting may be sent to this row (has email + consent, not opted out, not sent).
 * @param r - row flags
 * @param sent - whether this row was already emailed this session
 */
export function greetingEligible(r: GreetingRow, sent: boolean): boolean {
  return greetingReason(r, sent) === "Ready"
}
