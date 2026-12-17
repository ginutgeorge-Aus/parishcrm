import { encrypt, safeDecrypt } from "@/lib/crypto"

/** Family.notes max length, matching the edit form (family.ts schema). */
export const FAMILY_NOTES_MAX = 2000

type MergeSide = {
  memberNo?: string | null
  address?: string | null
  suburb?: string | null
  suburbHash?: string | null
  state?: string | null
  postcode?: string | null
  homePhone?: string | null
  notes?: string | null
  intakeNotes?: string | null
  joinedDate?: Date | null
  marriageDate?: Date | null
  monthlyDues?: { toString(): string } | null
}

const ENCRYPTED = [
  ["address", "Address"],
  ["suburb", "Suburb"],
  ["state", "State"],
  ["postcode", "Postcode"],
  ["homePhone", "Home phone"],
] as const
const PLAIN = [
  ["joinedDate", "Joined date"],
  ["marriageDate", "Marriage date"],
  ["monthlyDues", "Monthly dues"],
] as const

/**
 * Comparable form of a plain (unencrypted) field value.
 * @param v a date or a Decimal-like value
 * @returns a string that is equal for equal values
 */
const plainKey = (v: Date | { toString(): string }) => (v instanceof Date ? v.toISOString() : v.toString())

/**
 * Fill blank encrypted target fields from the source (ciphertext copied as-is); report differing ones.
 * @param source the family being merged away
 * @param target the family kept
 * @param patch the Family.update patch being built (mutated)
 * @param dropped labels of source details that will be lost (mutated)
 */
function fillEncrypted(source: MergeSide, target: MergeSide, patch: Record<string, unknown>, dropped: string[]): void {
  for (const [key, label] of ENCRYPTED) {
    const s = source[key]
    if (!s) continue
    const t = target[key]
    if (!t) {
      patch[key] = s
      if (key === "suburb") patch.suburbHash = source.suburbHash ?? null
    } else if (safeDecrypt(s) !== safeDecrypt(t)) dropped.push(label)
  }
}

/**
 * Fill blank plain target fields from the source; report differing ones.
 * @param source the family being merged away
 * @param target the family kept
 * @param patch the Family.update patch being built (mutated)
 * @param dropped labels of source details that will be lost (mutated)
 */
function fillPlain(source: MergeSide, target: MergeSide, patch: Record<string, unknown>, dropped: string[]): void {
  for (const [key, label] of PLAIN) {
    const s = source[key]
    if (s == null) continue
    const t = target[key]
    if (t == null) patch[key] = s
    else if (plainKey(s) !== plainKey(t)) dropped.push(label)
  }
}

/**
 * Decrypted target text with the source text appended (blank line between), or null when the source has none.
 * @param source encrypted source text
 * @param target encrypted target text
 * @returns the combined plaintext and the target's plaintext, or null
 */
function appendText(source: string | null | undefined, target: string | null | undefined): { combined: string; existing: string } | null {
  const src = source ? safeDecrypt(source) : ""
  if (!src) return null
  const existing = target ? safeDecrypt(target) : ""
  return { combined: existing ? `${existing}\n\n${src}` : src, existing }
}

/**
 * AUD-5-03: what a family merge does with the source family's own details.
 * Blank target fields are filled from the source (ciphertext copied as-is) and
 * source notes are appended (capped to the form limit). Fields where both
 * families hold different values, and the source member number (unique, never
 * moved), are reported in `dropped` so the preview can warn before the source is deleted.
 * @param source the family being merged away
 * @param target the family kept
 * @returns the Family.update patch for the target and the labels of details that will be lost
 */
export function planFamilyMergeFill(source: MergeSide, target: MergeSide): { patch: Record<string, unknown>; dropped: string[] } {
  const patch: Record<string, unknown> = {}
  const dropped: string[] = []
  fillEncrypted(source, target, patch, dropped)
  fillPlain(source, target, patch, dropped)
  if (source.memberNo) dropped.push("Member number")
  const notes = appendText(source.notes, target.notes)
  if (notes) {
    if (notes.combined !== notes.existing) patch.notes = encrypt(notes.combined.slice(0, FAMILY_NOTES_MAX))
    if (notes.combined.length > FAMILY_NOTES_MAX) dropped.push("Notes (part of the source notes will be cut off at 2000 characters)")
  }
  // AUD-5-09: the staff-only intake block travels the same way, into the same staff-only column.
  // Not capped: no form edits intakeNotes, so the notes limit does not apply and nothing is cut.
  const intake = appendText(source.intakeNotes, target.intakeNotes)
  if (intake && intake.combined !== intake.existing) patch.intakeNotes = encrypt(intake.combined)
  return { patch, dropped }
}
