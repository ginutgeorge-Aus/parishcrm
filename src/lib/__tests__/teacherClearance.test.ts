import { teacherClearanceWarning } from "@/lib/teacherClearance"

const TODAY = new Date("2026-12-17T00:00:00Z")
const d = (s: string) => new Date(`${s}T00:00:00Z`)

describe("teacherClearanceWarning (AUD-5-37)", () => {
  it("warns when the login is not linked to a person", () => {
    expect(teacherClearanceWarning(false, null, TODAY)).toMatch(/Not linked/)
  })
  it("warns on missing, unverified and expired WWCC", () => {
    expect(teacherClearanceWarning(true, null, TODAY)).toMatch(/No Working With Children Check/)
    expect(teacherClearanceWarning(true, { verifiedAt: null, expiresAt: d("2028-01-01") }, TODAY)).toMatch(/not verified/)
    expect(teacherClearanceWarning(true, { verifiedAt: d("2025-01-01"), expiresAt: d("2026-12-16") }, TODAY)).toMatch(/expired/)
  })
  it("does not warn for a valid or merely expiring check", () => {
    expect(teacherClearanceWarning(true, { verifiedAt: d("2025-01-01"), expiresAt: d("2030-01-01") }, TODAY)).toBeNull()
    expect(teacherClearanceWarning(true, { verifiedAt: d("2025-01-01"), expiresAt: d("2027-01-10") }, TODAY)).toBeNull()
  })
})
