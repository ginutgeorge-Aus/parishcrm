export type EventStatus = "Draft" | "Published" | "Closed"

/**
 * One status word for an event. Not published is always Draft; published with
 * registration closed is Closed; otherwise Published.
 * @param e the event's `isPublished` and `registrationClosed` flags
 * @returns the status label
 */
export function eventStatus(e: Readonly<{ isPublished: boolean; registrationClosed: boolean }>): EventStatus {
  if (!e.isPublished) return "Draft"
  return e.registrationClosed ? "Closed" : "Published"
}

/**
 * Turn an event title into a public link name: lowercase, accents dropped,
 * letters and digits kept, every other run becomes one hyphen, capped at 60
 * characters without a trailing hyphen. Matches the server rule `[a-z0-9-]+`.
 * @param title event title as typed
 * @returns the slug, or `""` when the title has no letters or digits
 */
export function slugFromTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "")
}
