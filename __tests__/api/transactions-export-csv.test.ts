/** @jest-environment node */

jest.mock("@/lib/featureFlags")
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: { transaction: { findMany: jest.fn() } },
}))
jest.mock("@/lib/crypto", () => ({
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn() }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/transactionExport", () => ({
  generateTransactionCsv: jest.fn(() => "csv"),
  transactionCsvHeader: jest.fn(() => "header"),
  transactionCsvLine: jest.fn(() => "line"),
}))

import { generateTransactionCsv } from "@/lib/transactionExport"
import { GET } from "@/app/api/accounting/transactions/export-csv/route"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { NextRequest } from "next/server"
import { logAudit } from "@/lib/audit"
import { rateLimit } from "@/lib/rateLimit"

const mockAuth = auth as jest.Mock
const mockFindMany = prisma.transaction.findMany as jest.Mock
// The unsearched export first probes one row past the cap (a `select` query); answer it as "no
// more rows" and serve the fixture rows to the page queries.
mockFindMany.mockResolvedValue = ((rows: unknown[]) =>
  mockFindMany.mockImplementation(async (args?: { select?: unknown }) => (args?.select ? [] : rows))) as never

beforeEach(() => jest.clearAllMocks())

// The unsearched export streams in small pages and probes one row past the 10,000 cap.
it("pages the export (bounded take) and probes one row past the 10,000 cap", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockFindMany.mockResolvedValue([])
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  await res.text()
  expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10000, take: 1 }))
  expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1000 }))
  expect(mockFindMany).not.toHaveBeenCalledWith(expect.objectContaining({ take: 10001 }))
})

it("streams page by page: second page uses the last id as cursor, stops at the cap", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  let n = 0
  const mk = () => ({ id: ++n, date: new Date("2026-03-15"), description: "enc:x", amount: 1, type: "INCOME", account: { code: "4", name: "T" }, family: null, person: null, notes: null, reference: null, reconciled: false, paymentAccountRel: null })
  mockFindMany.mockImplementation(async (args: { select?: unknown; take: number }) =>
    args.select ? [mk()] : Array.from({ length: args.take }, mk))
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  const text = await res.text()
  const pageCalls = mockFindMany.mock.calls.filter((c) => !c[0].select)
  expect(pageCalls).toHaveLength(10)
  expect(pageCalls[1][0].cursor).toBeUndefined()
  expect(pageCalls[1][0].where.AND[1].OR).toEqual([
    { date: { lt: new Date("2026-03-15") } },
    { date: new Date("2026-03-15"), id: { lt: 1001 } }, // ids 2..1001: id 1 went to the probe
  ])
  expect(text.split("\n").filter((l) => l === "line")).toHaveLength(10000)
  expect(res.headers.get("x-export-truncated")).toBe("true")
  expect(text).toContain("Export truncated at 10000 rows")
})

it("search scans past the first page and keeps only matches (AUD-3-11)", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const mk = (id: number, d: string) => ({ id, description: `enc:${d}`, notes: null, reference: null, paymentAccountRel: null })
  const page1 = Array.from({ length: 2000 }, (_, i) => mk(i + 1, "other"))
  mockFindMany
    .mockResolvedValueOnce(page1)
    .mockResolvedValueOnce([mk(2001, "Offering"), mk(2002, "misc")])
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?q=offering"))
  expect(mockFindMany).toHaveBeenCalledTimes(2)
  expect(mockFindMany.mock.calls[1][0]).toMatchObject({ cursor: { id: 2000 }, skip: 1 })
  expect(res.headers.get("x-export-truncated")).toBeNull()
  expect(generateTransactionCsv).toHaveBeenCalledWith([expect.objectContaining({ id: 2001 })])
})

it("search stops scanning at the scan cap and flags truncation", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const page = Array.from({ length: 2000 }, (_, i) => ({ id: i + 1, description: "enc:other", notes: null, reference: null, paymentAccountRel: null }))
  mockFindMany.mockResolvedValue(page)
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?q=zzz"))
  expect(mockFindMany).toHaveBeenCalledTimes(25)
  expect(res.headers.get("x-export-truncated")).toBe("true")
})

it("keeps an open range when from is already past the FY end", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"] }).setSystemTime(new Date("2026-03-15T12:00:00"))
  try {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([])
    await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?from=2027-08-01"))
    expect(mockFindMany.mock.calls[0][0].where.date.lt).toBeUndefined()
  } finally {
    jest.useRealTimers()
  }
})

it("bounds an open-ended range to the end of the financial year (AUD-3-11)", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"] }).setSystemTime(new Date("2026-03-15T12:00:00"))
  try {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([])
    await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
    expect(mockFindMany.mock.calls[0][0].where.date.lt).toEqual(new Date("2026-07-01"))
  } finally {
    jest.useRealTimers()
  }
})

it("flags a truncated export with a header and a notice line (AUD-3-11)", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const row = { description: "enc:x", notes: null, reference: null, paymentAccountRel: null }
  mockFindMany.mockImplementation(async (args: { select?: unknown; take: number }) =>
    args.select ? [{ id: 1 }] : Array.from({ length: args.take }, () => row))
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  expect(res.headers.get("x-export-truncated")).toBe("true")
  expect(await res.text()).toContain("Export truncated at 10000 rows")
})

it("audits a partial export when a later page fails", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const row = { id: 5, date: new Date("2026-03-15"), description: "enc:x", notes: null, reference: null, paymentAccountRel: null }
  let pages = 0
  mockFindMany.mockImplementation(async (args: { select?: unknown; take: number }) => {
    if (args.select) return []
    if (++pages === 2) throw new Error("db down")
    return Array.from({ length: args.take }, () => row)
  })
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  await expect(res.text()).rejects.toThrow("db down")
  expect(logAudit).toHaveBeenCalledWith(1, "EXPORT_TRANSACTION_CSV", "Transaction", undefined, { rowCount: 1000, truncated: false, error: true }, undefined)
})

it("audits an aborted export when the client cancels mid-download", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const row = { id: 5, date: new Date("2026-03-15"), description: "enc:x", notes: null, reference: null, paymentAccountRel: null }
  mockFindMany.mockImplementation(async (args: { select?: unknown; take: number }) =>
    args.select ? [] : Array.from({ length: args.take }, () => row))
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  const reader = res.body!.getReader()
  await reader.read() // BOM
  await reader.read() // header
  await reader.read() // first page
  await reader.cancel()
  expect(logAudit).toHaveBeenCalledWith(1, "EXPORT_TRANSACTION_CSV", "Transaction", undefined, expect.objectContaining({ truncated: false, aborted: true, rowCount: expect.any(Number) }), undefined)
})

it("does not audit twice when the final audit write itself fails", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockFindMany.mockResolvedValue([])
  ;(logAudit as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  await expect(res.text()).rejects.toThrow("audit down")
  expect(logAudit).toHaveBeenCalledTimes(1)
})

it("429s when the per-user export rate limit is exceeded", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  ;(rateLimit as jest.Mock).mockReturnValueOnce(false)
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  expect(res.status).toBe(429)
  expect(mockFindMany).not.toHaveBeenCalled()
})

it("search flags truncation once matches exceed the 10,000-row export cap", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  let n = 0
  mockFindMany.mockImplementation(async (args: { take: number }) =>
    Array.from({ length: args.take }, () => ({ id: ++n, description: "enc:offering", notes: null, reference: null, paymentAccountRel: null })))
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?q=offering"))
  expect(res.headers.get("x-export-truncated")).toBe("true")
  expect((generateTransactionCsv as jest.Mock).mock.calls[0][0]).toHaveLength(10000)
})

it("does not flag an export under the cap", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockFindMany.mockResolvedValue([])
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  expect(res.headers.get("x-export-truncated")).toBeNull()
})

it("defaults from to FY start (1 July), not calendar year", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "setImmediate"] }).setSystemTime(new Date("2026-03-15T12:00:00"))
  try {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindMany.mockResolvedValue([])
    await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
    const where = mockFindMany.mock.calls[0][0].where
    // March 2026 falls in FY 2025 (Jul 2025–Jun 2026)
    expect(where.date.gte).toEqual(new Date("2025-07-01"))
  } finally {
    jest.useRealTimers()
  }
})

it("applies fund filter — specific fund id", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockFindMany.mockResolvedValue([])
  await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?fund=5"))
  expect(mockFindMany.mock.calls[0][0].where).toEqual(
    expect.objectContaining({ fundId: 5 })
  )
})

it("applies fund filter — general:<id> includes unassigned rows", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockFindMany.mockResolvedValue([])
  await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?fund=general:5"))
  const where = mockFindMany.mock.calls[0][0].where
  expect(where.OR).toEqual([{ fundId: 5 }, { fundId: null }])
  expect(where.account).toEqual({ code: { not: "XFER" } })
  expect(where).not.toHaveProperty("fundId")
})

it("applies fund filter — 'none' means untagged rows", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  mockFindMany.mockResolvedValue([])
  await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?fund=none"))
  expect(mockFindMany.mock.calls[0][0].where).toEqual(
    expect.objectContaining({ fundId: null })
  )
})

it("returns 403 for VIEWER without accounting access", async () => {
  mockAuth.mockResolvedValue({ user: { role: "VIEWER", id: "1" } })
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv"))
  expect(res.status).toBe(403)
  expect(mockFindMany).not.toHaveBeenCalled()
})

// A malformed id/date filter used to be silently dropped, broadening the
// export to ALL records (or, for "12abc", truncating to id 12) rather than
// signalling the filter was ignored. Reject with 400 instead —
// mirrors the route's existing invalid-enum-param 400s.
it.each(["abc", "12abc", "0", "-5"])("400s on a malformed ?account=%s", async (v) => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const res = await GET(new NextRequest(`http://localhost/api/accounting/transactions/export-csv?account=${v}`))
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: "Invalid account" })
  expect(mockFindMany).not.toHaveBeenCalled()
})

it.each([
  ["400s on a malformed ?family=", "family=nope", "Invalid family"],
  ["400s on a malformed ?fund= (not 'none', not an id)", "fund=12abc", "Invalid fund"],
  ["400s on a malformed ?fund=general:<id>", "fund=general:12abc", "Invalid fund"],
  ["400s on a malformed ?to= date instead of dropping the upper bound", "to=2026-13-40", "Invalid date"],
])("%s", async (_name, query, error) => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const res = await GET(new NextRequest(`http://localhost/api/accounting/transactions/export-csv?${query}`))
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error })
})

it("400s on a malformed ?from= date instead of falling back to FY start", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
  const res = await GET(new NextRequest("http://localhost/api/accounting/transactions/export-csv?from=not-a-date"))
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: "Invalid date" })
  expect(mockFindMany).not.toHaveBeenCalled()
})
