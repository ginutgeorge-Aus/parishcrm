/** @jest-environment node */
// #459 backfill: rewrite legacy full-number Transaction.bankRef values to the
// hashed at-rest format. Must be dry-run by default, idempotent, never clobber a
// row that changed under it, and survive a unique collision with a hashed twin.

export {} // module scope (keeps KEY1 etc. out of the global script scope)
const KEY1 = Buffer.alloc(32, 7).toString("base64")
const ACCT = "987654321"

type Row = { id: number; bankRef: string | null; updatedAt?: Date }
type Write = { where: { id: number; bankRef: string | null }; data: { bankRef: string; updatedAt: Date } }
type PersonRow = { id: number; email: string | null; emailHash: string | null; mobile: string | null; mobileHash: string | null }
type Where = { id?: { gt?: number; in?: number[] } | number; bankRef?: { in?: string[] }; description?: { startsWith?: string } }

/**
 * In-memory Transaction table honouring the conditional updateMany and the
 * bankRef unique index; `runWrites` is all-or-nothing like the script's
 * interactive transaction (StaleWriteError when a guarded write matches none).
 * `descriptions` backs the v1 description fallback canary; `persons` backs the
 * Person blind-index canary (none by default, so the fallback is exercised).
 */
function fakeDb(
  initial: Row[],
  hooks: { beforeWrite?: (rows: Map<number, Row>) => void } = {},
  descriptions: () => { id: number; description: string }[] = () => [{ id: 900, description: v1Canary() }],
  persons: () => PersonRow[] = () => [],
) {
  const rows = new Map(initial.map((r) => [r.id, { ...r }]))
  const people = { findMany: jest.fn(async () => persons()) }
  const delegate = {
    findMany: jest.fn(async (args: { where?: Where; take?: number }) => {
      if (args.where?.description) return descriptions()
      const w = args.where?.id
      const refIn = args.where?.bankRef?.in
      const all = [...rows.values()].sort((a, b) => a.id - b.id)
      const out = refIn
        ? all.filter((r) => r.bankRef !== null && refIn.includes(r.bankRef))
        : typeof w === "number"
          ? all.filter((r) => r.id === w)
          : w?.in
            ? all.filter((r) => w.in!.includes(r.id))
            : all.filter((r) => w?.gt === undefined || r.id > w.gt)
      return out.slice(0, args.take ?? out.length).map((r) => ({ ...r }))
    }),
  }
  const runWrites = jest.fn(async (writes: Write[]) => {
    hooks.beforeWrite?.(rows)
    hooks.beforeWrite = undefined
    const next = new Map([...rows].map(([k, v]) => [k, { ...v }]))
    for (const w of writes) {
      const r = next.get(w.where.id)
      if (!r || r.bankRef !== w.where.bankRef) throw new mod.StaleWriteError(w.where.id)
      if ([...next.values()].some((o) => o.id !== r.id && o.bankRef === w.data.bankRef)) {
        throw Object.assign(new Error("Unique constraint failed on the fields: (`bankRef`)"), { code: "P2002" })
      }
      r.bankRef = w.data.bankRef
      r.updatedAt = w.data.updatedAt // like Prisma: an explicit @updatedAt value is stored as given
    }
    for (const [k, v] of next) rows.set(k, v)
  })
  return { rows, delegate, people, runWrites }
}

let mod: typeof import("../../../scripts/hash-bankref-account")
let hashStoredBankRef: (ref: string) => string
let encrypt: (plaintext: string) => string
let hmacEmail: (email: string) => string
let hmacMobile: (mobile: string) => string
let resetKeyringCache: () => void
/** A description encrypted under the test's v1 key. */
const v1Canary = () => encrypt("Opening balance")

beforeEach(async () => {
  jest.resetModules()
  process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db" // never connected — delegate injected
  process.env.ENCRYPTION_KEY_V1 = KEY1
  process.env.ENCRYPTION_KEY_ID = "v1"
  mod = await import("../../../scripts/hash-bankref-account")
  const { createBankRefHasher } = await import("@/lib/bankRefHash")
  hashStoredBankRef = (ref) => createBankRefHasher().stored(ref)
  ;({ encrypt, hmacEmail, hmacMobile, resetKeyringCache } = await import("@/lib/cryptoCore"))
  jest.spyOn(console, "log").mockImplementation(() => {})
  jest.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  jest.restoreAllMocks()
  for (const k of ["DATABASE_URL", "ENCRYPTION_KEY_V1", "ENCRYPTION_KEY_V2", "ENCRYPTION_KEY_ID"]) delete process.env[k]
})

const STAMP = new Date("2025-01-02T03:04:05.000Z")
const legacy = (id: number, ref: string): Row => ({ id, bankRef: ref, updatedAt: STAMP })
const seed = (): Row[] => [
  legacy(1, `ANZ_${ACCT}_20250623_60.00_PAYMENTFROMJACK_5176894`),
  legacy(2, `ANZ_${ACCT}_20250623_100.00_SPLIT_5186894#2`),
  legacy(3, `XFER_OUT_ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_123456`),
  legacy(4, `OFX_000111224821_20260902_200.00_TRANSFER_0001112248210001`),
  legacy(5, "QIF_PA3_20260905_10.00_SHOP_1"),
  legacy(6, "PC_R_12"),
  legacy(7, null as unknown as string),
]

it("dry run (default) counts legacy rows without writing", async () => {
  const db = fakeDb(seed())
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: false })
  expect(res).toEqual({ changed: 5, conflicts: 0, collisions: 0 })
  expect(db.runWrites).not.toHaveBeenCalled()
  expect(db.rows.get(1)!.bankRef).toContain(ACCT)
})

it("apply rewrites ANZ, split siblings, XFER_OUT pairs and OFX; hashes QIF descriptions, leaves manual refs alone", async () => {
  const db = fakeDb(seed())
  const before = seed()
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  expect(res).toEqual({ changed: 5, conflicts: 0, collisions: 0 })
  for (const r of before) expect(db.rows.get(r.id)!.bankRef).toBe(r.bankRef === null ? null : hashStoredBankRef(r.bankRef))
  for (const r of db.rows.values()) {
    expect(r.bankRef ?? "").not.toContain(ACCT)
    expect(r.bankRef ?? "").not.toContain("000111224821")
  }
  expect(db.rows.get(2)!.bankRef).toMatch(/#2$/)
  // The XFER_OUT leg = XFER_OUT_ + the hashed deposit ref, so xferOutRef() pairing holds.
  expect(db.rows.get(3)!.bankRef).toBe(`XFER_OUT_${hashStoredBankRef(before[2].bankRef!.slice("XFER_OUT_".length))}`)
  expect(db.rows.get(5)!.bankRef).toMatch(/^QIF_PA3_20260905_10\.00_d[0-9a-f]{16}_1$/)
  expect(db.rows.get(6)!.bankRef).toBe("PC_R_12")
})

it("pins updatedAt: the backfill never bumps the optimistic-concurrency token", async () => {
  const db = fakeDb(seed())
  await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  for (const w of db.runWrites.mock.calls.flatMap(([ws]) => ws)) expect(w.data.updatedAt).toEqual(STAMP)
  for (const r of db.rows.values()) expect(r.updatedAt).toEqual(STAMP)
})

it("is idempotent: a second apply run changes nothing", async () => {
  const db = fakeDb(seed())
  await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  const snapshot = [...db.rows.values()].map((r) => ({ ...r }))
  db.runWrites.mockClear()
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  expect(res).toEqual({ changed: 0, conflicts: 0, collisions: 0 })
  expect(db.runWrites).not.toHaveBeenCalled()
  expect([...db.rows.values()]).toEqual(snapshot)
})

it("never overwrites a row that changed between read and write (conditional update)", async () => {
  const concurrent = hashStoredBankRef(`ANZ_${ACCT}_20250623_60.00_PAYMENTFROMJACK_5176894`)
  // Another writer (e.g. a newer app instance) rewrites row 1 after the batch read.
  const db = fakeDb([seed()[0]], { beforeWrite: (rows) => (rows.get(1)!.bankRef = concurrent) })
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  // Re-read shows it is already hashed → resolved, not a conflict, nothing clobbered.
  expect(res).toEqual({ changed: 0, conflicts: 0, collisions: 0 })
  expect(db.rows.get(1)!.bankRef).toBe(concurrent)
})

it("retries a row that changed to another legacy value and writes the fresh value", async () => {
  const fresh = `ANZ_${ACCT}_20250623_60.00_EDITED_1`
  const db = fakeDb([seed()[0]], { beforeWrite: (rows) => (rows.get(1)!.bankRef = fresh) })
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  expect(res).toEqual({ changed: 1, conflicts: 0, collisions: 0 })
  expect(db.rows.get(1)!.bankRef).toBe(hashStoredBankRef(fresh))
})

it("a unique collision with an existing hashed twin is skipped and reported; the rest of the batch commits", async () => {
  const ref = `ANZ_${ACCT}_20250623_60.00_PAYMENTFROMJACK_5176894`
  const db = fakeDb([legacy(1, ref), legacy(2, `ANZ_${ACCT}_20250624_5.00_OTHER_1`), { id: 3, bankRef: hashStoredBankRef(ref) }])
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  expect(res).toEqual({ changed: 1, conflicts: 0, collisions: 1 })
  expect(db.rows.get(1)!.bankRef).toBe(ref) // untouched, needs a manual decision
  expect(db.rows.get(2)!.bankRef).not.toContain(ACCT)
  // Logs never print a ref (they hold the account number).
  const logged = [...(console.warn as jest.Mock).mock.calls, ...(console.log as jest.Mock).mock.calls].flat().join("\n")
  expect(logged).not.toContain(ACCT)
})

describe("deposit + XFER_OUT_ leg pairing", () => {
  const deposit = `ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_123456`
  const leg = `XFER_OUT_${deposit}`

  it("writes a deposit and its leg in one transaction even when they fall in different batches", async () => {
    const db = fakeDb([legacy(1, deposit), legacy(2, `ANZ_${ACCT}_20250723_5.00_OTHER_1`), legacy(3, leg)])
    const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true, batchSize: 1 })
    expect(res).toEqual({ changed: 3, conflicts: 0, collisions: 0 })
    expect(db.runWrites.mock.calls[0][0].map((w) => w.where.id)).toEqual([1, 3])
    expect(db.rows.get(3)!.bankRef).toBe(`XFER_OUT_${db.rows.get(1)!.bankRef}`)
  })

  it("a collision on the leg leaves the deposit legacy too (pair never split), reported once per row", async () => {
    const db = fakeDb([legacy(1, deposit), legacy(2, leg), { id: 3, bankRef: hashStoredBankRef(leg) }])
    const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true, batchSize: 1 })
    expect(res).toEqual({ changed: 0, conflicts: 0, collisions: 2 })
    expect(db.rows.get(1)!.bankRef).toBe(deposit)
    expect(db.rows.get(2)!.bankRef).toBe(leg)
  })
})

describe("v1 key check (apply only)", () => {
  it("does not run the canary when there is nothing to rewrite (#514)", async () => {
    const db = fakeDb([legacy(5, "QIF_PA3_20260905_10.00__1"), legacy(6, "PC_R_12")], {}, () => [], () => [])
    const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
    expect(res).toEqual({ changed: 0, conflicts: 0, collisions: 0 })
    expect(db.runWrites).not.toHaveBeenCalled()
  })

  it("refuses to --apply when the v1 canary does not decrypt with this run's key — nothing written", async () => {
    const foreign = v1Canary()
    jest.resetModules()
    process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString("base64") // not the DB's key
    mod = await import("../../../scripts/hash-bankref-account")
    const db = fakeDb(seed(), {}, () => [{ id: 900, description: foreign }])
    await expect(mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })).rejects.toThrow(
      /Key check failed: Transaction #900 does not decrypt/,
    )
    expect(db.runWrites).not.toHaveBeenCalled()
    expect(db.rows.get(1)!.bankRef).toContain(ACCT)
  })

  it("refuses to --apply when neither a blind index nor a v1-encrypted description exists to check against", async () => {
    const db = fakeDb(seed(), {}, () => [{ id: 901, description: "plain text" }], () => [])
    await expect(mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })).rejects.toThrow(/no v1-encrypted/)
    expect(db.runWrites).not.toHaveBeenCalled()
  })

  describe("blind-index canary (survives key rotation)", () => {
    const KEY2 = Buffer.alloc(32, 3).toString("base64")
    /** Rotate to v2: new writes (and the rotated rows) are v2-encrypted. */
    const rotate = () => {
      process.env.ENCRYPTION_KEY_V2 = KEY2
      process.env.ENCRYPTION_KEY_ID = "v2"
      resetKeyringCache()
    }
    /** A Person row as the app writes it: v2 ciphertext + v1-derived blind indexes. */
    const person = (id: number): PersonRow => ({
      id,
      email: encrypt("Member@Example.com"),
      emailHash: hmacEmail("Member@Example.com"),
      mobile: encrypt("0400 000 000"),
      mobileHash: hmacMobile("0400 000 000"),
    })

    it("passes with the right key after rotation, though no row is v1-encrypted any more", async () => {
      rotate()
      const persons = [person(10)]
      const v2Only = [{ id: 900, description: encrypt("Opening balance") }]
      const db = fakeDb(seed(), {}, () => v2Only, () => persons)
      const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
      expect(res.changed).toBe(5)
      expect(db.rows.get(1)!.bankRef).not.toContain(ACCT)
    })

    it("passes on a mobile hash when the person has no email", async () => {
      rotate()
      const persons = [{ ...person(11), email: null, emailHash: null }]
      const db = fakeDb(seed(), {}, () => [], () => persons)
      await expect(mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })).resolves.toMatchObject({
        changed: 5,
      })
    })

    // cryptoCore caches its keyring, so each env change below is followed by resetKeyringCache().
    it("refuses when this run's v1 key differs (current key still decrypts) — nothing written, no PII in the error", async () => {
      rotate()
      const persons = [person(12)]
      process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString("base64") // wrong v1, right v2
      resetKeyringCache()
      const db = fakeDb(seed(), {}, () => [], () => persons)
      const err = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true }).catch((e: Error) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toMatch(/Key check failed: no stored Person emailHash\/mobileHash/)
      expect((err as Error).message).not.toMatch(/example\.com|0400|enc:/i)
      expect(db.runWrites).not.toHaveBeenCalled()
      expect(db.rows.get(1)!.bankRef).toContain(ACCT)
    })

    it("refuses when the stored values do not decrypt with this keyring", async () => {
      rotate()
      const persons = [person(13)]
      process.env.ENCRYPTION_KEY_V2 = Buffer.alloc(32, 5).toString("base64") // v2 not the DB's
      resetKeyringCache()
      const db = fakeDb(seed(), {}, () => [], () => persons)
      await expect(mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })).rejects.toThrow(
        /Key check failed/,
      )
      expect(db.runWrites).not.toHaveBeenCalled()
    })
  })

  it("the dry run does not need the key check", async () => {
    const db = fakeDb(seed(), {}, () => [])
    await expect(mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: false })).resolves.toEqual({
      changed: 5,
      conflicts: 0,
      collisions: 0,
    })
  })
})

it("dry run reports rows whose hashed twin already exists as collisions", async () => {
  const ref = `ANZ_${ACCT}_20250623_60.00_PAYMENTFROMJACK_5176894`
  const db = fakeDb([legacy(1, ref), legacy(2, `ANZ_${ACCT}_20250624_5.00_OTHER_1`), { id: 3, bankRef: hashStoredBankRef(ref) }])
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: false })
  expect(res).toEqual({ changed: 1, conflicts: 0, collisions: 1 })
  expect(db.runWrites).not.toHaveBeenCalled()
})

it("dry run reports a deposit whose XFER_OUT_ mate's hashed twin exists (same units as --apply)", async () => {
  const deposit = `ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_123456`
  const leg = `XFER_OUT_${deposit}`
  const rows = () => [legacy(1, deposit), legacy(2, leg), { id: 3, bankRef: hashStoredBankRef(leg) }]
  const dry = fakeDb(rows())
  const res = await mod.hashBankRefs({ delegate: dry.delegate, people: dry.people, runWrites: dry.runWrites, apply: false })
  // Both halves of the pair are reported (and the CLI exits non-zero on collisions > 0)...
  expect(res).toEqual({ changed: 0, conflicts: 0, collisions: 2 })
  expect(dry.runWrites).not.toHaveBeenCalled()
  // ...exactly as apply does.
  const live = fakeDb(rows())
  expect(await mod.hashBankRefs({ delegate: live.delegate, people: live.people, runWrites: live.runWrites, apply: true })).toEqual(res)
})

it("dry run counts a pair once even when its halves fall in different batches", async () => {
  const deposit = `ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_123456`
  const db = fakeDb([legacy(1, deposit), legacy(2, `ANZ_${ACCT}_20250624_5.00_OTHER_1`), legacy(3, `XFER_OUT_${deposit}`)])
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: false, batchSize: 1 })
  expect(res).toEqual({ changed: 3, conflicts: 0, collisions: 0 })
})

it("a pair whose deposit changed concurrently is retried as a unit, never half-hashed", async () => {
  const deposit = `ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_123456`
  const edited = `ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_999999`
  // Deposit changes between read and write; its leg does not (so the leg's guarded write alone would succeed).
  let writes = 0
  const db = fakeDb([legacy(1, deposit), legacy(2, `XFER_OUT_${deposit}`)])
  const inner = db.runWrites.getMockImplementation()!
  db.runWrites.mockImplementation(async (w) => {
    if (writes++ === 0) db.rows.get(1)!.bankRef = edited
    return inner(w)
  })
  const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
  // The failing attempts wrote nothing; the retry re-read both rows and wrote them together.
  expect(db.rows.get(1)!.bankRef).toBe(hashStoredBankRef(edited))
  expect(db.rows.get(2)!.bankRef).toBe(hashStoredBankRef(`XFER_OUT_${deposit}`))
  expect(res).toEqual({ changed: 2, conflicts: 0, collisions: 0 })
  // Every runWrites call that touched the leg also carried the deposit.
  for (const [ws] of db.runWrites.mock.calls) {
    const ids = ws.map((w: { where: { id: number } }) => w.where.id)
    if (ids.includes(2)) expect(ids).toContain(1)
  }
})

describe("isUniqueViolation", () => {
  it("matches a Prisma P2002 and an unwrapped adapter-pg UniqueConstraintViolation", () => {
    expect(mod.isUniqueViolation(Object.assign(new Error("x"), { code: "P2002" }))).toBe(true)
    expect(mod.isUniqueViolation(Object.assign(new Error("driver"), { cause: { kind: "UniqueConstraintViolation" } }))).toBe(true)
  })

  it("never matches on message text alone", () => {
    expect(mod.isUniqueViolation(new Error("Unique constraint failed somewhere unrelated"))).toBe(false)
    expect(mod.isUniqueViolation("Unique constraint")).toBe(false)
  })

  it("an unrelated error whose message mentions a unique constraint is rethrown, not skipped as a collision", async () => {
    const db = fakeDb(seed())
    db.runWrites.mockRejectedValue(new Error("Unique constraint on some other index (deadlock detected)"))
    await expect(mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })).rejects.toThrow(
      /deadlock detected/,
    )
  })

  it("an adapter-pg shaped collision is skipped and reported", async () => {
    const ref = `ANZ_${ACCT}_20250623_60.00_PAYMENTFROMJACK_5176894`
    const db = fakeDb([legacy(1, ref)])
    db.runWrites.mockRejectedValue(Object.assign(new Error("driver error"), { cause: { kind: "UniqueConstraintViolation" } }))
    const res = await mod.hashBankRefs({ delegate: db.delegate, people: db.people, runWrites: db.runWrites, apply: true })
    expect(res).toEqual({ changed: 0, conflicts: 0, collisions: 1 })
    expect(db.rows.get(1)!.bankRef).toBe(ref)
  })
})

it("safeErrorText scrubs bankRefs (and the account number in them) from logged errors", () => {
  const e = Object.assign(new Error(`Invalid update: where { bankRef: "XFER_OUT_ANZ_${ACCT}_20250722_1.00_X_1" } and 'OFX_${ACCT}_2'`), {
    code: "P2025",
  })
  const text = mod.safeErrorText(e)
  expect(text).not.toContain(ACCT)
  expect(text).toBe(`P2025: Invalid update: where { bankRef: "<bankRef>" } and '<bankRef>'`)
  expect(mod.safeErrorText("boom")).toBe("Error: boom")
})
