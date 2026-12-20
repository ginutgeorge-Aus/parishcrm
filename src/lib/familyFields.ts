import { encrypt, hmacSuburb } from "@/lib/crypto"

/** Encrypted Family fields. The edit form pre-fills all but `intakeNotes` (staff-only, never form-edited). */
export const FAMILY_ENCRYPTED_KEYS = ["address", "suburb", "state", "postcode", "homePhone", "notes", "intakeNotes"] as const

/**
 * Single source of truth for which Family fields are encrypted on write.
 * Mutates `data` in place, encrypting only truthy fields so an empty string is
 * never written as plaintext PII (AUDIT-021). Lives outside the "use server"
 * action modules (family.ts / familyUpdate.ts) so both can reuse it —
 * exporting this sync helper from a "use server" file would be a build error.
 *
 * Also keeps the `suburbHash` blind index (OSS-39) in step with `suburb`: when
 * the patch carries a `suburb` key, `suburbHash` is set to its HMAC (or null
 * for a blank suburb). A patch without a `suburb` key leaves both untouched.
 *
 * @param data - Family create/update data; mutated in place
 */
export function encryptFamilyFields(data: {
  address?: string | null
  suburb?: string | null
  suburbHash?: string | null
  state?: string | null
  postcode?: string | null
  homePhone?: string | null
  notes?: string | null
  intakeNotes?: string | null
}) {
  if (data.suburb !== undefined) {
    // A blank or whitespace-only suburb is stored as null, so the stored value
    // and its index always agree (never an encrypted " " with a null hash).
    if (!data.suburb?.trim()) data.suburb = null
    data.suburbHash = data.suburb ? hmacSuburb(data.suburb) : null
  }
  if (data.address) data.address = encrypt(data.address)
  if (data.suburb) data.suburb = encrypt(data.suburb)
  if (data.state) data.state = encrypt(data.state)
  if (data.postcode) data.postcode = encrypt(data.postcode)
  if (data.homePhone) data.homePhone = encrypt(data.homePhone)
  if (data.notes) data.notes = encrypt(data.notes)
  if (data.intakeNotes) data.intakeNotes = encrypt(data.intakeNotes)
}
