/** @jest-environment node */
import { VENUE_JOB_LAST_DAY, autoSendLabel, autoSendMissed, venueInvoiceMonth, venueJobWindowOpen } from "@/lib/venueSchedule"

describe("venueJobWindowOpen (Sydney 1st-7th, from 09:00)", () => {
  it("is closed at 08:59 and open at 09:00 on the 1st (AEDT)", () => {
    expect(venueJobWindowOpen(new Date("2026-10-31T21:59:00Z"))).toBe(false) // 1 Nov 08:59 AEDT
    expect(venueJobWindowOpen(new Date("2026-10-31T22:00:00Z"))).toBe(true) // 1 Nov 09:00 AEDT
  })
  it("uses AEST in winter", () => {
    expect(venueJobWindowOpen(new Date("2026-06-30T22:59:00Z"))).toBe(false) // 1 Jul 08:59 AEST
    expect(venueJobWindowOpen(new Date("2026-06-30T23:00:00Z"))).toBe(true) // 1 Jul 09:00 AEST
  })
  it("stays open through the 7th so an outage on the 1st catches up, still only from 09:00", () => {
    expect(venueJobWindowOpen(new Date("2026-11-01T21:59:00Z"))).toBe(false) // 2 Nov 08:59 AEDT
    expect(venueJobWindowOpen(new Date("2026-11-01T22:00:00Z"))).toBe(true) // 2 Nov 09:00 AEDT
    expect(venueJobWindowOpen(new Date("2026-11-07T12:59:00Z"))).toBe(true) // 7 Nov 23:59 AEDT
    expect(venueJobWindowOpen(new Date("2026-11-07T13:00:00Z"))).toBe(false) // 8 Nov 00:00 AEDT
  })
  it("is closed on other days", () => {
    expect(venueJobWindowOpen(new Date("2026-10-25T00:00:00Z"))).toBe(false)
  })
  it("keys off the Sydney date, not the UTC date", () => {
    // 31 Oct 23:30 UTC is already 1 Nov 10:30 in Sydney: open although the UTC date is the 31st.
    expect(venueJobWindowOpen(new Date("2026-10-31T23:30:00Z"))).toBe(true)
  })
  it("follows VENUE_JOB_LAST_DAY at the window edges (AEDT, November 2026)", () => {
    // 23:59 Sydney on the last open day is still open; 00:00 the day after is closed.
    expect(venueJobWindowOpen(new Date(Date.UTC(2026, 10, VENUE_JOB_LAST_DAY, 12, 59)))).toBe(true)
    expect(venueJobWindowOpen(new Date(Date.UTC(2026, 10, VENUE_JOB_LAST_DAY, 13, 0)))).toBe(false)
  })
})

describe("venueInvoiceMonth", () => {
  it("is the previous Sydney month, including Dec -> Jan", () => {
    expect(venueInvoiceMonth(new Date("2026-10-31T22:00:00Z"))).toBe("2026-10") // 1 Nov Sydney
    expect(venueInvoiceMonth(new Date("2026-12-31T22:00:00Z"))).toBe("2026-12") // 1 Jan 2027 Sydney
  })
})

describe("autoSendLabel", () => {
  it("names the 1st of the following month", () => {
    expect(autoSendLabel("2026-10")).toBe("1 November, 9:00 AM")
    expect(autoSendLabel("2026-12")).toBe("1 January, 9:00 AM")
  })
})

describe("autoSendMissed (AUD-4-31)", () => {
  const d8 = new Date("2026-11-08T02:00:00Z") // 8 Nov 13:00 AEDT
  const d7 = new Date("2026-11-07T02:00:00Z") // 7 Nov 13:00 AEDT
  it("is true for an approved, unsent month once Sydney day > 7 of the next month", () => {
    expect(autoSendMissed("2026-10", true, false, d8)).toBe(true)
    expect(autoSendMissed("2026-10", true, false, new Date("2026-12-15T00:00:00Z"))).toBe(true)
  })
  it("is false while the window is open, before it, or once sent / unapproved", () => {
    expect(autoSendMissed("2026-10", true, false, d7)).toBe(false)
    expect(autoSendMissed("2026-10", true, false, new Date("2026-10-20T00:00:00Z"))).toBe(false)
    expect(autoSendMissed("2026-10", true, true, d8)).toBe(false)
    expect(autoSendMissed("2026-10", false, false, d8)).toBe(false)
  })
  it("keys off the Sydney date: 7 Nov 23:59 AEDT is still open, 8 Nov 00:00 is missed", () => {
    expect(autoSendMissed("2026-10", true, false, new Date("2026-11-07T12:59:00Z"))).toBe(false)
    expect(autoSendMissed("2026-10", true, false, new Date("2026-11-07T13:00:00Z"))).toBe(true)
  })
})
