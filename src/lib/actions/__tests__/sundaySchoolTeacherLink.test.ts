/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    user: { findFirst: jest.fn(), update: jest.fn() },
    person: { findFirst: jest.fn() },
    $transaction: jest.fn(),
  }
  m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(m))
  return { prisma: m }
})
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { linkLoginToPerson } from "@/lib/actions/sundaySchoolTeacherLink"

const as = (role: UserRole) => (auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
const p = prisma as unknown as {
  user: { findFirst: jest.Mock; update: jest.Mock }
  person: { findFirst: jest.Mock }
}

beforeEach(() => {
  jest.clearAllMocks()
  as(UserRole.OFFICE_ADMIN)
  p.user.findFirst.mockResolvedValue({ role: UserRole.TEACHER, personId: null })
  p.person.findFirst.mockResolvedValue({ id: 7 })
})

describe("linkLoginToPerson (AUD-5-37)", () => {
  it("links a teacher login to a live tagged teacher and audits it", async () => {
    expect(await linkLoginToPerson(9, 7)).toBeUndefined()
    expect(p.user.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { personId: 7 } })
    expect(logAuditTx).toHaveBeenCalledTimes(1)
  })
  it("unlinks with null", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.TEACHER, personId: 7 })
    expect(await linkLoginToPerson(9, null)).toBeUndefined()
    expect(p.user.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { personId: null } })
  })
  it("is a no-op (no write, no audit) when already linked", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.TEACHER, personId: 7 })
    expect(await linkLoginToPerson(9, 7)).toBeUndefined()
    expect(p.user.update).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
  })
  it("refuses a non-manager role", async () => {
    as(UserRole.TEACHER)
    expect(await linkLoginToPerson(9, 7)).toEqual({ error: "Unauthorized" })
    expect(p.user.update).not.toHaveBeenCalled()
  })
  it("refuses a login that is not a teacher/organiser, and a person who is not a tagged live teacher", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.VIEWER, personId: null })
    expect(await linkLoginToPerson(9, 7)).toEqual({ error: "User is not a teacher or event organiser" })
    p.user.findFirst.mockResolvedValue({ role: UserRole.TEACHER, personId: null })
    p.person.findFirst.mockResolvedValue(null)
    expect(await linkLoginToPerson(9, 7)).toEqual({ error: "Only a Sunday school teacher on the People list can be linked" })
    expect(p.user.update).not.toHaveBeenCalled()
  })
  it("allows unlinking a login that is no longer a teacher, but not linking it", async () => {
    p.user.findFirst.mockResolvedValue({ role: UserRole.VIEWER, personId: 7 })
    expect(await linkLoginToPerson(9, null)).toBeUndefined()
    expect(p.user.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { personId: null } })
    expect(await linkLoginToPerson(9, 8)).toEqual({ error: "User is not a teacher or event organiser" })
  })
  it("rejects invalid ids", async () => {
    expect(await linkLoginToPerson(0, 7)).toEqual({ error: expect.any(String) })
    expect(await linkLoginToPerson(9, -1)).toEqual({ error: expect.any(String) })
    expect(p.user.findFirst).not.toHaveBeenCalled()
  })
})
