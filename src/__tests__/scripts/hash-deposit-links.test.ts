/** @jest-environment node */
// PettyCashTransfer.linkedDepositBankRef holds a copy of the deposit's bankRef:
// the backfill rewrites it with the deposit (same transaction), then orphans.

export {} // module scope
const ACCT = "987654321"
const DEPOSIT = `ANZ_${ACCT}_20250722_1200.00_CASHDEPOSIT_123456`

let mod: typeof import("../../../scripts/hash-bankref-account")
let atRest: (ref: string) => string
let encrypt: (s: string) => string

beforeEach(async () => {
  jest.resetModules()
  process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db" // never connected
  process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString("base64")
  process.env.ENCRYPTION_KEY_ID = "v1"
  mod = await import("../../../scripts/hash-bankref-account")
  const { createBankRefHasher } = await import("@/lib/bankRefHash")
  atRest = (ref) => createBankRefHasher().stored(ref)
  ;({ encrypt } = await import("@/lib/cryptoCore"))
  jest.spyOn(console, "log").mockImplementation(() => {})
  jest.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  jest.restoreAllMocks()
  for (const k of ["DATABASE_URL", "ENCRYPTION_KEY_V1", "ENCRYPTION_KEY_ID"]) delete process.env[k]
})

type Link = { id: number; linkedDepositBankRef: string }

function fake(links: Link[], depositRefs: string[] = []) {
  const transfers = {
    findMany: jest.fn(async (a: { where: { id: { gt: number } } }) => links.filter((l) => l.id > a.where.id.gt).map((l) => ({ ...l }))),
    updateMany: jest.fn(async (a: { where: Link; data: { linkedDepositBankRef: string } }) => {
      const row = links.find((l) => l.id === a.where.id && l.linkedDepositBankRef === a.where.linkedDepositBankRef)
      if (!row) return { count: 0 }
      row.linkedDepositBankRef = a.data.linkedDepositBankRef
      return { count: 1 }
    }),
  }
  const delegate = {
    findMany: jest.fn(async (a: { where: { bankRef?: { in: string[] } } }) =>
      a.where.bankRef
        ? depositRefs.filter((r) => a.where.bankRef!.in.includes(r)).map((bankRef) => ({ bankRef }))
        : [{ id: 900, description: encrypt("Opening balance") }],
    ),
  }
  const people = { findMany: jest.fn(async () => []) }
  return { links, transfers, delegate, people }
}

it("applyWrites moves the transfer link with its deposit, guarded on the old value", async () => {
  const tx = {
    transaction: { updateMany: jest.fn(async () => ({ count: 1 })) },
    pettyCashTransfer: { updateMany: jest.fn(async () => ({ count: 1 })) },
  }
  const stamp = new Date("2025-01-02T03:04:05.000Z")
  await mod.applyWrites(tx, [{ where: { id: 1, bankRef: DEPOSIT }, data: { bankRef: atRest(DEPOSIT), updatedAt: stamp } }])
  expect(tx.pettyCashTransfer.updateMany).toHaveBeenCalledWith({
    where: { linkedDepositBankRef: DEPOSIT },
    data: { linkedDepositBankRef: atRest(DEPOSIT) },
  })
})

it("applyWrites does not touch links when the guarded row changed", async () => {
  const tx = {
    transaction: { updateMany: jest.fn(async () => ({ count: 0 })) },
    pettyCashTransfer: { updateMany: jest.fn() },
  }
  await expect(
    mod.applyWrites(tx, [{ where: { id: 1, bankRef: DEPOSIT }, data: { bankRef: "x", updatedAt: new Date() } }]),
  ).rejects.toBeInstanceOf(mod.StaleWriteError)
  expect(tx.pettyCashTransfer.updateMany).not.toHaveBeenCalled()
})

it("dry run (default) counts orphan links without writing", async () => {
  const db = fake([{ id: 1, linkedDepositBankRef: DEPOSIT }])
  await expect(mod.hashDepositLinks({ ...db, apply: false })).resolves.toEqual({ changed: 1, skipped: 0 })
  expect(db.transfers.updateMany).not.toHaveBeenCalled()
})

it("apply rewrites orphan links once; a second run changes nothing", async () => {
  const db = fake([{ id: 1, linkedDepositBankRef: DEPOSIT }])
  await expect(mod.hashDepositLinks({ ...db, apply: true })).resolves.toEqual({ changed: 1, skipped: 0 })
  expect(db.links[0].linkedDepositBankRef).toBe(atRest(DEPOSIT))
  await expect(mod.hashDepositLinks({ ...db, apply: true })).resolves.toEqual({ changed: 0, skipped: 0 })
})

it("leaves a link alone while its deposit row still holds the old ref (pair stays matched)", async () => {
  const db = fake([{ id: 1, linkedDepositBankRef: DEPOSIT }], [DEPOSIT])
  await expect(mod.hashDepositLinks({ ...db, apply: true })).resolves.toEqual({ changed: 0, skipped: 1 })
  expect(db.links[0].linkedDepositBankRef).toBe(DEPOSIT)
})
