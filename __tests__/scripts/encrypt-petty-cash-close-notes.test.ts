/** @jest-environment node */
// #934 item 6: encrypt plaintext close notes on closed petty-cash sessions. Mocks only; no DB.

export {} // module scope

type Row = { id: number; status: "OPEN" | "CLOSED"; notes: string | null }

let mod: typeof import("../../scripts/encrypt-petty-cash-close-notes")
let core: typeof import("@/lib/cryptoCore")

beforeAll(async () => {
  process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 5).toString("base64")
  process.env.ENCRYPTION_KEY_ID = "v1"
  process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db" // never connected
  mod = await import("../../scripts/encrypt-petty-cash-close-notes")
  core = await import("@/lib/cryptoCore")
})

afterAll(() => {
  for (const k of ["ENCRYPTION_KEY_V1", "ENCRYPTION_KEY_ID", "DATABASE_URL"]) delete process.env[k]
})

/**
 * In-memory PettyCashSession fake honouring the query shape and guarded write.
 *
 * @param initial - seed rows
 * @param afterRead - runs once after the first page read (simulates a concurrent edit)
 */
function fakeDb(initial: Row[], afterRead?: (rows: Map<number, Row>) => void) {
  const rows = new Map(initial.map((r) => [r.id, { ...r }]))
  let hook = afterRead
  const updateMany = jest.fn(async ({ where, data }: { where: { id: number; status: string; notes: string }; data: { notes: string } }) => {
    const r = rows.get(where.id)
    if (!r || r.status !== where.status || r.notes !== where.notes) return { count: 0 }
    r.notes = data.notes
    return { count: 1 }
  })
  const db = {
    pettyCashSession: {
      findMany: jest.fn(async ({ where, take }: { where: { id: { gt: number } }; take: number }) => {
        const page = [...rows.values()]
          .filter((r) => r.id > where.id.gt && r.status === "CLOSED" && r.notes !== null)
          .sort((a, b) => a.id - b.id)
          .slice(0, take)
          .map((r) => ({ id: r.id, notes: r.notes }))
        if (hook) { const h = hook; hook = undefined; h(rows) }
        return page
      }),
      updateMany,
    },
  }
  return { db, rows, updateMany }
}

beforeEach(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

const seed = (): Row[] => [
  { id: 1, status: "CLOSED", notes: "Short by $5" },
  { id: 2, status: "CLOSED", notes: null },
  { id: 3, status: "OPEN", notes: "draft plaintext" },
  { id: 4, status: "CLOSED", notes: "" },
  { id: 5, status: "CLOSED", notes: "Over by $2" },
]

describe("backfillCloseNotes", () => {
  it("dry run counts and writes nothing", async () => {
    const { db, rows, updateMany } = fakeDb(seed())
    expect(await mod.backfillCloseNotes(db, false, 2)).toEqual({ changed: 2, skipped: 0, scanned: 3 })
    expect(updateMany).not.toHaveBeenCalled()
    expect(rows.get(1)!.notes).toBe("Short by $5")
  })

  it("apply encrypts only plaintext notes on closed sessions, across pages", async () => {
    const { db, rows } = fakeDb(seed())
    expect(await mod.backfillCloseNotes(db, true, 1)).toEqual({ changed: 2, skipped: 0, scanned: 3 })
    expect(core.keyIdOf(rows.get(1)!.notes!)).not.toBeNull()
    expect(core.decrypt(rows.get(1)!.notes!)).toBe("Short by $5")
    expect(core.decrypt(rows.get(5)!.notes!)).toBe("Over by $2")
    expect(rows.get(3)!.notes).toBe("draft plaintext") // OPEN untouched
    expect(rows.get(4)!.notes).toBe("")
  })

  it("is idempotent", async () => {
    const { db, updateMany } = fakeDb(seed())
    await mod.backfillCloseNotes(db, true, 10)
    updateMany.mockClear()
    expect(await mod.backfillCloseNotes(db, true, 10)).toEqual({ changed: 0, skipped: 0, scanned: 3 })
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("skips a row edited between read and write", async () => {
    const { db, rows } = fakeDb(seed(), (r) => { r.get(1)!.notes = "edited concurrently" })
    expect(await mod.backfillCloseNotes(db, true, 10)).toEqual({ changed: 1, skipped: 1, scanned: 3 })
    expect(rows.get(1)!.notes).toBe("edited concurrently")
  })
})
