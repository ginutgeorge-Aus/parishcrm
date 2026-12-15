/** @jest-environment node */
import { venueCalendarThrottle, VENUE_CALENDAR_LIMIT, VENUE_CALENDAR_WINDOW_MS } from "@/lib/venueCalendarThrottle"

it("allows the limit then blocks with a Retry-After, per bucket, and resets after the window", () => {
  const t0 = 1_000_000
  for (let i = 0; i < VENUE_CALENDAR_LIMIT; i++) expect(venueCalendarThrottle("a", t0)).toEqual({ ok: true })
  expect(venueCalendarThrottle("a", t0 + 1000)).toEqual({ ok: false, retryAfter: 59 })
  expect(venueCalendarThrottle("b", t0)).toEqual({ ok: true })
  expect(venueCalendarThrottle("a", t0 + VENUE_CALENDAR_WINDOW_MS + 1)).toEqual({ ok: true })
})
