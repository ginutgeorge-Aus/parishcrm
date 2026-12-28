/** @jest-environment node */
import { POST } from "../route"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { parseCsv } from "@/lib/csv"
import { rateLimit, auditGate } from "@/lib/rateLimit"
import { logAudit } from "@/lib/audit"
import { logger } from "@/lib/logger"
import { exceedsBodyLimit } from "@/lib/bodyLimit"

// Locks in the /api/import/families POST gates (401/403/429/413) plus the
// batch-import behaviour: the row cap, one insert per distinct family,
// re-import skipping existing members (never overwrite,/), and
// per-row error reporting on a family insert failure ( PII-free detail).

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/csv", () => ({ parseCsv: jest.fn() }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(async () => true), auditGate: jest.fn(async () => true) }))
jest.mock("@/lib/bodyLimit", () => ({ exceedsBodyLimit: jest.fn(() => false) }))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  hmacSuburb: jest.fn((v: string) => `shash:${v.trim().toLowerCase()}`),
  hmacEmail: jest.fn((v: string) => `eh:${v}`),
  hmacMobile: jest.fn((v: string) => `mh:${v}`),
}))
jest.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = {
    family: { createMany: jest.fn(), findFirst: jest.fn() },
    person: { findMany: jest.fn(), createMany: jest.fn() },
  }
  // The transaction client is the same mocked client: callbacks run inline.
  client.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(client))
  return { prisma: client }
})

const mockAuth = auth as jest.Mock
const mockParse = parseCsv as jest.Mock

function row(name: string, first: string) {
  return {
    family: { name, memberNo: null, address: null, suburb: null, state: null, postcode: null },
    person: {
      firstName: first,
      lastName: "X",
      role: "HEAD",
      classification: "MEMBER",
      dateOfBirth: null,
      gender: null,
      email: null,
      mobile: null,
    },
  }
}

function req() {
  const file = new File(["csv"], "import.csv")
  return {
    headers: { get: () => null },
    formData: async () => ({ get: (k: string) => (k === "file" ? file : null) }),
  } as never
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(rateLimit as jest.Mock).mockResolvedValue(true)
  ;(exceedsBodyLimit as jest.Mock).mockReturnValue(false)
  mockParse.mockReturnValue({ rows: [], errors: [] })
  ;(prisma.family.createMany as jest.Mock).mockResolvedValue({ count: 1 })
  ;(prisma.family.findFirst as jest.Mock).mockResolvedValue({ id: 10 })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.person.createMany as jest.Mock).mockResolvedValue({ count: 0 })
})

it("401 when unauthenticated", async () => {
  mockAuth.mockResolvedValue(null)
  expect((await POST(req())).status).toBe(401)
})

it("403 when the session is not ADMIN", async () => {
  mockAuth.mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
  expect((await POST(req())).status).toBe(403)
  expect(logAudit).toHaveBeenCalledWith(1, "IMPORT_CSV_REJECTED", "Family", undefined, { reason: "not an admin" }, undefined)
})

it("two 403s write one audit row", async () => {
  mockAuth.mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
  ;(auditGate as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect((await POST(req())).status).toBe(403)
  expect((await POST(req())).status).toBe(403)
  expect(auditGate).toHaveBeenCalledWith("import:families:forbidden-audit:1", 60_000)
  expect(logAudit).toHaveBeenCalledTimes(1)
})

it("429 when rate-limited", async () => {
  ;(rateLimit as jest.Mock).mockResolvedValue(false)
  expect((await POST(req())).status).toBe(429)
})

it("audits only the first 429 per window", async () => {
  // main bucket denies; audit bucket allows once, then denies
  ;(rateLimit as jest.Mock).mockResolvedValue(false)
  ;(auditGate as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect((await POST(req())).status).toBe(429)
  expect((await POST(req())).status).toBe(429)
  expect(auditGate).toHaveBeenCalledWith("import:families:throttle-audit:1", 60_000)
  const rateAudits = (logAudit as jest.Mock).mock.calls.filter((c) => c[4]?.reason === "rate limited")
  expect(rateAudits).toHaveLength(1)
})

it("413 when the row cap is exceeded", async () => {
  mockParse.mockReturnValue({ rows: Array.from({ length: 5001 }, (_, i) => row("F", `P${i}`)), errors: [] })
  const res = await POST(req())
  expect(res.status).toBe(413)
  expect(prisma.family.createMany).not.toHaveBeenCalled()
})

it("inserts each distinct family once, not once per member", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A"), row("Smith", "B")], errors: [] })
  ;(prisma.person.createMany as jest.Mock).mockResolvedValue({ count: 2 })
  const res = await POST(req())
  const body = await res.json()
  expect(prisma.family.createMany).toHaveBeenCalledTimes(1)
  expect(body).toMatchObject({ imported: 2, skipped: 0 })
})

it("scopes the family match to non-archived families", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A")], errors: [] })
  await POST(req())
  expect(prisma.family.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: { name: "Smith", archivedAt: null } })
  )
})

it("surfaces a row error instead of resurrecting members when the name collides with an archived family", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A")], errors: [] })
  // Name is globally unique — scoping the upsert match to archivedAt: null
  // means an archived "Smith" no longer matches, so the createMany insert
  // is skipped (count 0) and no active family matches, so it errors instead of silently resurrecting a member
  // under the frozen archived family.
  ;(prisma.family.createMany as jest.Mock).mockResolvedValue({ count: 0 })
  ;(prisma.family.findFirst as jest.Mock).mockResolvedValue(null)
  const res = await POST(req())
  const body = await res.json()
  expect(body.imported).toBe(0)
  expect(body.errors[0].message).toBe("A X: duplicate record")
  expect(prisma.person.createMany).not.toHaveBeenCalled()
})

it("skips a member that already exists — never overwrites", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A"), row("Smith", "B")], errors: [] })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ familyId: 10, firstName: "A", lastName: "X" }])
  ;(prisma.person.createMany as jest.Mock).mockResolvedValue({ count: 1 })
  const res = await POST(req())
  const body = await res.json()
  expect(body).toMatchObject({ imported: 1, skipped: 1 })
  const createArg = (prisma.person.createMany as jest.Mock).mock.calls[0][0].data
  expect(createArg.map((d: { firstName: string }) => d.firstName)).toEqual(["B"])
})

it("runs the family insert and member insert in one transaction per family", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A"), row("Jones", "B")], errors: [] })
  ;(prisma.person.createMany as jest.Mock).mockResolvedValue({ count: 1 })
  await POST(req())
  expect(prisma.$transaction).toHaveBeenCalledTimes(2)
})

it("records a family id as created only when its insert wrote the row", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A"), row("Jones", "B")], errors: [] })
  // Smith: this import inserted it (count 1). Jones: a racing import won the insert (count 0).
  ;(prisma.family.createMany as jest.Mock).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
  ;(prisma.family.findFirst as jest.Mock).mockResolvedValueOnce({ id: 10 }).mockResolvedValueOnce({ id: 11 })
  ;(prisma.person.createMany as jest.Mock).mockResolvedValue({ count: 1 })
  await POST(req())
  expect(prisma.family.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }))
  expect(logAudit).toHaveBeenCalledWith(
    1,
    "IMPORT_CSV",
    "Family",
    undefined,
    expect.objectContaining({ createdFamilyIds: [10], familiesProcessed: 2 }),
    undefined
  )
})

it("reports a member-number clash when nothing was inserted and no active family matches", async () => {
  mockParse.mockReturnValue({ rows: [{ ...row("Smith", "A"), family: { ...row("Smith", "A").family, memberNo: "M1" } }], errors: [] })
  ;(prisma.family.createMany as jest.Mock).mockResolvedValue({ count: 0 })
  ;(prisma.family.findFirst as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 99 })
  const body = await (await POST(req())).json()
  expect(body.errors[0].message).toBe("A X: member number already in use")
  expect(prisma.person.createMany).not.toHaveBeenCalled()
})

it("reports row errors for the whole family when the member insert fails", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A")], errors: [] })
  ;(prisma.person.createMany as jest.Mock).mockRejectedValue(new Error("boom"))
  const body = await (await POST(req())).json()
  expect(body.imported).toBe(0)
  expect(body.errors[0].message).toBe("A X: record could not be saved")
})

it("audits a row-cap rejection", async () => {
  mockParse.mockReturnValue({ rows: Array.from({ length: 5001 }, (_, i) => row("F", `P${i}`)), errors: [] })
  await POST(req())
  expect(logAudit).toHaveBeenCalledWith(expect.anything(), "IMPORT_CSV_REJECTED", "Family", undefined, expect.any(Object), undefined)
})

it("audits a rate-limit rejection", async () => {
  ;(rateLimit as jest.Mock).mockResolvedValueOnce(false)
  expect((await POST(req())).status).toBe(429)
  expect(logger.warn).toHaveBeenCalledWith("CSV import rejected: rate limited", { actor: 1 })
  expect(logAudit).toHaveBeenCalledWith(
    expect.anything(), "IMPORT_CSV_REJECTED", "Family", undefined, { reason: "rate limited" }, undefined
  )
})

it("audits an oversized request body rejection", async () => {
  ;(exceedsBodyLimit as jest.Mock).mockReturnValue(true)
  expect((await POST(req())).status).toBe(413)
  expect(logAudit).toHaveBeenCalledWith(
    expect.anything(), "IMPORT_CSV_REJECTED", "Family", undefined, { reason: "request body too large" }, undefined
  )
})

it("audits a missing-file rejection", async () => {
  const noFile = { headers: { get: () => null }, formData: async () => ({ get: () => null }) } as never
  expect((await POST(noFile)).status).toBe(400)
  expect(logAudit).toHaveBeenCalledWith(
    expect.anything(), "IMPORT_CSV_REJECTED", "Family", undefined, { reason: "invalid upload", detail: "No file provided" }, undefined
  )
})

it("audits an oversized file rejection", async () => {
  const big = new File(["x"], "big.csv")
  Object.defineProperty(big, "size", { value: 6 * 1024 * 1024 })
  const r = { headers: { get: () => null }, formData: async () => ({ get: () => big }) } as never
  expect((await POST(r)).status).toBe(413)
  expect(logAudit).toHaveBeenCalledWith(
    expect.anything(), "IMPORT_CSV_REJECTED", "Family", undefined,
    { reason: "file too large", bytes: 6 * 1024 * 1024 }, undefined
  )
})

it("reports a transaction timeout apart from a data error", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A")], errors: [] })
  ;(prisma.person.createMany as jest.Mock).mockRejectedValue(Object.assign(new Error("Transaction already closed"), { code: "P2028" }))
  const body = await (await POST(req())).json()
  expect(body.errors[0].message).toBe("A X: import timed out, nothing saved for this family; retry or split the file")
})

it("does not report a timeout for a non-P2028 error whose message mentions a closed transaction", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A")], errors: [] })
  ;(prisma.person.createMany as jest.Mock).mockRejectedValue(new Error("Transaction already closed"))
  const body = await (await POST(req())).json()
  expect(body.errors[0].message).not.toContain("timed out")
})

it("reports a PII-free row error when a family insert fails on a memberNo clash", async () => {
  mockParse.mockReturnValue({ rows: [row("Smith", "A")], errors: [] })
  ;(prisma.family.createMany as jest.Mock).mockRejectedValue(
    new Error("Unique constraint failed on the fields: (`memberNo`)")
  )
  const res = await POST(req())
  const body = await res.json()
  expect(body.imported).toBe(0)
  expect(body.errors[0].message).toBe("A X: member number already in use")
  expect(prisma.person.createMany).not.toHaveBeenCalled()
})
