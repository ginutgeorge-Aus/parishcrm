// VenueUsage free-text retention (AUD-4-35). `purpose` is shown on the public calendar link and
// `purpose`/`notes` are unencrypted free text, so they are blanked once a booking is old.
// Pure policy only (relative imports, no I/O) so piiPurge.ts and its tests share one source of truth.
import { membershipRetentionCutoff } from "./membershipRetention"

/** Blank a booking's purpose/notes when its date is more than this many months in the past. */
export const VENUE_TEXT_RETENTION_MONTHS = 24

/**
 * Cutoff instant: a booking dated strictly before this is past retention.
 * @param now - Reference instant.
 * @param months - Retention window in months.
 * @returns `now` minus the window (UTC month arithmetic).
 */
export function venueTextRetentionCutoff(now: Date, months: number = VENUE_TEXT_RETENTION_MONTHS): Date {
  return membershipRetentionCutoff(now, months)
}
