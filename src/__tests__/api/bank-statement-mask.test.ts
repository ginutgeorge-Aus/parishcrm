/** @jest-environment node */
jest.mock("@/lib/rateLimit", () => jest.requireActual("@/test-utils/memoryRateLimit"))

// #446: the parse response must never carry the full bank account number, yet
// re-imports must still dedup against stored full-number bankRefs, and confirm
// must restore masked refs only with a genuine sealed token.

jest.mock("@/lib/featureFlags")
// Lets a test simulate the v1 blind-index key being unavailable (hmac throws).
const mockKeyState = { broken: false }
jest.mock("@/lib/cryptoCore", () => {
  const real = jest.requireActual("@/lib/cryptoCore")
  return {
    ...real,
    hmacBankRefAccount: (a: string) => {
      if (mockKeyState.broken) throw new Error("bank-ref-at-rest blind index requires the v1 encryption key")
      return real.hmacBankRefAccount(a)
    },
  }
})
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/accountingLock", () => ({ assertUnlockedTx: jest.fn(async () => null),
  getAccountingLockDate: jest.fn().mockResolvedValue(null),
  isDateLocked: jest.fn(() => false),
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    account: { findMany: jest.fn() },
    family: { findMany: jest.fn() },
    person: { findMany: jest.fn() },
    appSetting: { findUnique: jest.fn() },
    paymentAccount: { findFirst: jest.fn(), findMany: jest.fn() },
    transaction: { findMany: jest.fn(), createMany: jest.fn(), create: jest.fn() },
    // Interactive transaction (the plain-row insert re-checks the lock in one, AUD-3-08): run on the same mock.
    $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(jest.requireMock("@/lib/prisma").prisma)),
  },
}))
jest.mock("@/lib/pdfTextWorker", () => ({
  PDF_EXTRACT_TIMEOUT_MS: 20000,
  PdfExtractTimeoutError: class extends Error {},
  extractPdfTextBudgeted: async (buf: Buffer) => {
    const { extractText } = await import("unpdf")
    const { text } = await extractText(new Uint8Array(buf), { mergePages: false })
    return text.join("\n")
  },
}))
jest.mock("unpdf", () => ({ extractText: jest.fn() }))
// Lets a test make a row's own account differ from the statement-level one.
const mockOfx: { rewrite: ((r: import("@/lib/anzParser").ParseResult) => import("@/lib/anzParser").ParseResult) | null } = { rewrite: null }
jest.mock("@/lib/bankParsers/ofx", () => {
  const real = jest.requireActual("@/lib/bankParsers/ofx")
  return { ...real, parseOfx: (...a: unknown[]) => (mockOfx.rewrite ?? ((r: unknown) => r))(real.parseOfx(...a)) }
})

import { extractText } from "unpdf"
import { POST } from "@/app/api/import/bank-statement/route"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { parseAnzStatement } from "@/lib/anzParser"
import { parseOfx } from "@/lib/bankParsers/ofx"
import { confirmBankImport } from "@/lib/bankImportConfirm"
import { encrypt } from "@/lib/crypto"
import { sealAccountNumber } from "@/lib/bankAccountToken"
import { BANKREF_HASH_ERROR, createBankRefHasher } from "@/lib/bankRefHash"
import { hmacBankRefAccount } from "@/lib/cryptoCore"

const ACCT = "987654321"
/** Hashed at-rest form of a full-number ref (one-off hasher). */
const hashBankRef = (ref: string, acct: string) => createBankRefHasher().ref(ref, acct)
/** `h` + first 16 hex of the keyed account digest. */
const accountHashToken = (acct: string) => `h${hmacBankRefAccount(acct).slice(0, 16)}`
const ANZ_TEXT = `
BUSINESS EXTRA STATEMENT
Account Number 9876-54321
20 JUNE 2025 TO 22 JULY 2025

Date Transaction Details Withdrawals ($) Deposits ($) Balance ($)
2025
20 JUN OPENING BALANCE
51,708.94
23 JUN PAYMENT FROM JACK SAMPLESONS CARTER
JACK
60.00 51,768.94
24 JUN ANZ M-BANKING FUNDS TFER
TRANSFER 123456 TO 012345678901234
6,000.00 45,768.94
TOTALS AT END OF PERIOD
`
const OFX_ACCT = "000111224821"
const OFX = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>AUD
<BANKACCTFROM><ACCTID>${OFX_ACCT}</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><DTPOSTED>20260902<TRNAMT>200.00<FITID>F1<NAME>TRANSFER FROM J CITIZEN</STMTTRN>
<STMTTRN><DTPOSTED>20260903<TRNAMT>-50.00<FITID>F2<NAME>EXAMPLE SHOP</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`

const txFindMany = prisma.transaction.findMany as jest.Mock
const createMany = prisma.transaction.createMany as jest.Mock
let actor = 0

/** Upload a file through the parse route as a fresh actor (sidesteps the per-user rate limit). */
async function parse(body: string, name: string, source: string) {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: String(5000 + ++actor), role: "ADMIN" } })
  const fd = new FormData()
  fd.append("file", new Blob([body], { type: "application/octet-stream" }), name)
  fd.append("source", source)
  const res = await POST(new Request("http://localhost", { method: "POST", body: fd, headers: { "content-length": "1024" } }))
  return { status: res.status, body: await res.json() }
}

/** Turn parse-response rows into confirm rows (category by type, bank account 1, none skipped). */
function toConfirmRows(rows: Array<Record<string, unknown>>) {
  return rows.map((r) => ({ ...r, accountId: r.type === "INCOME" ? 5 : 6, paymentAccountId: 1, skip: false }))
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(extractText as jest.Mock).mockResolvedValue({ text: [ANZ_TEXT] })
  txFindMany.mockResolvedValue([])
  ;(prisma.appSetting.findUnique as jest.Mock).mockResolvedValue(null)
  ;(prisma.paymentAccount.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.paymentAccount.findMany as jest.Mock).mockResolvedValue([{ id: 1, name: "ANZ Church", kind: "BANK", isActive: true }])
  ;(prisma.account.findMany as jest.Mock).mockResolvedValue([
    { id: 5, type: "INCOME", isActive: true },
    { id: 6, type: "EXPENSE", isActive: true },
  ])
  createMany.mockImplementation((args: { data: unknown[] }) => Promise.resolve({ count: args.data.length }))
})

describe("parse response masking", () => {
  it("ANZ: no full account number anywhere in the response", async () => {
    const { status, body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(status).toBe(200)
    expect(body.rows).toHaveLength(2)
    expect(JSON.stringify(body)).not.toContain(ACCT)
    for (const r of body.rows) expect(r.bankRef).toMatch(/^ANZ_\*4321_/)
    expect(typeof body.accountToken).toBe("string")
    expect(body.accountSuffix).toBe("4321")
  })

  it("OFX: no full account number anywhere in the response", async () => {
    const { status, body } = await parse(OFX, "s.ofx", "ofx")
    expect(status).toBe(200)
    expect(body.rows).toHaveLength(2)
    expect(JSON.stringify(body)).not.toContain(OFX_ACCT)
    for (const r of body.rows) expect(r.bankRef).toMatch(/^OFX_\*4821_/)
  })

  it("QIF: no token and refs unchanged (account key is an internal id)", async () => {
    ;(prisma.paymentAccount.findFirst as jest.Mock).mockResolvedValue({ id: 3 })
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "4999", role: "ADMIN" } })
    const fd = new FormData()
    fd.append("file", new Blob(["!Type:Bank\nD05/09/2026\nT-10.00\nPEXAMPLE SHOP\n^\n"]), "s.qif")
    fd.append("source", "qif")
    fd.append("paymentAccountId", "3")
    const res = await POST(new Request("http://localhost", { method: "POST", body: fd, headers: { "content-length": "1024" } }))
    const body = await res.json()
    expect(body.rows[0].bankRef).toMatch(/^QIF_PA3_/)
    expect(body.accountToken).toBeUndefined()
  })
})

describe("re-import of an already-imported statement (old-format full-number refs in DB)", () => {
  it("ANZ: parse flags every row duplicate; confirm with masked rows + token skips them all", async () => {
    const stored = parseAnzStatement(ANZ_TEXT).rows.map((r) => ({ bankRef: r.bankRef, type: r.type, date: new Date(r.date), amount: r.amount }))
    txFindMany.mockResolvedValue(stored)
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(body.duplicateBankRefs).toEqual(body.rows.map((r: { bankRef: string }) => r.bankRef))

    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
    expect(createMany).not.toHaveBeenCalled()
    // Dedup lookups ran on the restored full-number refs.
    const exactLookup = txFindMany.mock.calls.find((c) => c[0]?.where?.bankRef?.in)
    expect(exactLookup[0].where.bankRef.in).toEqual(expect.arrayContaining(stored.map((s) => s.bankRef)))
  })

  it("ANZ cross-format: DB holds ANZTR_ refs, statement re-import is still all duplicates", async () => {
    const stored = parseAnzStatement(ANZ_TEXT).rows.map((r) => ({
      bankRef: `ANZTR_${r.dedupKey}_0`,
      type: r.type,
      date: new Date(r.date),
      amount: r.amount,
    }))
    txFindMany.mockResolvedValue(stored)
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(body.duplicateBankRefs).toHaveLength(2)
    expect(JSON.stringify(body)).not.toContain(ACCT)

    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
  })

  it("OFX: re-import against stored full-number refs is all duplicates", async () => {
    const stored = parseOfx(OFX).rows.map((r) => ({ bankRef: r.bankRef, type: r.type, date: new Date(r.date), amount: r.amount }))
    txFindMany.mockResolvedValue(stored)
    const { body } = await parse(OFX, "s.ofx", "ofx")
    expect(body.duplicateBankRefs).toHaveLength(2)
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
  })

  it("fresh import inserts the hashed form of the restored refs (#459)", async () => {
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 2, skipped: 0, duplicates: 0 })
    const inserted = createMany.mock.calls[0][0].data.map((d: { bankRef: string }) => d.bankRef)
    expect(inserted).toEqual(parseAnzStatement(ANZ_TEXT).rows.map((r) => hashBankRef(r.bankRef, ACCT)))
  })
})

describe("confirm token validation", () => {
  const maskedRow = {
    date: "2025-06-23",
    description: "PAYMENT FROM JACK",
    amount: "60.00",
    type: "INCOME" as const,
    bankRef: "ANZ_*4321_20250623_60.00_PAYMENTFROMJACKSAM_5176894",
    accountId: 5,
    paymentAccountId: 1,
    skip: false,
  }
  const invalid = { ok: false, status: 400, code: "SESSION_EXPIRED", error: "This statement review has expired. Re-upload the statement and try again." }

  it("rejects masked rows with no token", async () => {
    expect(await confirmBankImport({ rows: [maskedRow] })).toEqual(invalid)
    expect(await confirmBankImport([maskedRow])).toEqual(invalid)
  })

  it("rejects a tampered token", async () => {
    const parts = sealAccountNumber(ACCT).split(":")
    const ct = Buffer.from(parts[4], "base64")
    ct[ct.length - 1] ^= 0x01
    parts[4] = ct.toString("base64")
    expect(await confirmBankImport({ rows: [maskedRow], accountToken: parts.join(":") })).toEqual(invalid)
  })

  it("rejects a wrong-purpose ciphertext and a plaintext token", async () => {
    expect(await confirmBankImport({ rows: [maskedRow], accountToken: encrypt(ACCT) })).toEqual(invalid)
    expect(await confirmBankImport({ rows: [maskedRow], accountToken: `bank-acct:v1:${ACCT}` })).toEqual(invalid)
  })

  it("rejects a mask whose last 4 doesn't match the sealed number", async () => {
    const result = await confirmBankImport({ rows: [maskedRow], accountToken: sealAccountNumber("111122223333") })
    expect(result).toEqual(invalid)
    expect(createMany).not.toHaveBeenCalled()
  })

  it("keeps the generic error for schema failures", async () => {
    expect(await confirmBankImport({ rows: "nope" })).toEqual({ ok: false, status: 400, code: "INVALID_REQUEST", error: "Invalid request data" })
  })

  it("treats a QIF ref with a mask-looking segment as an ordinary ref", async () => {
    const result = await confirmBankImport({ rows: [{ ...maskedRow, bankRef: "QIF_*1234_20260905_10.00_SHOP_1" }] })
    expect(result).toEqual({ ok: true, imported: 1, skipped: 0, duplicates: 0 })
  })

  it("passes unmasked rows through without a token", async () => {
    const result = await confirmBankImport({ rows: [{ ...maskedRow, bankRef: "QIF_PA3_20260905_10.00_SHOP_1" }] })
    expect(result).toEqual({ ok: true, imported: 1, skipped: 0, duplicates: 0 })
  })
})

// #449: the account number also hides in the OFX FITID and the memo/details
// text, and a same-last-4 account must not inherit another account's draft.
describe("other client-bound fields (#449)", () => {
  const ofxWithAcctInText = (acct: string) => `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>AUD
<BANKACCTFROM><ACCTID>${acct}</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><DTPOSTED>20260902<TRNAMT>200.00<FITID>${acct}0001<NAME>TRANSFER FROM J CITIZEN<MEMO>TO ACCT ${acct.slice(0, 6)} ${acct.slice(6)}</STMTTRN>
<STMTTRN><DTPOSTED>20260903<TRNAMT>-50.00<FITID>${acct}0002<NAME>DEBIT ${acct} EXAMPLE SHOP</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`

  it("masks the account in FITID suffixes, descriptions and details", async () => {
    const { status, body } = await parse(ofxWithAcctInText(OFX_ACCT), "s.ofx", "ofx")
    expect(status).toBe(200)
    expect(JSON.stringify(body)).not.toContain(OFX_ACCT)
    expect(JSON.stringify(body)).not.toContain(`${OFX_ACCT.slice(0, 6)} ${OFX_ACCT.slice(6)}`)
    expect(body.rows[0].bankRef).toMatch(/_\*48210001$/)
    expect(body.rows[0].details).toBe("TO ACCT *4821")
    expect(body.rows[1].description).toBe("DEBIT *4821 EXAMPLE SHOP")
  })

  it("confirm restores the FITID ref and stores it hashed, account number nowhere (#459)", async () => {
    const { body } = await parse(ofxWithAcctInText(OFX_ACCT), "s.ofx", "ofx")
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 2, skipped: 0, duplicates: 0 })
    const inserted: string[] = createMany.mock.calls[0][0].data.map((d: { bankRef: string }) => d.bankRef)
    expect(inserted).toEqual(parseOfx(ofxWithAcctInText(OFX_ACCT)).rows.map((r) => hashBankRef(r.bankRef, OFX_ACCT)))
    const h = accountHashToken(OFX_ACCT)
    expect(inserted[0]).toMatch(new RegExp(`^OFX_${h}_20260902_200\\.00_d[0-9a-f]{16}_${h}0001$`))
    for (const ref of inserted) expect(ref).not.toContain(OFX_ACCT)
  })

  it("re-import against stored full-number FITID refs is all duplicates", async () => {
    const stored = parseOfx(ofxWithAcctInText(OFX_ACCT)).rows.map((r) => ({ bankRef: r.bankRef, type: r.type, date: new Date(r.date), amount: r.amount }))
    txFindMany.mockResolvedValue(stored)
    const { body } = await parse(ofxWithAcctInText(OFX_ACCT), "s.ofx", "ofx")
    expect(body.duplicateBankRefs).toHaveLength(2)
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
  })

  it("returns a deterministic account fingerprint that differs for a same-last-4 account", async () => {
    const a1 = (await parse(OFX, "s.ofx", "ofx")).body
    const a2 = (await parse(OFX, "s.ofx", "ofx")).body
    const b = (await parse(OFX.replace(OFX_ACCT, "999911224821"), "s.ofx", "ofx")).body
    expect(a1.accountFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(a1.accountFingerprint).toBe(a2.accountFingerprint)
    // Same `*4821` masked refs, different account.
    expect(b.rows[0].bankRef).toBe(a1.rows[0].bankRef)
    expect(b.accountFingerprint).not.toBe(a1.accountFingerprint)
  })
})

// #459: Transaction.bankRef is stored with every account-number occurrence
// replaced by a keyed hash token. Until the backfill has run everywhere, dedup
// must match BOTH the legacy full-number refs and the hashed ones.
describe("at-rest bankRef format: hashed writes, dual-format dedup (#459)", () => {
  it("stored refs carry the hash token, never the account number", async () => {
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    const inserted: string[] = createMany.mock.calls[0][0].data.map((d: { bankRef: string }) => d.bankRef)
    for (const ref of inserted) {
      expect(ref.startsWith(`ANZ_${accountHashToken(ACCT)}_`)).toBe(true)
      expect(ref).not.toContain(ACCT)
    }
  })

  it("hashed DB rows: ANZ re-import is all duplicates at parse and confirm", async () => {
    const stored = parseAnzStatement(ANZ_TEXT).rows.map((r) => ({ bankRef: hashBankRef(r.bankRef, ACCT), type: r.type, date: new Date(r.date), amount: r.amount }))
    txFindMany.mockResolvedValue(stored)
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(body.duplicateBankRefs).toEqual(body.rows.map((r: { bankRef: string }) => r.bankRef))
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
    // Both formats are looked up by exact ref.
    const exactLookup = txFindMany.mock.calls.find((c) => c[0]?.where?.bankRef?.in)
    expect(exactLookup[0].where.bankRef.in).toEqual(
      expect.arrayContaining([...stored.map((s) => s.bankRef), ...parseAnzStatement(ANZ_TEXT).rows.map((r) => r.bankRef)])
    )
  })

  it("rows with a hashed account but plaintext description are still all duplicates", async () => {
    const stored = parseAnzStatement(ANZ_TEXT).rows.map((r) => ({ bankRef: createBankRefHasher().accountRef(r.bankRef, ACCT), type: r.type, date: new Date(r.date), amount: r.amount }))
    txFindMany.mockResolvedValue(stored)
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(body.duplicateBankRefs).toEqual(body.rows.map((r: { bankRef: string }) => r.bankRef))
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
  })

  it("hashed DB rows: cross-format (ANZTR_ hashed) still dedups a statement re-import", async () => {
    txFindMany.mockResolvedValue(
      parseAnzStatement(ANZ_TEXT).rows.map((r) => ({ bankRef: hashBankRef(`ANZTR_${r.dedupKey}_0`, ACCT), type: r.type, date: new Date(r.date), amount: r.amount }))
    )
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(body.duplicateBankRefs).toHaveLength(2)
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
  })

  it("content-key dedup hashes under the row's own account, not the statement's (#514)", async () => {
    const ACCT2 = "555666777"
    const rows = parseOfx(OFX).rows
    mockOfx.rewrite = (r) => ({
      ...r,
      rows: r.rows.map((x) => ({ ...x, dedupKey: x.dedupKey.replace(OFX_ACCT, ACCT2), bankRef: x.bankRef.replace(OFX_ACCT, ACCT2) })),
    })
    try {
      txFindMany.mockResolvedValue(
        rows.map((r) => ({ bankRef: hashBankRef(`ANZTR_${r.dedupKey.replace(OFX_ACCT, ACCT2)}_0`, ACCT2), type: r.type, date: new Date(r.date), amount: r.amount }))
      )
      const { body } = await parse(OFX, "s.ofx", "ofx")
      expect(body.duplicateBankRefs).toHaveLength(2)
    } finally {
      mockOfx.rewrite = null
    }
  })

  it("hashed DB rows with the account in the FITID: OFX re-import is all duplicates", async () => {
    const text = OFX.replace("<FITID>F1", `<FITID>${OFX_ACCT}0001`)
    txFindMany.mockResolvedValue(parseOfx(text).rows.map((r) => ({ bankRef: hashBankRef(r.bankRef, OFX_ACCT), type: r.type, date: new Date(r.date), amount: r.amount })))
    const { body } = await parse(text, "s.ofx", "ofx")
    expect(body.duplicateBankRefs).toHaveLength(2)
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: true, imported: 0, skipped: 0, duplicates: 2 })
  })

  it("an ANZTR_-format legacy DB row with the full number dedups an OFX re-upload of the same lines", async () => {
    const ofxRows = parseOfx(OFX).rows
    txFindMany.mockResolvedValue(ofxRows.map((r) => ({ bankRef: `ANZTR_${r.dedupKey}_0`, type: r.type, date: new Date(r.date), amount: r.amount })))
    const { body } = await parse(OFX, "s.ofx", "ofx")
    expect(body.duplicateBankRefs).toHaveLength(2)
  })

  it("a bare-array (pre-masking client) confirm also writes hashed refs", async () => {
    const rows = parseAnzStatement(ANZ_TEXT).rows
    const result = await confirmBankImport(toConfirmRows(rows as unknown as Array<Record<string, unknown>>))
    expect(result).toEqual({ ok: true, imported: 2, skipped: 0, duplicates: 0 })
    const inserted: string[] = createMany.mock.calls[0][0].data.map((d: { bankRef: string }) => d.bankRef)
    expect(inserted).toEqual(rows.map((r) => hashBankRef(r.bankRef, ACCT)))
  })
})

describe("v1 blind-index key unavailable (#459 review)", () => {
  afterEach(() => {
    mockKeyState.broken = false
  })

  it("parse: returns a typed 500 error (no uncaught throw, no unhashed lookup)", async () => {
    mockKeyState.broken = true
    const { status, body } = await parse("%PDF-1.4", "s.pdf", "anz")
    expect(status).toBe(500)
    expect(body).toEqual({ error: BANKREF_HASH_ERROR })
    expect(txFindMany).not.toHaveBeenCalled()
  })

  it("confirm: returns an error result instead of throwing, and inserts nothing", async () => {
    const { body } = await parse("%PDF-1.4", "s.pdf", "anz")
    mockKeyState.broken = true
    const result = await confirmBankImport({ rows: toConfirmRows(body.rows), accountToken: body.accountToken })
    expect(result).toEqual({ ok: false, status: 500, code: "BANKREF_HASH", error: BANKREF_HASH_ERROR })
    expect(createMany).not.toHaveBeenCalled()
  })
})
