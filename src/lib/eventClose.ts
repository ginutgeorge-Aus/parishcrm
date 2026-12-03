// Pure, dependency-free so it is unit-testable and safe to import from the
// public page, the register pipeline, and the waitlist route without pulling
// prisma/next into a plain jest test (see reference-jest-nextserver-route-trap).
export function isRegistrationClosed(
  event: { registrationClosed: boolean; registrationDeadline: Date | null },
  now: Date = new Date(),
): boolean {
  if (event.registrationClosed) return true
  if (event.registrationDeadline && now > event.registrationDeadline) return true
  return false
}

/** Grace after an event's last day before its volunteer (crew) link stops working: covers a late finish and Sydney/UTC skew. */
export const CREW_LINK_GRACE_MS = 36 * 60 * 60 * 1000

/**
 * Whether a one-off event is over, for expiring its crew link (AUD-4-14). The end is the later of `endDate` and `date`,
 * plus {@link CREW_LINK_GRACE_MS}. Recurring events (no `date`) never end here: their link stays until staff turn it off.
 * @param event the event's `date` and `endDate`
 * @param now instant to test against
 * @returns true once the end plus grace has passed
 */
export function isEventEnded(event: { date: Date | null; endDate: Date | null }, now: Date = new Date()): boolean {
  if (event.date === null) return false
  // Later of the two, so a mistyped earlier endDate cannot expire the link before the event.
  const end = Math.max(event.date.getTime(), event.endDate?.getTime() ?? Number.NEGATIVE_INFINITY)
  return now.getTime() > end + CREW_LINK_GRACE_MS
}
