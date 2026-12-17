import { encrypt, decrypt } from "@/lib/crypto"
import {
  storedSundaySchoolRegistrationSchema, type SundaySchoolRegistrationPayload, type SubmittedSundaySchoolRegistrationPayload,
} from "@/lib/sundaySchoolRegistrationSchema"

/** Encrypt the validated payload for the `payload` Json column. */
export function encryptRegistrationPayload(p: SubmittedSundaySchoolRegistrationPayload): string {
  return encrypt(JSON.stringify(p))
}

/**
 * Decrypt and re-validate a stored payload: a malformed or tampered row throws a
 * clean ZodError at the boundary instead of a TypeError deep in the approval.
 */
export function readRegistrationPayload(encrypted: string): SundaySchoolRegistrationPayload {
  return storedSundaySchoolRegistrationSchema.parse(JSON.parse(decrypt(encrypted)))
}

/** General (non-health) notes on each child's Person.notes at approval: grade and photo consent. */
export function buildChildNotes(p: SundaySchoolRegistrationPayload, c: SundaySchoolRegistrationPayload["children"][number]): string {
  return [
    `Sunday School registration — school grade: ${c.grade}`,
    `Photo consent: ${p.photoConsent ? "yes" : "no"}`,
  ].join("\n")
}

/** Health block for the child's role-gated pastoral notes. Null when the parent gave none. */
export function buildChildHealthNotes(c: SundaySchoolRegistrationPayload["children"][number]): string | null {
  return c.medicalNotes ? `Allergies / medical (Sunday School registration): ${c.medicalNotes}` : null
}
