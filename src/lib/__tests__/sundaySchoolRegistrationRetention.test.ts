/** @jest-environment node */
import { sundaySchoolRegistrationCutoff, anonymisedSundaySchoolRegistrationData, SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS } from "@/lib/sundaySchoolRegistrationRetention"
import { purgeSundaySchoolRegistrationPii } from "@/lib/piiPurge"

const now = new Date("2026-12-12T00:00:00Z")

it("cutoff is 12 months back", () => {
  expect(SUNDAY_SCHOOL_REGISTRATION_RETENTION_MONTHS).toBe(12)
  expect(sundaySchoolRegistrationCutoff(now).toISOString()).toBe("2025-12-12T00:00:00.000Z")
})

it("scrub data blanks every PII column and marks the row", () => {
  expect(anonymisedSundaySchoolRegistrationData(now)).toEqual({
    parentName: "Redacted", email: "", emailHash: null, mobile: null, mobileHash: null, reviewNote: null, anonymizedAt: now,
  })
})

describe("purgeSundaySchoolRegistrationPii", () => {
  const make = (ids: number[]) => {
    const findMany = jest.fn().mockResolvedValueOnce(ids.map((id) => ({ id }))).mockResolvedValue([])
    const update = jest.fn().mockResolvedValue({})
    return { db: { sundaySchoolRegistration: { findMany, update } } as never, findMany, update }
  }

  it("selects decided rows reviewed, and PENDING rows created, before the cutoff", async () => {
    const { db, findMany } = make([])
    await purgeSundaySchoolRegistrationPii(db, { now, apply: false })
    const cutoff = sundaySchoolRegistrationCutoff(now)
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      anonymizedAt: null,
      OR: [
        { status: { in: ["APPROVED", "REJECTED"] }, reviewedAt: { not: null, lt: cutoff } },
        { status: "PENDING", createdAt: { lt: cutoff } },
      ],
    })
  })

  it("dry run counts without writing", async () => {
    const { db, update } = make([1, 2])
    expect(await purgeSundaySchoolRegistrationPii(db, { now, apply: false })).toEqual({ registrations: 2 })
    expect(update).not.toHaveBeenCalled()
  })

  it("apply scrubs payload to the empty JSON scalar plus the PII columns", async () => {
    const { db, update } = make([5])
    expect(await purgeSundaySchoolRegistrationPii(db, { now, apply: true })).toEqual({ registrations: 1 })
    expect(update).toHaveBeenCalledWith({ where: { id: 5 }, data: { ...anonymisedSundaySchoolRegistrationData(now), payload: "" } })
  })
})
