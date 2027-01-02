/** @jest-environment node */
// Backfill of PettyCash{Receipt,Expense}.importKey: text part -> keyed digest.

export {} // module scope
const LEGACY = "2025-09-07|receipt|1|12200|amy taylor"

let mod: typeof import("../../../scripts/hash-pettycash-importkey")
let hashKey: (k: string) => string
let encrypt: (s: string) => string

beforeEach(async () => {
  jest.resetModules()
  process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db" // never connected
  process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString("base64")
  process.env.ENCRYPTION_KEY_ID = "v1"
  mod = await import("../../../scripts/hash-pettycash-importkey")
  ;({ hashStoredImportKey: hashKey } = await import("@/lib/pettyCashImportKey"))
  ;({ encrypt } = await import("@/lib/cryptoCore"))
  jest.spyOn(console, "log").mockImplementation(() => {})
  jest.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  jest.restoreAllMocks()
  for (const k of ["DATABASE_URL", "ENCRYPTION_KEY_V1", "ENCRYPTION_KEY_ID"]) delete process.env[k]
})

type Row = { id: number; importKey: string }

function table(rows: Row[]) {
  return {
    rows,
    findMany: jest.fn(async (a: { where: { id: { gt: number } }; take: number }) =>
      rows.filter((r) => r.id > a.where.id.gt).slice(0, a.take).map((r) => ({ ...r })),
    ),
    updateMany: jest.fn(async (a: { where: Row; data: { importKey: string } }) => {
      const row = rows.find((r) => r.id === a.where.id && r.importKey === a.where.importKey)
      if (!row) return { count: 0 }
      if (rows.some((r) => r !== row && r.importKey === a.data.importKey)) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
      }
      row.importKey = a.data.importKey
      return { count: 1 }
    }),
  }
}

function db(receipts: Row[], expenses: Row[] = []) {
  return {
    receipts: table(receipts),
    expenses: table(expenses),
    delegate: { findMany: jest.fn(async () => [{ id: 900, description: encrypt("Opening balance") }]) },
    people: { findMany: jest.fn(async () => []) },
  }
}

const seed = () =>
  db(
    [{ id: 1, importKey: LEGACY }, { id: 2, importKey: `occurrence:2:${LEGACY}` }, { id: 3, importKey: "2025-09-07|receipt|1|500|" }],
    [{ id: 1, importKey: "2025-09-07|expense|3|1250|example shop" }],
  )

it("dry run (default) counts without writing", async () => {
  const d = seed()
  await expect(mod.hashImportKeys({ ...d, apply: false })).resolves.toEqual({ changed: 3, conflicts: 0, collisions: 0 })
  expect(d.receipts.updateMany).not.toHaveBeenCalled()
  expect(d.expenses.updateMany).not.toHaveBeenCalled()
})

it("apply rewrites both tables, pages by id, and is idempotent", async () => {
  const d = seed()
  await expect(mod.hashImportKeys({ ...d, apply: true, batchSize: 1 })).resolves.toEqual({ changed: 3, conflicts: 0, collisions: 0 })
  expect(d.receipts.rows.map((r) => r.importKey)).toEqual([hashKey(LEGACY), `occurrence:2:${hashKey(LEGACY)}`, "2025-09-07|receipt|1|500|"])
  expect(JSON.stringify([d.receipts.rows, d.expenses.rows])).not.toMatch(/amy|example shop/)
  await expect(mod.hashImportKeys({ ...d, apply: true })).resolves.toEqual({ changed: 0, conflicts: 0, collisions: 0 })
})

it("skips and reports a unique collision without printing the key", async () => {
  const d = db([{ id: 1, importKey: LEGACY }, { id: 2, importKey: hashKey(LEGACY) }])
  await expect(mod.hashImportKeys({ ...d, apply: true })).resolves.toEqual({ changed: 0, conflicts: 0, collisions: 1 })
  expect(d.receipts.rows[0].importKey).toBe(LEGACY)
  expect((console.warn as jest.Mock).mock.calls.flat().join("\n")).not.toContain("amy")
})

it("refuses to --apply when this run's key is not the database's", async () => {
  const d = seed()
  d.delegate.findMany.mockResolvedValue([{ id: 900, description: "enc:v1:AAAA:BBBB:CCCC" }])
  await expect(mod.hashImportKeys({ ...d, apply: true })).rejects.toThrow(/Key check failed/)
  expect(d.receipts.updateMany).not.toHaveBeenCalled()
})
