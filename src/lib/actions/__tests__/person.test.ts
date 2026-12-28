/** @jest-environment node */
import { createPerson, updatePerson, deletePerson, archivePerson, restorePerson, setPersonDeceased } from "@/lib/actions/person"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { revalidatePath } from "next/cache"
import { logAuditManyTx, logAuditTx } from "@/lib/audit"
import { AUDIT_FAILED_ERROR } from "@/lib/auditGuard"

// Locks in the guards person.ts fixed by hand with no regression net: the
// canEdit/isAdmin role gates, the family-scope IDOR checks, the
// archived-record rejection, the optimistic-concurrency conflict
//, and the pastoral-notes role strip.

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({
  logAudit: jest.fn().mockResolvedValue(undefined),
  logAuditTx: jest.fn().mockResolvedValue(undefined),
  logAuditManyTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("@/lib/sundaySchoolYearLock", () => ({ blockYearClosers: jest.fn(async () => {}), lockedYearRefs: jest.fn(async () => 0) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("NEXT_REDIRECT")
  }),
}))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  hmacEmail: jest.fn((v: string) => `hash:${v.trim().toLowerCase()}`),
  hmacMobile: jest.fn((v: string) => `mhash:${v.trim()}`),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    family: { findUnique: jest.fn() },
    person: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), update: jest.fn(), delete: jest.fn() },
    transaction: { count: jest.fn() },
    dgrReceipt: { count: jest.fn() },
    pettyCashReceipt: { count: jest.fn() },
    sacramentRecord: { count: jest.fn() },
    personClearance: { findMany: jest.fn().mockResolvedValue([]) },
    followUpTask: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    $transaction: jest.fn(),
  },
}))

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) for (const item of v) fd.append(k, item)
    else fd.set(k, v)
  }
  return fd
}

const VALID = { firstName: "John", lastName: "Smith", role: "HEAD", classification: "MEMBER" }
const personDeleteTx = jest.fn()
const tx = { ...prisma, person: { ...prisma.person, delete: personDeleteTx } }

beforeEach(() => {
  jest.clearAllMocks()
  // Default write transaction runs against the shared mock client; delete/merge tests override it.
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma))
  // deletePerson's linked-record guard — default to no linked
  // records so existing delete tests that don't care about the guard pass.
  // Guard's count+delete run inside a Serializable $transaction. The callback
  // gets a distinct tx client that shares the read mocks but owns the delete;
  // the global delete throws, so a delete outside the transaction fails loudly.
  ;(prisma.transaction.count as jest.Mock).mockResolvedValue(0)
  ;(prisma.dgrReceipt.count as jest.Mock).mockResolvedValue(0)
  ;(prisma.pettyCashReceipt.count as jest.Mock).mockResolvedValue(0)
  ;(prisma.sacramentRecord.count as jest.Mock).mockResolvedValue(0)
  ;(prisma.person.delete as jest.Mock).mockImplementation(() => {
    throw new Error("delete outside the transaction")
  })
  personDeleteTx.mockResolvedValue({})
  ;(prisma.$transaction as jest.Mock).mockImplementation((cb: (t: unknown) => unknown) => Promise.resolve(cb(tx)))
})

describe("createPerson", () => {
  it("rejects a non-editor role before any DB read", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "VIEWER" } })
    const r = await createPerson(5, undefined, form(VALID))
    expect(r).toEqual({ error: "Unauthorized" })
    expect(prisma.family.findUnique).not.toHaveBeenCalled()
    expect(prisma.person.create).not.toHaveBeenCalled()
  })

  it("rejects a missing family (stale bound id)", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue(null)
    const r = await createPerson(5, undefined, form(VALID))
    expect(r).toEqual({ error: "Family not found" })
    expect(prisma.person.create).not.toHaveBeenCalled()
  })

  it("rejects an archived family", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({ id: 5, archivedAt: new Date() })
    const r = await createPerson(5, undefined, form(VALID))
    expect(r).toEqual({ error: "Family not found" })
    expect(prisma.person.create).not.toHaveBeenCalled()
  })

  it("returns a friendly error on a duplicate-name P2002 instead of throwing", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({ id: 5, archivedAt: null })
    ;(prisma.person.create as jest.Mock).mockRejectedValue({ code: "P2002" })
    const r = await createPerson(5, undefined, form(VALID))
    expect(r).toMatchObject({ error: expect.stringContaining("already exists in this family") })
  })
})

describe("updatePerson — role & scope guards", () => {
  it("rejects a non-editor role", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "AUDITOR" } })
    const r = await updatePerson(3, 5, undefined, form(VALID))
    expect(r).toEqual({ error: "Unauthorized" })
    expect(prisma.person.findUnique).not.toHaveBeenCalled()
  })

  it("rejects when the person's familyId does not match the bound familyId (IDOR)", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 99, archivedAt: null })
    const r = await updatePerson(3, 5, undefined, form(VALID))
    expect(r).toEqual({ error: "Not found" })
    expect(prisma.person.updateMany).not.toHaveBeenCalled()
  })

  it("rejects editing a soft-archived person", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date() })
    const r = await updatePerson(3, 5, undefined, form(VALID))
    expect(r).toEqual({ error: "Not found" })
    expect(prisma.person.updateMany).not.toHaveBeenCalled()
  })

  it("returns a friendly error on a duplicate-name P2002 instead of throwing", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockRejectedValue({ code: "P2002" })
    const r = await updatePerson(3, 5, undefined, form(VALID))
    expect(r).toMatchObject({ error: expect.stringContaining("already exists in this family") })
  })

  // createPerson and deletePerson both revalidate the family detail
  // page — updatePerson was the odd one out.
  it("revalidates the family detail page on success", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(updatePerson(3, 5, undefined, form(VALID))).rejects.toThrow("NEXT_REDIRECT")
    expect(revalidatePath).toHaveBeenCalledWith("/families/5")
  })
})

describe("updatePerson — optimistic concurrency", () => {
  beforeEach(() => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
  })

  it("returns a reload prompt when the guarded update matches 0 rows", async () => {
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    const r = await updatePerson(3, 5, undefined, form({ ...VALID, updatedAt: "2026-01-01T00:00:00.000Z" }))
    expect(r).toMatchObject({ error: expect.stringContaining("changed by someone else") })
  })

  it("scopes the update on the submitted updatedAt", async () => {
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(
      updatePerson(3, 5, undefined, form({ ...VALID, updatedAt: "2026-01-01T00:00:00.000Z" }))
    ).rejects.toThrow("NEXT_REDIRECT")
    const arg = (prisma.person.updateMany as jest.Mock).mock.calls[0][0]
    expect(arg.where).toEqual({ id: 3, updatedAt: new Date("2026-01-01T00:00:00.000Z") })
  })

  it("falls back to an id-only update when no updatedAt is submitted", async () => {
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(updatePerson(3, 5, undefined, form(VALID))).rejects.toThrow("NEXT_REDIRECT")
    const arg = (prisma.person.updateMany as jest.Mock).mock.calls[0][0]
    expect(arg.where).toEqual({ id: 3 })
  })
})

describe("updatePerson — consentUpdatedAt", () => {
  const run = async (stored: boolean, fields: Record<string, string>) => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null, emailConsent: stored })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(updatePerson(3, 5, undefined, form({ ...VALID, ...fields }))).rejects.toThrow("NEXT_REDIRECT")
    return (prisma.person.updateMany as jest.Mock).mock.calls[0][0].data
  }
  it("does not stamp when email consent is unchanged", async () => {
    expect(await run(false, {})).not.toHaveProperty("consentUpdatedAt")
    jest.clearAllMocks()
    expect(await run(true, { emailConsent: "on" })).not.toHaveProperty("consentUpdatedAt")
  })
  it("stamps when email consent flips", async () => {
    expect((await run(true, {})).consentUpdatedAt).toBeInstanceOf(Date)
  })
})

describe("updatePerson — pastoral-notes role strip", () => {
  it("drops pastoralNotes / emergency-contact from an OFFICE_ADMIN write", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(
      updatePerson(3, 5, undefined, form({ ...VALID, pastoralNotes: "secret", emergencyContactName: "Jane" }))
    ).rejects.toThrow("NEXT_REDIRECT")
    const data = (prisma.person.updateMany as jest.Mock).mock.calls[0][0].data
    expect(data).not.toHaveProperty("pastoralNotes")
    expect(data).not.toHaveProperty("emergencyContactName")
  })

  it("keeps pastoralNotes (encrypted) for a PASTOR write", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "PASTOR" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(
      updatePerson(3, 5, undefined, form({ ...VALID, pastoralNotes: "care history" }))
    ).rejects.toThrow("NEXT_REDIRECT")
    const data = (prisma.person.updateMany as jest.Mock).mock.calls[0][0].data
    expect(data.pastoralNotes).toBe("enc:care history")
  })
})

describe("archivePerson (AUD-5-07)", () => {
  it("requires ADMIN", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "PASTOR" } })
    expect(await archivePerson(3, 5)).toEqual({ error: "Unauthorized" })
    expect(prisma.person.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a familyId mismatch and an already-archived person", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 99, archivedAt: null })
    expect(await archivePerson(3, 5)).toEqual({ error: "Person not found" })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 5, archivedAt: new Date() })
    expect(await archivePerson(3, 5)).toEqual({ error: "Person is already archived" })
    expect(prisma.person.update).not.toHaveBeenCalled()
  })

  it("sets archivedAt (no delete) and audits PERSON_ARCHIVED in the same transaction", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.update as jest.Mock).mockResolvedValue({})
    await expect(archivePerson(3, 5)).rejects.toThrow("NEXT_REDIRECT")
    expect(prisma.person.update).toHaveBeenCalledWith({ where: { id: 3 }, data: { archivedAt: expect.any(Date) } })
    expect(personDeleteTx).not.toHaveBeenCalled()
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "PERSON_ARCHIVED", "Person", 3, { familyId: 5 })
  })
})

describe("restorePerson (AUD-5-07)", () => {
  it("requires ADMIN", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "PASTOR" } })
    expect(await restorePerson(3, 5)).toEqual({ error: "Unauthorized" })
    expect(prisma.person.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a familyId mismatch, an active person and a member of an archived family", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 99, archivedAt: new Date(), family: { archivedAt: null } })
    expect(await restorePerson(3, 5)).toEqual({ error: "Person not found" })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 5, archivedAt: null, family: { archivedAt: null } })
    expect(await restorePerson(3, 5)).toEqual({ error: "Person is not archived" })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 5, archivedAt: new Date(), family: { archivedAt: new Date() } })
    expect(await restorePerson(3, 5)).toEqual({ error: "Restore the family first" })
    expect(prisma.person.update).not.toHaveBeenCalled()
  })

  it("clears archivedAt and audits PERSON_RESTORED in the same transaction", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date(), family: { archivedAt: null } })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await restorePerson(3, 5)).toBeUndefined()
    expect(prisma.person.updateMany).toHaveBeenCalledWith({
      where: { id: 3, familyId: 5, archivedAt: { not: null }, family: { archivedAt: null } },
      data: { archivedAt: null, archivedWithFamilyAt: null },
    })
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "PERSON_RESTORED", "Person", 3, { familyId: 5 })
    expect(revalidatePath).toHaveBeenCalledWith("/families/5")
  })

  it("refuses when the family was archived (or the person restored) concurrently since the read", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date(), family: { archivedAt: null } })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await restorePerson(3, 5)).toEqual({ error: "Person could not be restored — reload and try again" })
    expect(logAuditTx).not.toHaveBeenCalledWith(tx, 1, "PERSON_RESTORED", "Person", 3, { familyId: 5 })
  })
})

describe("setPersonDeceased (#3475)", () => {
  it("rejects roles that cannot edit, before any read", async () => {
    for (const role of ["VIEWER", "AUDITOR", "TEACHER"]) {
      ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role } })
      expect(await setPersonDeceased(3, 5, true)).toEqual({ error: "Unauthorized" })
    }
    expect(prisma.person.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a familyId mismatch and an archived person", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 99, archivedAt: null })
    expect(await setPersonDeceased(3, 5, true)).toEqual({ error: "Person not found" })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ familyId: 5, archivedAt: new Date() })
    expect(await setPersonDeceased(3, 5, true)).toEqual({ error: "Person not found" })
    expect(prisma.person.updateMany).not.toHaveBeenCalled()
  })

  it("marks deceased with a conditional write and audits in the same transaction", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    expect(await setPersonDeceased(3, 5, true)).toBeUndefined()
    expect(prisma.person.updateMany).toHaveBeenCalledWith({
      where: { id: 3, familyId: 5, archivedAt: null, deceasedAt: null },
      data: { deceasedAt: expect.any(Date) },
    })
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "PERSON_MARKED_DECEASED", "Person", 3, { familyId: 5 })
    expect(revalidatePath).toHaveBeenCalledWith("/families/5")
  })

  it("clears the flag, and reports a repeat without auditing", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "PASTOR" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })
    expect(await setPersonDeceased(3, 5, false)).toBeUndefined()
    expect(prisma.person.updateMany).toHaveBeenLastCalledWith({
      where: { id: 3, familyId: 5, archivedAt: null, deceasedAt: { not: null } },
      data: { deceasedAt: null },
    })
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "PERSON_DECEASED_CLEARED", "Person", 3, { familyId: 5 })
    jest.mocked(logAuditTx).mockClear()
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 })
    expect(await setPersonDeceased(3, 5, false)).toEqual({ error: "Person is not marked deceased" })
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})

describe("deletePerson", () => {
  it("re-checks archivedAt inside the transaction (a concurrent restore cannot delete an active person)", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock)
      .mockResolvedValueOnce({ familyId: 5, archivedAt: new Date() })
      .mockResolvedValueOnce({ archivedAt: null })
    expect(await deletePerson(3, 5)).toEqual({ error: expect.stringContaining("Archive this person first") })
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  it("requires ADMIN — a PASTOR (who may edit) cannot delete", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "PASTOR" } })
    const r = await deletePerson(3, 5)
    expect(r).toEqual({ error: "Unauthorized" })
    expect(prisma.person.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a familyId mismatch (IDOR) without deleting", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 99 })
    const r = await deletePerson(3, 5)
    expect(r).toEqual({ error: "Person not found" })
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  it("refuses to hard-delete a person who is not archived yet", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    const r = await deletePerson(3, 5)
    expect(r).toEqual({ error: expect.stringContaining("Archive this person first") })
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  // Transaction.personId / PettyCashReceipt.personId / DgrReceipt.personId
  // are all SetNull on delete — a hard delete would silently sever donor links
  // on tax-deductible giving/receipt records. Mirror deleteFamily's guard.
  it("blocks deletion when linked giving/receipt records exist", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    ;(prisma.transaction.count as jest.Mock).mockResolvedValue(1)
    const r = await deletePerson(3, 5)
    expect(r).toMatchObject({ error: expect.stringContaining("Cannot delete") })
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  it("blocks deletion when sacramental register records name the person or spouse", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    ;(prisma.sacramentRecord.count as jest.Mock).mockResolvedValue(2)
    const r = await deletePerson(3, 5)
    expect(r).toEqual({ error: expect.stringContaining("2 sacramental register record(s)") })
    expect(prisma.sacramentRecord.count).toHaveBeenCalledWith({ where: { OR: [{ personId: 3 }, { spouseId: 3 }] } })
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  it("surfaces the friendly error when the Serializable tx aborts on a concurrent write (P2034)", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    ;(prisma.$transaction as jest.Mock).mockRejectedValue({ code: "P2034" })
    const r = await deletePerson(3, 5)
    expect(r).toMatchObject({ error: expect.stringContaining("Cannot delete") })
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  it("maps a concurrent register insert (P2003 Restrict FK) to the archive-instead error", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    ;(prisma.$transaction as jest.Mock).mockRejectedValue({ code: "P2003" })
    const r = await deletePerson(3, 5)
    expect(r).toEqual({
      error: "Cannot delete — a linked record was just added for this person. Archive the family instead.",
    })
    expect(personDeleteTx).not.toHaveBeenCalled()
  })

  it("allows deletion when no linked records exist", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    await expect(deletePerson(3, 5)).rejects.toThrow("NEXT_REDIRECT")
    expect(personDeleteTx).toHaveBeenCalledWith({ where: { id: 3 } })
    expect(logAuditTx).toHaveBeenCalledWith(tx, 1, "PERSON_DELETED", "Person", 3, { familyId: 5 })
  })

  it("audits each cascaded clearance as CLEARANCE_REMOVED inside the delete transaction", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    ;(prisma.personClearance.findMany as jest.Mock).mockResolvedValueOnce([{ id: "ckclr1", type: "WWCC" }])
    await expect(deletePerson(3, 5)).rejects.toThrow("NEXT_REDIRECT")
    expect(logAuditManyTx).toHaveBeenCalledWith(tx, [
      {
        userId: 1,
        action: "CLEARANCE_REMOVED",
        resourceType: "Person",
        resourceId: 3,
        metadata: { type: "WWCC", clearanceId: "ckclr1", cascade: true },
      },
    ])
  })

  it.each([
    ["PERSON_DELETED", logAuditTx],
    ["cascaded CLEARANCE_REMOVED", logAuditManyTx],
  ])("a failed %s audit write rejects the delete transaction (rolled back, no redirect)", async (_n, failing) => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: new Date("2026-01-01") })
    ;(prisma.personClearance.findMany as jest.Mock).mockResolvedValueOnce([{ id: "ckclr1", type: "WWCC" }])
    const auditDown = new Error("audit table unavailable")
    ;(failing as jest.Mock).mockRejectedValueOnce(auditDown)
    await expect(deletePerson(3, 5)).rejects.toBe(auditDown)
    expect(personDeleteTx).toHaveBeenCalledWith({ where: { id: 3 } })
    const tx = prisma.$transaction as jest.Mock
    await expect(tx.mock.results[tx.mock.results.length - 1].value).rejects.toBe(auditDown)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe("createPerson — ministry roles", () => {
  beforeEach(() => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({ id: 5, archivedAt: null })
    ;(prisma.person.create as jest.Mock).mockResolvedValue({ id: 9 })
  })

  it("persists every ticked role, deduped", async () => {
    await expect(
      createPerson(5, undefined, form({ ...VALID, ministryRoles: ["VOLUNTEER", "SUNDAY_SCHOOL_TEACHER", "VOLUNTEER"] }))
    ).rejects.toThrow("NEXT_REDIRECT")
    const data = (prisma.person.create as jest.Mock).mock.calls[0][0].data
    expect(data.ministryRoles).toEqual(["VOLUNTEER", "SUNDAY_SCHOOL_TEACHER"])
  })

  it("stores an empty array when none are ticked", async () => {
    await expect(createPerson(5, undefined, form(VALID))).rejects.toThrow("NEXT_REDIRECT")
    const data = (prisma.person.create as jest.Mock).mock.calls[0][0].data
    expect(data.ministryRoles).toEqual([])
  })

  it("rejects an unknown role before any write", async () => {
    const r = await createPerson(5, undefined, form({ ...VALID, ministryRoles: ["STAFF", "PRESIDENT"] }))
    expect(r).toEqual({ error: "Invalid ministry role" })
    expect(prisma.person.create).not.toHaveBeenCalled()
  })
})

describe("updatePerson — ministry roles", () => {
  beforeEach(() => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  })

  it("writes the submitted roles", async () => {
    await expect(
      updatePerson(3, 5, undefined, form({ ...VALID, ministryRoles: ["STAFF", "YOUTH_LEADER"] }))
    ).rejects.toThrow("NEXT_REDIRECT")
    const data = (prisma.person.updateMany as jest.Mock).mock.calls[0][0].data
    expect(data.ministryRoles).toEqual(["STAFF", "YOUTH_LEADER"])
  })

  it("clears roles when the group is submitted empty", async () => {
    await expect(updatePerson(3, 5, undefined, form(VALID))).rejects.toThrow("NEXT_REDIRECT")
    const data = (prisma.person.updateMany as jest.Mock).mock.calls[0][0].data
    expect(data.ministryRoles).toEqual([])
  })

  it("rejects an unknown role without updating", async () => {
    const r = await updatePerson(3, 5, undefined, form({ ...VALID, ministryRoles: ["NOPE"] }))
    expect(r).toEqual({ error: "Invalid ministry role" })
    expect(prisma.person.updateMany).not.toHaveBeenCalled()
  })

  it("audits the roles through PERSON_UPDATED", async () => {
    await expect(
      updatePerson(3, 5, undefined, form({ ...VALID, ministryRoles: ["VOLUNTEER"] }))
    ).rejects.toThrow("NEXT_REDIRECT")
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "PERSON_UPDATED", "Person", 3, {
      familyId: 5,
      ministryRoles: ["VOLUNTEER"],
    })
  })

  it("still rejects a VIEWER before parsing roles", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "VIEWER" } })
    const r = await updatePerson(3, 5, undefined, form({ ...VALID, ministryRoles: ["STAFF"] }))
    expect(r).toEqual({ error: "Unauthorized" })
    expect(prisma.person.updateMany).not.toHaveBeenCalled()
  })
})

// AUD-1-03: the edit form pre-fills from safeDecrypt, which yields the
// "[decryption error]" placeholder for an unreadable value. Saving the form
// must leave the stored ciphertext untouched, never overwrite it.
describe("updatePerson — unreadable-value placeholder is never written back", () => {
  const PLACEHOLDER = "[decryption error]"
  beforeEach(() => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  })

  async function save(fields: Record<string, string>) {
    await expect(updatePerson(3, 5, undefined, form({ ...VALID, ...fields }))).rejects.toThrow("NEXT_REDIRECT")
    return (prisma.person.updateMany as jest.Mock).mock.calls[0][0].data
  }

  it.each(["notes", "pastoralNotes", "emergencyContactName", "emergencyContactPhone", "workPhone", "homePhone"])(
    "omits %s from the update when it holds the placeholder",
    async (field) => {
      const data = await save({ [field]: PLACEHOLDER })
      expect(data).not.toHaveProperty(field)
    }
  )

  // email/dateOfBirth fail schema format checks if the placeholder reaches
  // validation, so it must be split out before parsing.
  it("omits email and its blind index when email holds the placeholder", async () => {
    const data = await save({ email: PLACEHOLDER })
    expect(data).not.toHaveProperty("email")
    expect(data).not.toHaveProperty("emailHash")
  })

  it("omits dateOfBirth when it holds the placeholder", async () => {
    const data = await save({ dateOfBirth: PLACEHOLDER })
    expect(data).not.toHaveProperty("dateOfBirth")
  })

  it("omits mobile and its blind index when mobile holds the placeholder", async () => {
    const data = await save({ mobile: PLACEHOLDER })
    expect(data).not.toHaveProperty("mobile")
    expect(data).not.toHaveProperty("mobileHash")
  })

  it("still writes other fields alongside an omitted placeholder", async () => {
    const data = await save({ notes: PLACEHOLDER, homePhone: "0299990000" })
    expect(data.homePhone).toBe("enc:0299990000")
  })

  it("still encrypts and writes a normal note", async () => {
    const data = await save({ notes: "hello", pastoralNotes: "care" })
    expect(data.notes).toBe("enc:hello")
    expect(data.pastoralNotes).toBe("enc:care")
  })
})

describe("person create/update audit in the write transaction", () => {
  beforeEach(() => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({ id: 5, archivedAt: null })
    ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({ familyId: 5, archivedAt: null })
    ;(prisma.person.create as jest.Mock).mockResolvedValue({ id: 9 })
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  })

  it("createPerson writes PERSON_CREATED on the tx client", async () => {
    await expect(createPerson(5, undefined, form(VALID))).rejects.toThrow("NEXT_REDIRECT")
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 1, "PERSON_CREATED", "Person", 9, { familyId: 5 })
  })

  it("createPerson returns the audit error when the audit write fails", async () => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await createPerson(5, undefined, form(VALID))).toEqual({ error: AUDIT_FAILED_ERROR })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("updatePerson returns the audit error when the audit write fails", async () => {
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await updatePerson(3, 5, undefined, form(VALID))).toEqual({ error: AUDIT_FAILED_ERROR })
  })

  it("updatePerson writes no audit row when the guarded update matches 0 rows", async () => {
    ;(prisma.person.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    await updatePerson(3, 5, undefined, form(VALID))
    expect(logAuditTx).not.toHaveBeenCalled()
  })
})
