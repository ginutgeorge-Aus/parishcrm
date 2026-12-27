/** @jest-environment node */
// #1254 backfill: moves the legacy "--- Membership form (intake) ---" block out
// of Family.notes into the staff-only Family.intakeNotes. Dry run writes
// nothing; apply is guarded, idempotent, and never overwrites unreadable notes.

export {} // module scope

type Row = { id: number; notes: string | null; intakeNotes: string | null }

let mod: typeof import("../../../scripts/backfill-intake-notes")
let core: typeof import("@/lib/cryptoCore")

beforeAll(async () => {
  process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 3).toString("base64")
  process.env.ENCRYPTION_KEY_ID = "v1"
  process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db" // never connected — fake db injected
  mod = await import("../../../scripts/backfill-intake-notes")
  core = await import("@/lib/cryptoCore")
})

afterAll(() => {
  for (const k of ["ENCRYPTION_KEY_V1", "ENCRYPTION_KEY_ID", "DATABASE_URL"]) delete process.env[k]
})

const HEADER = "--- Membership form (intake) ---"
const BLOCK_A = `${HEADER}\nQualification/Profession: Nurse\nSpouse's church: St Mary`
const BLOCK_B = `${HEADER}\nRelatives in Australia:\n  - Ann, Sydney (Sister)`

type Guard = { where: { id: number; notes: string; intakeNotes: string | null }; data: { notes: string | null; intakeNotes: string } }

/** In-memory Family table honouring the backfill's query shape and guarded updateMany. */
function fakeDb(initial: Row[], afterRead?: (rows: Map<number, Row>) => void) {
  const rows = new Map(initial.map((r) => [r.id, { ...r }]))
  let hook = afterRead
  const update = jest.fn(async ({ where, data }: Guard) => {
    const r = rows.get(where.id)
    if (!r || r.notes !== where.notes || r.intakeNotes !== where.intakeNotes) return { count: 0 }
    r.notes = data.notes
    r.intakeNotes = data.intakeNotes
    return { count: 1 }
  })
  const db = {
    family: {
      findMany: jest.fn(async ({ where, take }: { where: { id: { gt: number } }; take: number }) => {
        const page = [...rows.values()]
          .filter((r) => r.id > where.id.gt && r.notes !== null)
          .sort((a, b) => a.id - b.id)
          .slice(0, take)
          .map((r) => ({ id: r.id, notes: r.notes, intakeNotes: r.intakeNotes }))
        hook?.(rows)
        hook = undefined
        return page
      }),
      updateMany: update,
    },
  }
  return { db, rows, update }
}

const plain = (v: string | null) => (v === null ? null : core.decrypt(v))

describe("splitIntakeBlocks", () => {
  it("returns no blocks when the header is absent", () => {
    expect(mod.splitIntakeBlocks("Just staff text")).toEqual({ rest: "Just staff text", blocks: [] })
  })
  it("extracts a block alone", () => {
    expect(mod.splitIntakeBlocks(BLOCK_A)).toEqual({ rest: "", blocks: [BLOCK_A] })
  })
  it("keeps staff text before and after the block", () => {
    expect(mod.splitIntakeBlocks(`Called Monday\n\n${BLOCK_A}\n\nFollow up`)).toEqual({ rest: "Called Monday\n\nFollow up", blocks: [BLOCK_A] })
  })
})

describe("splitIntakeBlocks edge cases", () => {
  it("moves multiline intake values (continuation lines of any shape) with the block", () => {
    const block = `${HEADER}\nQualification/Profession: Nurse\nand midwife, 12 Example St\nSydney 2000\nSpouse's church: St Mary`
    expect(mod.splitIntakeBlocks(`Staff\n\n${block}\n\nFollow up`)).toEqual({ rest: "Staff\n\nFollow up", blocks: [block] })
  })
  it("ends the block at a blank line, so separated staff text stays in notes", () => {
    expect(mod.splitIntakeBlocks(`${BLOCK_A}\n\nCalled 3 Dec, ring back`)).toEqual({ rest: "Called 3 Dec, ring back", blocks: [BLOCK_A] })
  })
  it("moves a header-only block", () => {
    expect(mod.splitIntakeBlocks(`Staff\n\n${HEADER}`)).toEqual({ rest: "Staff", blocks: [HEADER] })
  })
  it("matches a header with leading whitespace or different case, and normalises it", () => {
    expect(mod.splitIntakeBlocks(`  ${HEADER.toUpperCase()}  \nQualification/Profession: Nurse`)).toEqual({
      rest: "",
      blocks: [`${HEADER}\nQualification/Profession: Nurse`],
    })
  })
  it("handles CRLF line endings and leaves the other lines byte-for-byte", () => {
    expect(mod.splitIntakeBlocks(`Staff\r\n\r\n${HEADER}\r\nQualification/Profession: Nurse`)).toEqual({
      rest: "Staff\r",
      blocks: [`${HEADER}\nQualification/Profession: Nurse`],
    })
  })
  it("leaves staff spacing untouched (no newline collapsing or trimming)", () => {
    expect(mod.splitIntakeBlocks(`Line1\n\n\n\nLine2\n\n${BLOCK_A}`).rest).toBe("Line1\n\n\n\nLine2")
    expect(mod.splitIntakeBlocks(`  indented\n\n${BLOCK_A}`).rest).toBe("  indented")
  })
  it("keeps a header with trailing text in notes (reported as leftover by the backfill)", () => {
    expect(mod.splitIntakeBlocks(`${HEADER} extra\nQualification/Profession: Nurse`)).toEqual({
      rest: `${HEADER} extra\nQualification/Profession: Nurse`,
      blocks: [],
    })
  })
})

describe("backfillIntakeNotes", () => {
  beforeEach(() => jest.spyOn(console, "warn").mockImplementation(() => {}))
  afterEach(() => jest.restoreAllMocks())

  const run = (db: unknown, apply = true) => mod.backfillIntakeNotes(db as never, apply, 2)

  it("block alone: notes becomes null, block lands in intakeNotes", async () => {
    const { db, rows } = fakeDb([{ id: 1, notes: core.encrypt(BLOCK_A), intakeNotes: null }])
    expect(await run(db)).toMatchObject({ changed: 1, unreadable: 0 })
    expect(rows.get(1)!.notes).toBeNull()
    expect(plain(rows.get(1)!.intakeNotes)).toBe(BLOCK_A)
  })

  it("block + staff text: staff text stays in notes", async () => {
    const { db, rows } = fakeDb([{ id: 1, notes: core.encrypt(`Staff line\n\n${BLOCK_A}`), intakeNotes: null }])
    await run(db)
    expect(plain(rows.get(1)!.notes)).toBe("Staff line")
    expect(plain(rows.get(1)!.intakeNotes)).toBe(BLOCK_A)
  })

  it("multiple blocks: all moved, joined with a blank line, appended to existing intakeNotes", async () => {
    const { db, rows } = fakeDb([{ id: 1, notes: core.encrypt(`${BLOCK_A}\n\nMid text\n\n${BLOCK_B}`), intakeNotes: core.encrypt("Existing") }])
    await run(db)
    expect(plain(rows.get(1)!.notes)).toBe("Mid text")
    expect(plain(rows.get(1)!.intakeNotes)).toBe(`Existing\n\n${BLOCK_A}\n\n${BLOCK_B}`)
  })

  it("no block: untouched, no write", async () => {
    const orig = core.encrypt("Plain staff note")
    const { db, rows, update } = fakeDb([{ id: 1, notes: orig, intakeNotes: null }])
    expect(await run(db)).toMatchObject({ changed: 0 })
    expect(update).not.toHaveBeenCalled()
    expect(rows.get(1)!.notes).toBe(orig)
  })

  it("dry run counts but writes nothing", async () => {
    const { db, update } = fakeDb([{ id: 1, notes: core.encrypt(BLOCK_A), intakeNotes: null }])
    expect(await run(db, false)).toMatchObject({ changed: 1 })
    expect(update).not.toHaveBeenCalled()
  })

  it("re-run is a no-op", async () => {
    const { db, rows } = fakeDb([{ id: 1, notes: core.encrypt(`Staff\n\n${BLOCK_A}`), intakeNotes: null }])
    await run(db)
    const snapshot = { ...rows.get(1)! }
    expect(await run(db)).toMatchObject({ changed: 0 })
    expect(rows.get(1)).toEqual(snapshot)
  })

  it("unreadable notes (or intakeNotes) are skipped and counted, never overwritten", async () => {
    const bad = "enc:v1:AAAA:AAAA:AAAA"
    const { db, rows } = fakeDb([
      { id: 1, notes: bad, intakeNotes: null },
      { id: 2, notes: core.encrypt(BLOCK_A), intakeNotes: bad },
    ])
    expect(await run(db)).toMatchObject({ changed: 0, unreadable: 2 })
    expect(rows.get(1)!.notes).toBe(bad)
    expect(rows.get(2)!.intakeNotes).toBe(bad)
  })

  it("does not overwrite a family edited between read and write", async () => {
    const edited = core.encrypt("Edited by staff")
    const { db, rows } = fakeDb([{ id: 1, notes: core.encrypt(BLOCK_A), intakeNotes: null }], (r) => {
      r.set(1, { id: 1, notes: edited, intakeNotes: null })
    })
    expect(await run(db)).toMatchObject({ changed: 0, conflicts: 1 })
    expect(rows.get(1)!.notes).toBe(edited)
  })

  it("handles a legacy plaintext (not enc:) notes value", async () => {
    const { db, rows } = fakeDb([{ id: 1, notes: `Staff\n\n${BLOCK_A}`, intakeNotes: null }])
    expect(await run(db)).toMatchObject({ changed: 1, unreadable: 0 })
    expect(plain(rows.get(1)!.notes)).toBe("Staff")
    expect(plain(rows.get(1)!.intakeNotes)).toBe(BLOCK_A)
  })

  it("counts and warns about an unmatched header variant, leaving the row alone", async () => {
    const orig = core.encrypt(`${HEADER} extra\nQualification/Profession: Nurse`)
    const { db, rows, update } = fakeDb([{ id: 1, notes: orig, intakeNotes: null }])
    expect(await run(db)).toMatchObject({ changed: 0, leftover: 1 })
    expect(update).not.toHaveBeenCalled()
    expect(rows.get(1)!.notes).toBe(orig)
  })

  it("moves a multiline intake block end to end and leaves no continuation text in notes", async () => {
    const block = `${HEADER}\nQualification/Profession: Nurse\nsecond line of value\nthird line`
    const { db, rows } = fakeDb([{ id: 1, notes: core.encrypt(`Staff\n\n${block}`), intakeNotes: null }])
    expect(await run(db)).toMatchObject({ changed: 1, leftover: 0 })
    expect(plain(rows.get(1)!.notes)).toBe("Staff")
    expect(plain(rows.get(1)!.intakeNotes)).toBe(block)
  })

  it("pages through the id cursor: every row on later pages is moved and counted", async () => {
    const { db, rows } = fakeDb([1, 2, 3, 4, 5].map((id) => ({ id, notes: core.encrypt(BLOCK_A), intakeNotes: null })))
    expect(await run(db)).toMatchObject({ changed: 5, scanned: 5 })
    for (const id of [1, 2, 3, 4, 5]) expect(rows.get(id)!.notes).toBeNull()
  })

  it("warns about a header with internal whitespace variants", async () => {
    const orig = core.encrypt("--- Membership  form (intake) ---\nQualification/Profession: Nurse")
    const { db } = fakeDb([{ id: 1, notes: orig, intakeNotes: null }])
    expect(await run(db)).toMatchObject({ changed: 0, leftover: 1 })
  })
})
