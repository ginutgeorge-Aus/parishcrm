/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/navigation", () => ({ redirect: jest.fn(() => { throw new Error("NEXT_REDIRECT") }) }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    account: { findMany: jest.fn().mockResolvedValue([]) },
    family: { findMany: jest.fn().mockResolvedValue([]) },
    transaction: { findUnique: jest.fn() },
  },
}))
jest.mock("@/lib/actions/transaction", () => ({ createTransaction: jest.fn() }))
jest.mock("@/lib/actions/fund", () => ({ getActiveFunds: jest.fn().mockResolvedValue([]) }))
jest.mock("@/lib/paymentAccounts", () => ({ getPaymentAccounts: jest.fn().mockResolvedValue([]) }))
jest.mock("@/lib/crypto", () => ({ safeDecrypt: jest.fn((v: string) => v) }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn() }))
jest.mock("@/lib/actor", () => ({ actorId: jest.fn(() => 1) }))
jest.mock("@/lib/reversalPair", () => ({ isReversalPairRow: jest.fn() }))
jest.mock("@/components/accounting/TransactionForm", () => ({
  TransactionForm: ({ prefill }: { prefill?: { description: string } }) => <i data-prefill={prefill?.description ?? "none"} />,
}))

import NewTransactionPage from "@/app/(dashboard)/accounting/transactions/new/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAudit } from "@/lib/audit"
import { safeDecrypt } from "@/lib/crypto"
import { isReversalPairRow } from "@/lib/reversalPair"

const source = {
  amount: "10.00", type: "EXPENSE", accountId: 1, paymentAccountId: null, fundId: null, familyId: null, personId: null,
  description: "Rent", reference: "R1", notes: "N1",
}

async function render(from?: string | string[]) {
  return renderToStaticMarkup(await NewTransactionPage({ searchParams: Promise.resolve({ from }) }))
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue(source)
  ;(safeDecrypt as jest.Mock).mockImplementation((v: string) => v)
  ;(isReversalPairRow as jest.Mock).mockResolvedValue(true)
})

it("redirects users without accounting access", async () => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "MEMBER" } })
  await expect(render()).rejects.toThrow("NEXT_REDIRECT")
})

it("renders a blank form without a source", async () => {
  const html = await render()
  expect(prisma.transaction.findUnique).not.toHaveBeenCalled()
  expect(html).toContain('data-prefill="none"')
  expect(html).not.toContain("Pre-filled")
  expect(html).not.toContain("be re-entered")
  expect(logAudit).not.toHaveBeenCalled()
})

it("ignores a non-string or invalid from param", async () => {
  await render(["1", "2"])
  await render("abc")
  expect(prisma.transaction.findUnique).not.toHaveBeenCalled()
})

it("pre-fills from the source, shows the notice and audits the decrypted read", async () => {
  const html = await render("5")
  expect(html).toContain("Pre-filled from the reversed entry")
  expect(html).toContain('data-prefill="Rent"')
  expect(html).not.toContain("could not be read")
  expect(logAudit).toHaveBeenCalledWith(1, "VIEW_TRANSACTION", "Transaction", 5)
})

it("warns when the source text cannot be decrypted", async () => {
  ;(safeDecrypt as jest.Mock).mockReturnValue("[decryption error]")
  const html = await render("5")
  expect(html).toContain("could not be read")
})

it("shows no prefill when the source row is missing", async () => {
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue(null)
  const html = await render("5")
  expect(html).toContain('data-prefill="none"')
  expect(logAudit).not.toHaveBeenCalled()
})

it.each([
  ["a row that was never reversed", {}, false],
  ["the negative reversal row", { amount: "-10.00" }, true],
  ["a petty cash receipt row", { pettyCashReceiptId: 3 }, true],
  ["a petty cash expense row", { pettyCashExpenseId: 3 }, true],
  ["a petty cash transfer row", { pettyCashTransferId: 3 }, true],
  ["an invoice payment row", { invoiceId: 3 }, true],
])("does not pre-fill or audit from %s", async (_label, extra, inPair) => {
  ;(prisma.transaction.findUnique as jest.Mock).mockResolvedValue({ ...source, ...extra })
  ;(isReversalPairRow as jest.Mock).mockResolvedValue(inPair)
  const html = await render("5")
  expect(html).toContain('data-prefill="none"')
  expect(html).not.toContain("Pre-filled")
  expect(html).toContain("be re-entered")
  expect(logAudit).not.toHaveBeenCalled()
})
