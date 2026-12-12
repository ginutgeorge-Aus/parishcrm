import { encrypt, decrypt } from "@/lib/crypto"
import {
  sundaySchoolRegistrationSchema, type SundaySchoolRegistrationPayload,
} from "@/lib/sundaySchoolRegistrationSchema"

/** Encrypt the validated payload for the `payload` Json column. */
export function encryptRegistrationPayload(p: SundaySchoolRegistrationPayload): string {
  return encrypt(JSON.stringify(p))
}

/**
 * Decrypt and re-validate a stored payload: a malformed or tampered row throws a
 * clean ZodError at the boundary instead of a TypeError deep in the approval.
 */
export function readRegistrationPayload(encrypted: string): SundaySchoolRegistrationPayload {
  return sundaySchoolRegistrationSchema.parse(JSON.parse(decrypt(encrypted)))
}

/** Notes block stored on each child's (encrypted) Person.notes at approval. Plain text, no PII beyond the child's own. */
export function buildChildNotes(p: SundaySchoolRegistrationPayload, c: SundaySchoolRegistrationPayload["children"][number]): string {
  const lines = [`Sunday School registration — school grade: ${c.grade}`]
  if (c.medicalNotes) lines.push(`Allergies / medical: ${c.medicalNotes}`)
  lines.push(`Photo consent: ${p.photoConsent ? "yes" : "no"}`)
  if (p.notes) lines.push(`Parent note: ${p.notes}`)
  return lines.join("\n")
}
