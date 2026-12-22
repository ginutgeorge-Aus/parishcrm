/**
 * Shared compare-and-set lease on a nullable timestamp column of a domain row
 * (e.g. `Event.reminderClaimedAt`, `VenueUsageRequest.reminderClaimedAt`).
 *
 * The column holds the claim time: null = free, otherwise a lease that goes stale
 * after `leaseMs`. Every write is a single `updateMany` keyed on the exact lease
 * value this run holds, so a run whose lease was reclaimed matches 0 rows and
 * knows it lost. For leases kept in an AppSetting row (once-per-period jobs) use
 * `runOncePerPeriodLocked` in periodLease.ts instead.
 */

/** The slice of a Prisma model delegate these helpers need. */
export type LeaseModel = {
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>
}

/** Which row and column a lease lives on. */
export type ColumnLeaseTarget = {
  model: LeaseModel
  /** Row filter (id/key plus any fence such as "not yet done" or an unchanged schedule). */
  where: Record<string, unknown>
  /** Name of the nullable DateTime lease column. */
  column: string
}

/**
 * Claims the lease when it is free or stale.
 * @param target the row, fence and lease column
 * @param now run time; the claim is stamped no earlier than this
 * @param leaseMs age after which a held lease counts as abandoned
 * @returns the claim timestamp this run now holds (the fence for later writes), or null when another run holds a live lease (or the fence no longer matches)
 */
export async function claimColumnLease(target: ColumnLeaseTarget, now: Date, leaseMs: number): Promise<Date | null> {
  const claimAt = new Date(Math.max(Date.now(), now.getTime()))
  const staleBefore = new Date(claimAt.getTime() - leaseMs)
  const { count } = await target.model.updateMany({
    where: { ...target.where, OR: [{ [target.column]: null }, { [target.column]: { lt: staleBefore } }] },
    data: { [target.column]: claimAt },
  })
  return count > 0 ? claimAt : null
}

/**
 * Moves the lease forward so a run longer than the lease length is not reclaimed.
 * @param target the row, fence and lease column
 * @param lease the lease value this run currently holds
 * @returns the new lease value, or null when the lease was lost (0 rows matched)
 */
export async function renewColumnLease(target: ColumnLeaseTarget, lease: Date): Promise<Date | null> {
  const renewed = new Date(Math.max(Date.now(), lease.getTime() + 1))
  const { count } = await target.model.updateMany({
    where: { ...target.where, [target.column]: lease },
    data: { [target.column]: renewed },
  })
  return count > 0 ? renewed : null
}

/**
 * Gives the lease back, only if it is still ours, so a later run can claim at once.
 * Throws on a database error; callers that must not mask another error catch it.
 * @param target the row, fence and lease column
 * @param lease the lease value this run holds
 */
export async function releaseColumnLease(target: ColumnLeaseTarget, lease: Date): Promise<void> {
  await target.model.updateMany({
    where: { ...target.where, [target.column]: lease },
    data: { [target.column]: null },
  })
}
