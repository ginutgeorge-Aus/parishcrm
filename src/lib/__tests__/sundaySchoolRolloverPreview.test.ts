/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({ prisma: { sundaySchoolClass: { findMany: jest.fn() } } }))

import { prisma } from "@/lib/prisma"
import { loadRolloverPreview } from "@/lib/sundaySchoolRolloverPreview"

const findMany = prisma.sundaySchoolClass.findMany as jest.Mock
beforeEach(() => jest.clearAllMocks())

describe("loadRolloverPreview", () => {
  it("queries live source-year classes only", async () => {
    findMany.mockResolvedValue([])
    await loadRolloverPreview(2025)
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { year: 2025, archivedAt: null } }))
  })

  it("counts classes, teachers, moved children and children needing placing", async () => {
    findMany.mockResolvedValue([
      { id: 1, name: "Kindy", level: 0, location: "Hall", teachers: [{ personId: 10 }, { personId: 11 }], enrolments: [{ personId: 1 }, { personId: 2 }] },
      { id: 2, name: "Prep", level: 1, location: "Hall", teachers: [{ personId: 12 }], enrolments: [{ personId: 3 }] },
    ])
    const r = await loadRolloverPreview(2025)
    expect(r.classes).toBe(2)
    expect(r.teachers).toBe(3)
    // Kindy children move up into the single Prep class; Prep children have no level-2 class.
    expect(r.moved).toBe(2)
    expect(r.needPlacing).toBe(1)
  })

  it("returns zeros for an empty year", async () => {
    findMany.mockResolvedValue([])
    expect(await loadRolloverPreview(2025)).toEqual({ classes: 0, teachers: 0, moved: 0, needPlacing: 0 })
  })
})
