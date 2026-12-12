import { membershipRetentionCutoff } from "./membershipRetention"

// A decided registration (APPROVED/REJECTED) keeps children's dates of birth, health notes and parent
// contact details only as long as it is useful as a decision record: an approved child's data already lives
// on Person, and a rejected one was never needed. Shorter than the membership window because the rows hold
// minors' data.
export const SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS = 12

export const REDACTED_PARENT_NAME = "Redacted"

/**
 * Cutoff instant: a decision made strictly before this is past retention.
 * @param now reference instant
 */
export function sundaySchoolRegistrationCutoff(now: Date): Date {
  return membershipRetentionCutoff(now, SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS)
}

/**
 * Fields that scrub a registration's PII while keeping the decision trail (status, reviewer, review date,
 * linked family). `payload` is a NOT NULL Json column holding an encrypted string scalar, so the caller also
 * sets `payload: ""` (the empty-string JSON scalar), not DbNull.
 * @param now time of the scrub
 */
export function anonymisedSundaySchoolRegistrationData(now: Date) {
  return {
    parentName: REDACTED_PARENT_NAME,
    email: "",
    emailHash: null,
    mobile: null,
    mobileHash: null,
    reviewNote: null,
    anonymizedAt: now,
  }
}
