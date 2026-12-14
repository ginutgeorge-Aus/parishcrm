/**
 * Single-bigint advisory-lock key for one child's enrolment in one year
 * (`year * 2^31 + personId`; personId is an int4, so keys never collide).
 * Postgres keeps single-bigint keys apart from the two-int4 keys used by
 * accountingLock/sundaySchoolYearLock, so those namespaces can't clash.
 * Shared by enrolChildren and registration approval so both serialise on the same key.
 * @param personId int4 person id
 * @param year class year
 */
export function enrolmentLockKey(personId: number, year: number): string {
  return String(year * 2147483648 + personId)
}
