import { isRegistrationClosed, isEventEnded, CREW_LINK_GRACE_MS } from "@/lib/eventClose"

const base = { registrationClosed: false, registrationDeadline: null as Date | null }
const NOW = new Date("2026-08-17T00:00:00Z")

describe("isRegistrationClosed", () => {
  it("open when flag false and no deadline", () => {
    expect(isRegistrationClosed(base, NOW)).toBe(false)
  })
  it("closed when manual flag set", () => {
    expect(isRegistrationClosed({ ...base, registrationClosed: true }, NOW)).toBe(true)
  })
  it("closed when deadline has passed", () => {
    expect(isRegistrationClosed({ ...base, registrationDeadline: new Date("2026-08-16T23:59:00Z") }, NOW)).toBe(true)
  })
  it("open when deadline is in the future", () => {
    expect(isRegistrationClosed({ ...base, registrationDeadline: new Date("2026-08-18T00:00:00Z") }, NOW)).toBe(false)
  })
  it("open exactly at the deadline instant (strictly-after closes)", () => {
    expect(isRegistrationClosed({ ...base, registrationDeadline: NOW }, NOW)).toBe(false)
  })
})

describe("isEventEnded", () => {
  const d = new Date("2026-08-10T00:00:00Z")
  it("false for recurring (no date)", () => expect(isEventEnded({ date: null, endDate: null }, NOW)).toBe(false))
  it("false within the grace window", () => expect(isEventEnded({ date: d, endDate: null }, new Date(d.getTime() + CREW_LINK_GRACE_MS - 1))).toBe(false))
  it("true after the grace window", () => expect(isEventEnded({ date: d, endDate: null }, new Date(d.getTime() + CREW_LINK_GRACE_MS + 1))).toBe(true))
  it("false for recurring with an endDate", () => expect(isEventEnded({ date: null, endDate: new Date("2026-01-01T00:00:00Z") }, NOW)).toBe(false))
  it("an earlier endDate cannot expire it before date", () => expect(isEventEnded({ date: new Date("2026-09-01T00:00:00Z"), endDate: new Date("2026-08-01T00:00:00Z") }, NOW)).toBe(false))
  it("endDate wins over date", () => expect(isEventEnded({ date: d, endDate: new Date("2026-08-20T00:00:00Z") }, NOW)).toBe(false))
})
