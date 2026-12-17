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

const plainKey = (v: Date | { toString(): string }) => (v instanceof Date ? v.toISOString() : v.toString())

/**
 * AUD-5-03: what a family merge does with the source family's own details.
 * Blank target fields are filled from the source (ciphertext copied as-is) and
 * source notes are appended (capped to the form limit). Fields where both
 * families hold different values, and the source member number (unique, never
 * moved), are reported in `dropped` so the preview can warn before the source is deleted.
 */
export function planFamilyMergeFill(source: MergeSide, target: MergeSide): { patch: Record<string, unknown>; dropped: string[] } {
  const patch: Record<string, unknown> = {}
  const dropped: string[] = []
  for (const [key, label] of ENCRYPTED) {
    if (!source[key]) continue
    if (!target[key]) {
      patch[key] = source[key]
      if (key === "suburb") patch.suburbHash = source.suburbHash ?? null
    } else if (safeDecrypt(source[key]) !== safeDecrypt(target[key])) dropped.push(label)
  }
  for (const [key, label] of PLAIN) {
    const s = source[key]
    if (s == null) continue
    const t = target[key]
    if (t == null) patch[key] = s
    else if (plainKey(s) !== plainKey(t)) dropped.push(label)
  }
  if (source.memberNo) dropped.push("Member number")
  const srcNotes = source.notes ? safeDecrypt(source.notes) : ""
  if (srcNotes) {
    const tgtNotes = target.notes ? safeDecrypt(target.notes) : ""
    const combined = tgtNotes ? `${tgtNotes}\n\n${srcNotes}` : srcNotes
    if (combined !== tgtNotes) patch.notes = encrypt(combined.slice(0, FAMILY_NOTES_MAX))
    if (combined.length > FAMILY_NOTES_MAX) dropped.push("Notes (part of the source notes will be cut off at 2000 characters)")
  }
  // AUD-5-09: the staff-only intake block travels the same way, into the same staff-only column.
  const srcIntake = source.intakeNotes ? safeDecrypt(source.intakeNotes) : ""
  if (srcIntake) {
    const tgtIntake = target.intakeNotes ? safeDecrypt(target.intakeNotes) : ""
    const combined = tgtIntake ? `${tgtIntake}\n\n${srcIntake}` : srcIntake
    if (combined !== tgtIntake) patch.intakeNotes = encrypt(combined.slice(0, FAMILY_NOTES_MAX))
    if (combined.length > FAMILY_NOTES_MAX) dropped.push("Membership intake notes (part of the source notes will be cut off at 2000 characters)")
  }
  return { patch, dropped }
}
