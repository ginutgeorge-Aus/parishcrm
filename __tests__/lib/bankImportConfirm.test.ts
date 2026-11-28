/** @jest-environment node */

// a plain (non-split, non-petty-cash) row with a null accountId was
// excluded from the plain-row createMany batch AND skipped by the linked-write
// loop, so it was silently dropped — imported without error, never persisted.
// confirmBankImport must now reject it as a validation error.

jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => `enc:${v}`) }))
jest.mock("@/lib/xferAccount", () => ({ getXferAccountId: jest.fn(), XFER_OUT_PREFIX: "XFER_OUT_" }))
jest.mock("@/lib/accountingLock", () => ({ assertUnlockedTx: jest.fn(async () => null),
  getAccountingLockDate: jest.fn().mockResolvedValue(null),
  isDateLocked: jest.fn(() => false),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    account: { findMany: jest.fn() },
    family: { findMany: jest.fn() },
    person: { findMany: jest.fn() },
    // findFirst backs getCashAccount() (resolved once when any row is
    // fromPettyCash); findMany backs the paymentAccountId existence/kind
    // check when a row carries one. Default both to "not configured" / "none
    // referenced" so tests that don't care about payment accounts still pass.
    paymentAccount: {
      findFirst: jest.fn().mockResolvedValue(null),
      // upsert backs getCashAccount()'s self-heal when no active CASH row exists
      // (a fromPettyCash import triggers it) — return the canonical Petty Cash.
      upsert: jest.fn().mockResolvedValue({ id: 2, name: "Petty Cash", kind: "CASH", isDefault: false, isActive: true }),
      findMany: jest.fn().mockResolvedValue([{ id: 1, name: "ANZ Church", kind: "BANK", isActive: true }]),
    },
    transaction: { findMany: jest.fn(), findFirst: jest.fn(), createMany: jest.fn(), create: jest.fn() },
    // update links a matched session transfer to its deposit (AUD-3-12).
    pettyCashTransfer: { update: jest.fn() },
    $transaction: jest.fn(),
  },
}))

import { prisma } from "@/lib/prisma"
import { getXferAccountId } from "@/lib/xferAccount"
import { confirmBankImport } from "@/lib/bankImportConfirm"
import { XFER_WINDOW_MS } from "@/lib/xferRefs"
import { assertUnlockedTx } from "@/lib/accountingLock"

const mockAccountFindMany = prisma.account.findMany as jest.Mock
const mockFamilyFindMany = prisma.family.findMany as jest.Mock
const mockPersonFindMany = prisma.person.findMany as jest.Mock
const mockTxFindMany = prisma.transaction.findMany as jest.Mock
const mockCreateMany = prisma.transaction.createMany as jest.Mock
const mockCreate = prisma.transaction.create as jest.Mock
const mockGetXferAccountId = getXferAccountId as jest.Mock

const baseRow = {
  date: "2026-05-10",
  description: "Sunday offering",
  amount: "100.00",
  type: "INCOME" as const,
  bankRef: "REF-1",
  skip: false,
  paymentAccountId: 1,
}

beforeEach(() => {
  jest.clearAllMocks()
  // clearAllMocks wipes call data but NOT mockResolvedValue impls, so a test
  // that overrides these (e.g. the inactive-account case) would leak into the
  // next — re-assert the "active ANZ Church / self-heal cash / none configured"
  // defaults every test.
  ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([
    { id: 1, name: "ANZ Church", kind: "BANK", isActive: true },
  ])
  ;(prisma.paymentAccount.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.paymentAccount.upsert as jest.Mock).mockResolvedValue({
    id: 2,
    name: "Petty Cash",
    kind: "CASH",
    isDefault: false,
    isActive: true,
  })
  mockTxFindMany.mockResolvedValue([])
  ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue(null)
  // Callback form (petty-cash pair) runs against the same mocked client.
  ;(prisma.$transaction as jest.Mock).mockImplementation((arg: unknown) =>
    typeof arg === "function" ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[])
  )
  // createMany returns the true inserted count; default to "all inserted".
  mockCreateMany.mockImplementation((args: { data: unknown[] }) =>
    Promise.resolve({ count: args.data.length })
  )
})

describe("confirmBankImport — payment account isActive", () => {
  it("rejects a row referencing a deactivated bank account", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "ANZ Church", kind: "BANK", isActive: false },
    ])
    const result = await confirmBankImport([{ ...baseRow, accountId: 5, paymentAccountId: 1 }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(result.error).toContain("Invalid payment account")
    expect(mockCreateMany).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — plain row category validation", () => {
  it("rejects a plain row with a null category instead of silently dropping it", async () => {
    const result = await confirmBankImport([{ ...baseRow, accountId: null }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(result.error).toContain("needs a category")
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("imports a plain row that has a valid category", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    const result = await confirmBankImport([{ ...baseRow, accountId: 5 }])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(1)
    expect(mockCreateMany).toHaveBeenCalledTimes(1)
  })
})

describe("confirmBankImport — createMany insert count", () => {
  it("reports the actual inserted count and attributes skipped rows to duplicates", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    // Two distinct rows reach createMany, but a same-instant concurrent import
    // already inserted one bankRef, so skipDuplicates drops it → count = 1.
    mockCreateMany.mockResolvedValueOnce({ count: 1 })
    const result = await confirmBankImport([
      { ...baseRow, bankRef: "REF-1", accountId: 5 },
      { ...baseRow, bankRef: "REF-2", accountId: 5 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(1)
    // Invariant: imported + duplicates === rows to import.
    expect(result.imported + result.duplicates).toBe(2)
  })
})

describe("confirmBankImport — member link backfill", () => {
  it("looks up only non-archived families and people (AUD-3-09)", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockFamilyFindMany.mockResolvedValue([{ id: 42 }])
    mockPersonFindMany.mockResolvedValue([{ id: 7, familyId: 42 }])
    await confirmBankImport([{ ...baseRow, accountId: 5, familyId: 42, personId: 7 }])
    expect(mockFamilyFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [42] }, archivedAt: null } }))
    expect(mockPersonFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [7] }, archivedAt: null } }))
  })

  it("fills familyId from the person's own family when a member is picked without one", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockFamilyFindMany.mockResolvedValue([{ id: 42 }])
    mockPersonFindMany.mockResolvedValue([{ id: 7, familyId: 42 }])
    const result = await confirmBankImport([
      { ...baseRow, accountId: 5, personId: 7 }, // familyId omitted
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    const data = mockCreateMany.mock.calls[0][0].data
    expect(data[0]).toMatchObject({ personId: 7, familyId: 42, isGiving: true })
  })

  it("leaves familyId null and isGiving false for a person who genuinely has no family", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockPersonFindMany.mockResolvedValue([{ id: 8, familyId: null }])
    const result = await confirmBankImport([
      { ...baseRow, accountId: 5, personId: 8 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    const data = mockCreateMany.mock.calls[0][0].data
    expect(data[0]).toMatchObject({ personId: 8, familyId: null, isGiving: false })
  })
})

// statement detail lines (row.details, a superset of the encrypted
// description) were written to Transaction.notes in plaintext, defeating the
// description encryption. notes must now be encrypted the same way.
describe("confirmBankImport — notes encryption", () => {
  it("encrypts row.details into notes for a plain row", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    const result = await confirmBankImport([
      { ...baseRow, accountId: 5, details: "PAYMENT FROM JACK MORGAN REF 123" },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    const data = mockCreateMany.mock.calls[0][0].data
    expect(data[0].notes).toBe("enc:PAYMENT FROM JACK MORGAN REF 123")
  })

  it("stores null notes (not an encrypted empty string) when there is no details line", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    const result = await confirmBankImport([{ ...baseRow, accountId: 5 }])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    const data = mockCreateMany.mock.calls[0][0].data
    expect(data[0].notes).toBeNull()
  })

  it("encrypts the composed notes string (details + split suffix) for a split row", async () => {
    mockAccountFindMany.mockResolvedValue([
      { id: 5, type: "INCOME", isActive: true },
      { id: 6, type: "INCOME", isActive: true },
    ])
    const result = await confirmBankImport([
      {
        ...baseRow,
        accountId: null,
        details: "TRANSFER FROM MARY TAYLOR",
        splits: [
          { accountId: 5, amount: "60.00" },
          { accountId: 6, amount: "40.00" },
        ],
      },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(mockCreate.mock.calls[0][0].data.notes).toBe(
      "enc:TRANSFER FROM MARY TAYLOR (split 1/2)"
    )
    expect(mockCreate.mock.calls[1][0].data.notes).toBe(
      "enc:TRANSFER FROM MARY TAYLOR (split 2/2)"
    )
  })

})

// the same real transaction imported once as a Statement (ANZ_ bankRef) and
// again as a Transaction Report (ANZTR_ bankRef) has two different exact bankRefs,
// so the exact dedup never catches it and the amount double-posts. The content key
// embedded in both bankRefs must dedup the cross-format re-import.
describe("confirmBankImport — cross-format dedup", () => {
  it("skips a report row whose transaction was already imported as a statement row", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    // The DB already holds the statement-format row for this transaction. Both the
    // exact-ref fetch and the date-range content-key fetch return it (same mock).
    mockTxFindMany.mockResolvedValue([
      { bankRef: "ANZ_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_1030000", type: "INCOME" },
    ])
    const result = await confirmBankImport([
      {
        date: "2026-06-08",
        description: "PAYMENT FROM BRUNO TAYLOR WILLIAMSON",
        amount: "300.00",
        type: "INCOME",
        // Report-format bankRef for the SAME transaction — different prefix/suffix.
        bankRef: "ANZTR_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_0",
        accountId: 5,
        skip: false, paymentAccountId: 1,
      },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(0)
    expect(result.duplicates).toBe(1)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("imports a report row when no matching statement row exists", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockTxFindMany.mockResolvedValue([])
    const result = await confirmBankImport([
      {
        date: "2026-06-08",
        description: "PAYMENT FROM BRUNO TAYLOR WILLIAMSON",
        amount: "300.00",
        type: "INCOME",
        bankRef: "ANZTR_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_0",
        accountId: 5,
        skip: false, paymentAccountId: 1,
      },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })
})

describe("confirmBankImport — notes encryption petty cash", () => {
  it("encrypts row.details into notes for the petty-cash-transfer deposit leg", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    const result = await confirmBankImport([
      {
        ...baseRow,
        accountId: null,
        fromPettyCash: true,
        paymentAccountId: 1,
        details: "DEPOSIT PETTY CASH FLOAT",
      },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    // First create() call is the deposit leg (accountId = xferAccountId).
    const depositCall = mockCreate.mock.calls.find((c) => c[0].data.accountId === 99 && c[0].data.type === "INCOME")
    expect(depositCall[0].data.notes).toBe("enc:DEPOSIT PETTY CASH FLOAT")
  })
})

describe("confirmBankImport — petty-cash deposit with a matched member (AUD-3-02)", () => {
  it("writes the deposit with isGiving false and no family/person; the XFER_OUT leg carries none either", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    mockFamilyFindMany.mockResolvedValue([{ id: 7 }])
    mockPersonFindMany.mockResolvedValue([{ id: 8, familyId: 7 }])
    const result = await confirmBankImport([
      { ...baseRow, accountId: null, fromPettyCash: true, paymentAccountId: 1, familyId: 7, personId: 8 },
    ])
    expect(result.ok).toBe(true)
    expect(mockCreate).toHaveBeenCalledTimes(2)
    for (const [{ data }] of mockCreate.mock.calls) {
      expect(data).toMatchObject({ accountId: 99, isGiving: false })
      expect(data.familyId ?? null).toBeNull()
      expect(data.personId ?? null).toBeNull()
    }
  })
})

describe("confirmBankImport — legacy petty-cash pair detection (#459)", () => {
  it("treats an existing legacy full-number XFER_OUT_ leg as already paired: deposit imports, no second cash-out leg", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    const depositRef = "ANZ_987654321_20260608_300.00_CASHDEPOSIT_1030000"
    // Only the legacy (pre-hash) leg exists; the hashed XFER_OUT_ form is absent.
    mockTxFindMany.mockResolvedValue([{ bankRef: `XFER_OUT_${depositRef}`, type: "EXPENSE" }])
    const result = await confirmBankImport([
      {
        ...baseRow,
        description: "CASH DEPOSIT",
        amount: "300.00",
        date: "2026-06-08",
        bankRef: depositRef,
        accountId: null,
        fromPettyCash: true,
        paymentAccountId: 1,
      },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(1)
    // Deposit leg only — the legacy leg suppressed a duplicate XFER_OUT_ row.
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][0].data.type).toBe("INCOME")
  })
})

describe("confirmBankImport — session-transfer mirror lookup", () => {
  it("keeps null-bankRef mirrors while excluding adopted XFER_OUT legs", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    await confirmBankImport([
      { ...baseRow, accountId: null, fromPettyCash: true, paymentAccountId: 1 },
    ])
    const call = mockTxFindMany.mock.calls.find((c) => c[0]?.where?.pettyCashTransferId)
    expect(call?.[0].where.OR).toEqual([{ bankRef: null }, { NOT: { bankRef: { startsWith: "XFER_OUT_" } } }])
    expect(call?.[0].where.NOT).toBeUndefined()
  })
})

describe("confirmBankImport — transfer match persists across imports (AUD-3-12)", () => {
  const pcRow = { ...baseRow, accountId: null, fromPettyCash: true, paymentAccountId: 1 }
  const mockLinkUpdate = prisma.pettyCashTransfer.update as jest.Mock
  /** Session-transfer CASH mirror row as the mirror read selects it. */
  const mirror = (id: number, transferId: number, linked: string | null) => ({
    id,
    amount: "100.00",
    date: new Date("2026-05-10"),
    pettyCashTransferId: transferId,
    pettyCashTransfer: { linkedDepositBankRef: linked },
  })
  // What the DB returns for the mirror read, per call; the SQL filter itself is
  // asserted via the exact `where` below, not re-implemented here.
  let mirrorRows: ReturnType<typeof mirror>[]

  /** The exact mirror-read `where` for a deposit dated `date` whose bankRef forms are `refs`. */
  const expectedMirrorWhere = (date: string, refs: string[]) => {
    const t = new Date(date).getTime()
    return {
      pettyCashTransferId: { not: null },
      pettyCashTransfer: { is: { OR: [{ linkedDepositBankRef: null }, { linkedDepositBankRef: { in: refs } }] } },
      OR: [{ bankRef: null }, { NOT: { bankRef: { startsWith: "XFER_OUT_" } } }],
      paymentAccountId: 2,
      date: { gte: new Date(t - XFER_WINDOW_MS), lte: new Date(t + XFER_WINDOW_MS) },
    }
  }
  /** `where` of every mirror read (the findMany calls filtered on pettyCashTransferId). */
  const mirrorWheres = () =>
    mockTxFindMany.mock.calls.filter((c) => c[0]?.where?.pettyCashTransferId).map((c) => c[0].where)

  /** Stored (hashed) bankRef of `bankRef` as the deposit insert writes it. */
  const storedRef = async (bankRef: string) => {
    mirrorRows = []
    await confirmBankImport([{ ...pcRow, bankRef }])
    const ref = mockCreate.mock.calls[0][0].data.bankRef as string
    jest.clearAllMocks()
    return ref
  }

  beforeEach(() => {
    mirrorRows = []
    mockGetXferAccountId.mockResolvedValue(99)
    mockTxFindMany.mockImplementation(async (args: { where?: { pettyCashTransferId?: unknown } }) =>
      args?.where?.pettyCashTransferId ? mirrorRows : []
    )
    mockLinkUpdate.mockResolvedValue({})
  })

  it("reads only unlinked or own-linked mirrors and links the match inside the pair transaction", async () => {
    mirrorRows = [mirror(50, 42, null)]
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: true, imported: 1 }))
    const depositRef = mockCreate.mock.calls[0][0].data.bankRef
    expect(mirrorWheres()).toEqual([expectedMirrorWhere(pcRow.date, [depositRef])])
    expect(mockLinkUpdate).toHaveBeenCalledWith({ where: { id: 42 }, data: { linkedDepositBankRef: depositRef } })
    // Deposit only — the transfer already booked the cash-out.
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  it("a later import's different same-amount deposit cannot re-match a linked transfer", async () => {
    const ref2 = await storedRef("REF-2")
    // Transfer 42 is linked to REF-1's deposit; the second import's read asks only
    // for unlinked or REF-2-linked transfers, so the DB returns nothing.
    const row2 = { ...pcRow, bankRef: "REF-2", date: "2026-05-13" }
    const result = await confirmBankImport([row2])
    expect(result).toEqual(expect.objectContaining({ ok: true, imported: 1 }))
    expect(mirrorWheres()).toEqual([expectedMirrorWhere(row2.date, [ref2])])
    // Deposit AND its own XFER_OUT cash-out: the linked transfer is not reused.
    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(mockCreate.mock.calls[1][0].data).toEqual(
      expect.objectContaining({ type: "EXPENSE", bankRef: expect.stringMatching(/^XFER_OUT_/) })
    )
    expect(mockLinkUpdate).not.toHaveBeenCalled()
  })

  it("prefers the transfer already linked to this deposit over another unlinked candidate", async () => {
    const ref1 = await storedRef("REF-1")
    // Re-import after the deposit was deleted: an unlinked same-amount transfer (43)
    // comes back first, but 42 is already linked to this deposit's bankRef.
    mirrorRows = [mirror(51, 43, null), mirror(50, 42, ref1)]
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: true, imported: 1, duplicates: 0 }))
    expect(mockLinkUpdate).toHaveBeenCalledTimes(1)
    expect(mockLinkUpdate).toHaveBeenCalledWith({ where: { id: 42 }, data: { linkedDepositBankRef: ref1 } })
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][0].data.type).toBe("INCOME")
  })

  it("reports a unique clash on the transfer link as a DB fault, not a duplicate", async () => {
    mirrorRows = [mirror(50, 42, null)]
    mockLinkUpdate.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed on the fields: (`linkedDepositBankRef`)"), { code: "P2002" })
    )
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    const result = await confirmBankImport([pcRow])
    spy.mockRestore()
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 500, code: "DB_ERROR" }))
  })

  it("retries a P2034 and then books its own leg when the retry reads the transfer as linked", async () => {
    let attempt = 0
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown) => {
      attempt++
      // First attempt: SSI aborts us because a concurrent import linked transfer 42.
      if (attempt === 1) throw Object.assign(new Error("conflict"), { code: "P2034" })
      // Retry: 42 is now linked to the other deposit, so the read excludes it.
      mirrorRows = []
      return fn(prisma)
    })
    mirrorRows = [mirror(50, 42, null)]
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: true, imported: 1 }))
    expect(attempt).toBe(2)
    expect(mockLinkUpdate).not.toHaveBeenCalled()
    expect(mockCreate).toHaveBeenCalledTimes(2)
    expect(mockCreate.mock.calls[1][0].data).toEqual(
      expect.objectContaining({ type: "EXPENSE", bankRef: expect.stringMatching(/^XFER_OUT_/) })
    )
  })
})

describe("confirmBankImport — concurrent manual transfer (#493)", () => {
  const pcRow = { ...baseRow, accountId: null, fromPettyCash: true, paymentAccountId: 1 }
  const mirror = { id: 50, amount: "100.00", date: new Date("2026-05-10"), pettyCashTransferId: 42 }

  it("reads session-transfer mirrors inside the Serializable pair transaction", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    const order: string[] = []
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown, opts: unknown) => {
      order.push(`tx:${JSON.stringify(opts)}`)
      return fn(prisma)
    })
    mockTxFindMany.mockImplementation(async (args: { where?: { pettyCashTransferId?: unknown } }) => {
      if (args?.where?.pettyCashTransferId) order.push("mirrors")
      return []
    })
    const result = await confirmBankImport([pcRow])
    expect(result.ok).toBe(true)
    // The mirror read happens after the transaction opens, not from an earlier snapshot.
    expect(order).toEqual(['tx:{"isolationLevel":"Serializable"}', "mirrors"])
    expect(mockCreate).toHaveBeenCalledTimes(2)
  })

  it("retries on a serialization conflict and then skips the cash-out the racing transfer booked", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    let attempt = 0
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown) => {
      attempt++
      // First attempt: SSI aborts us because a manual transfer committed meanwhile.
      if (attempt === 1) throw Object.assign(new Error("conflict"), { code: "P2034" })
      return fn(prisma)
    })
    // The retry's fresh read sees the committed transfer's mirror.
    mockTxFindMany.mockImplementation(async (args: { where?: { pettyCashTransferId?: unknown } }) =>
      args?.where?.pettyCashTransferId ? [mirror] : []
    )
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: true, imported: 1 }))
    expect(attempt).toBe(2)
    // Deposit only — no second cash-out on top of the transfer's.
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][0].data.type).toBe("INCOME")
  })

  it("re-checks the XFER_OUT leg inside the transaction so a retry can't add a second leg", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    // Pre-read saw no leg; by the time the pair tx runs, one has committed.
    ;(prisma.transaction.findFirst as jest.Mock).mockResolvedValue({ id: 77 })
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: true, imported: 1 }))
    expect((prisma.transaction.findFirst as jest.Mock).mock.calls[0][0].where.bankRef.in[0]).toMatch(/^XFER_OUT_/)
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][0].data.type).toBe("INCOME")
  })

  it("gives up after repeated conflicts with the partial-write error, not a throw", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    ;(prisma.$transaction as jest.Mock).mockRejectedValue(Object.assign(new Error("conflict"), { code: "P2034" }))
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 500 }))
    expect(prisma.$transaction).toHaveBeenCalledTimes(3)
  })

  it("a lock set after the pre-check rejects the pair with PERIOD_LOCKED and is not retried (AUD-3-08)", async () => {
    mockGetXferAccountId.mockResolvedValue(99)
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma))
    const LOCKED = "One or more transactions fall in a locked accounting period (on or before 2026-12-31). Adjust the lock date or exclude those rows."
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce(LOCKED)
    const result = await confirmBankImport([pcRow])
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 400, code: "PERIOD_LOCKED", error: LOCKED, imported: 0 }))
    // ImportPeriodLockedError is not a P2034: the retry loop rethrows it on the first attempt.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — partial write on mid-batch DB fault", () => {
  it("returns the committed count + actionable error when a later row throws a non-unique DB error", async () => {
    // One plain row commits via createMany (imported=1); a split row then hits a
    // transient DB fault in its $transaction — the plain row is NOT rolled back.
    mockAccountFindMany.mockResolvedValue([
      { id: 5, type: "INCOME", isActive: true },
      { id: 6, type: "INCOME", isActive: true },
    ])
    // The plain-row batch's transaction commits; the split row's then fails.
    ;(prisma.$transaction as jest.Mock)
      .mockImplementationOnce((fn: (tx: unknown) => unknown) => fn(prisma))
      .mockRejectedValueOnce(new Error("connection reset by peer"))

    const result = await confirmBankImport([
      { ...baseRow, bankRef: "REF-plain", accountId: 5 },
      {
        ...baseRow,
        bankRef: "REF-split",
        accountId: null,
        splits: [{ accountId: 6, amount: "100.00" }],
      },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(500)
    expect(result.imported).toBe(1) // the plain row really committed
    expect(result.error).toContain("already saved")
  })
})

// AUD-3-08: the period lock is re-checked inside each write transaction, so a lock
// date set after the pre-check still keeps the rows out of the locked period.
describe("confirmBankImport — lock re-checked inside the write transaction", () => {
  const LOCKED = "One or more transactions fall in a locked accounting period (on or before 2026-12-31). Adjust the lock date or exclude those rows."

  it("rejects the plain-row batch with PERIOD_LOCKED and inserts nothing", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce(LOCKED)
    const result = await confirmBankImport([{ ...baseRow, bankRef: "REF-plain", accountId: 5 }])
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 400, code: "PERIOD_LOCKED", error: LOCKED, imported: 0 }))
    expect(assertUnlockedTx).toHaveBeenCalledWith(prisma, new Date(baseRow.date), expect.any(Function))
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("reports rows already saved when a later write hits the new lock", async () => {
    mockAccountFindMany.mockResolvedValue([
      { id: 5, type: "INCOME", isActive: true },
      { id: 6, type: "INCOME", isActive: true },
    ])
    // Plain batch passes; the split row's transaction sees the new lock.
    ;(assertUnlockedTx as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(LOCKED)
    const result = await confirmBankImport([
      { ...baseRow, bankRef: "REF-plain", accountId: 5 },
      { ...baseRow, bankRef: "REF-split", accountId: null, splits: [{ accountId: 6, amount: "100.00" }] },
    ])
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 400, code: "PERIOD_LOCKED", imported: 1 }))
    if (result.ok) throw new Error("expected failure")
    expect(result.error).toContain("1 transaction was saved before the lock date changed")
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — impossible calendar date", () => {
  it("rejects a shape-valid but non-existent date before any lock check or insert", async () => {
    // 2026-02-31 passes the YYYY-MM-DD regex but new Date() normalises it into
    // March — it must be rejected, not silently reposted under another period.
    const result = await confirmBankImport([{ ...baseRow, date: "2026-02-31", accountId: 5 }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — petty-cash type invariant", () => {
  it("rejects a fromPettyCash row typed EXPENSE (deposit legs must be INCOME)", async () => {
    // A crafted EXPENSE + fromPettyCash row would book an ANZ expense plus a
    // petty-cash expense instead of the intended ANZ income + cash-out pair.
    const result = await confirmBankImport([
      { ...baseRow, type: "EXPENSE", fromPettyCash: true, paymentAccountId: 1, accountId: null },
    ])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — direction-aware cross-format dedup", () => {
  it("does not skip an INCOME row against an opposite-direction EXPENSE with the same content key", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    // DB holds an EXPENSE transaction whose lossy content key (acct/date/amount/
    // desc-prefix) collides with this INCOME import — different direction, not a dup.
    mockTxFindMany.mockResolvedValue([
      { bankRef: "ANZ_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_1030000", type: "EXPENSE" },
    ])
    const result = await confirmBankImport([
      {
        date: "2026-06-08",
        description: "PAYMENT FROM BRUNO TAYLOR WILLIAMSON",
        amount: "300.00",
        type: "INCOME",
        bankRef: "ANZTR_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_0",
        accountId: 5,
        skip: false, paymentAccountId: 1,
      },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
  })
})

// AUD-3-14: two genuine identical payments on one day share a content key, so the
// second is auto-skipped as a duplicate; "import anyway" must be able to force it.
describe("confirmBankImport — import anyway (AUD-3-14)", () => {
  const dupRow = {
    date: "2026-06-08",
    description: "PAYMENT FROM BRUNO TAYLOR WILLIAMSON",
    amount: "300.00",
    type: "INCOME" as const,
    bankRef: "ANZ_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_1060000",
    accountId: 5,
    skip: false,
    paymentAccountId: 1,
  }
  const existing = [{ bankRef: "ANZ_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_1030000", type: "INCOME" }]

  it("skips the row as a duplicate without the flag", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockTxFindMany.mockResolvedValue(existing)
    const result = await confirmBankImport([dupRow])
    if (!result.ok) throw new Error(result.error)
    expect(result.duplicates).toBe(1)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("imports the row with a suffixed bankRef when importAnyway is set", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockTxFindMany.mockResolvedValue(existing)
    const result = await confirmBankImport([{ ...dupRow, importAnyway: true }])
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(1)
    expect(result.duplicates).toBe(0)
    const data = mockCreateMany.mock.calls[0][0].data as { bankRef: string }[]
    expect(data[0].bankRef).toMatch(/#dup$/)
    expect(data[0].bankRef).not.toBe(dupRow.bankRef)
  })

  it("imports two importAnyway rows with identical content but distinct refs, and drops a same-ref repeat as a duplicate", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockTxFindMany.mockResolvedValue(existing)
    const second = { ...dupRow, bankRef: "ANZ_987654321_20260608_300.00_PAYMENTFROMBRUNOTAYL_1090000" }
    const result = await confirmBankImport([
      { ...dupRow, importAnyway: true },
      { ...second, importAnyway: true },
      { ...second, importAnyway: true },
    ])
    if (!result.ok) throw new Error(result.error)
    expect(result.imported).toBe(2)
    expect(result.duplicates).toBe(1)
  })

  it("still dedupes a forced row against a legacy full-number stored ref", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockTxFindMany.mockResolvedValue([...existing, { bankRef: `${dupRow.bankRef}#dup`, type: "INCOME" }])
    const result = await confirmBankImport([{ ...dupRow, importAnyway: true }])
    if (!result.ok) throw new Error(result.error)
    expect(result.duplicates).toBe(1)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("ignores importAnyway on a skipped row", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    const result = await confirmBankImport([{ ...dupRow, skip: true, importAnyway: true }])
    if (!result.ok) throw new Error(result.error)
    expect(result.skipped).toBe(1)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("treats a repeat of the same forced row as already imported", async () => {
    mockAccountFindMany.mockResolvedValue([{ id: 5, type: "INCOME", isActive: true }])
    mockTxFindMany.mockResolvedValue(existing)
    await confirmBankImport([{ ...dupRow, importAnyway: true }])
    const stored = (mockCreateMany.mock.calls[0][0].data as { bankRef: string }[])[0].bankRef
    mockCreateMany.mockClear()
    mockTxFindMany.mockResolvedValue([...existing, { bankRef: stored, type: "INCOME" }])
    const result = await confirmBankImport([{ ...dupRow, importAnyway: true }])
    if (!result.ok) throw new Error(result.error)
    expect(result.duplicates).toBe(1)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — amount bounds and payment account required", () => {
  it("rejects a zero amount", async () => {
    const result = await confirmBankImport([{ ...baseRow, accountId: 5, amount: "0.00" }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("accepts a skipped row with a zero amount and imports the others", async () => {
    const result = await confirmBankImport([
      { ...baseRow, bankRef: "SKIPPED", accountId: 5, amount: "0.00", skip: true },
      { ...baseRow, bankRef: "KEPT", accountId: 5 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.skipped).toBe(1)
    expect(result.imported).toBe(1)
    const data = mockCreateMany.mock.calls[0][0].data
    expect(data).toHaveLength(1)
    expect(data[0].bankRef).toBe("KEPT")
  })

  it("accepts a skipped row whose split has a zero allocation", async () => {
    const result = await confirmBankImport([
      { ...baseRow, bankRef: "SKIPPED", accountId: 5, amount: "0.00", skip: true, splits: [{ accountId: 5, amount: "0.00" }] },
      { ...baseRow, bankRef: "KEPT", accountId: 5 },
    ])
    expect(result.ok).toBe(true)
  })

  it("rejects an amount above 99,999,999.99 before any write", async () => {
    const result = await confirmBankImport([{ ...baseRow, accountId: 5, amount: "100000000.00" }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(mockCreateMany).not.toHaveBeenCalled()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an oversize split amount", async () => {
    const result = await confirmBankImport([
      { ...baseRow, accountId: null, splits: [{ accountId: 5, amount: "100000000.00" }] },
    ])
    expect(result.ok).toBe(false)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })

  it("rejects a row without paymentAccountId", async () => {
    const { paymentAccountId: _omit, ...noAccount } = baseRow
    const result = await confirmBankImport([{ ...noAccount, accountId: 5 }])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.status).toBe(400)
    expect(mockCreateMany).not.toHaveBeenCalled()
  })
})

describe("confirmBankImport — failure codes and rowIndex", () => {
  it("returns a code and rowIndex for a missing category, alongside the human error", async () => {
    const result = await confirmBankImport([
      { ...baseRow, bankRef: "A", accountId: 5 },
      { ...baseRow, bankRef: "B", accountId: null },
    ])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("CATEGORY_MISSING")
    expect(result.rowIndex).toBe(1)
    expect(result.error).toContain("Sunday offering")
  })

  it("returns SPLIT_SUM when splits do not total the row amount", async () => {
    const result = await confirmBankImport([
      { ...baseRow, accountId: null, splits: [{ accountId: 5, amount: "40.00" }, { accountId: 5, amount: "40.00" }] },
    ])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("SPLIT_SUM")
    expect(result.rowIndex).toBe(0)
  })
})
