/** @jest-environment node */
jest.mock("node:crypto", () => ({ ...jest.requireActual("node:crypto"), randomUUID: () => "tok" }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() },
    user: { findMany: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({ safeDecrypt: jest.fn() }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(), isAmbiguousDeliveryError: jest.fn((e: { ambiguous?: boolean }) => e?.ambiguous === true) }))
jest.mock("@/lib/emailTemplateStore", () => ({ getChurchName: jest.fn().mockResolvedValue("Test Church") }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))
jest.mock("@/lib/clearanceCompliance", () => ({
  ...jest.requireActual("@/lib/clearanceCompliance"),
  loadComplianceRows: jest.fn(),
}))

import { prisma } from "@/lib/prisma"
import { sendEmail } from "@/lib/email"
import { logAudit } from "@/lib/audit"
import { loadComplianceRows, toComplianceRow, COMPLIANCE_CAP } from "@/lib/clearanceCompliance"
import { runClearanceDigest, runClearanceDigestLocked, sendClearanceDigest } from "@/lib/clearanceDigest"
import { LeaseLostError } from "@/lib/periodLease"

const findUnique = prisma.appSetting.findUnique as jest.Mock
const create = prisma.appSetting.create as jest.Mock
const DKEY = "clearanceDigestDelivered"
/** The delivered row as a tiny fake table: its value, every committed write, and writes still set to fail. */
const dRow = { value: null as string | null, writes: [] as string[], failing: 0 }
/** Makes the next `n` delivered-list writes throw (Infinity = all). */
const failDeliveredWrites = (n: number) => { dRow.failing = n }
/** Commits a delivered-list write unless one is set to fail. */
function writeDelivered(value: string) {
  if (dRow.failing > 0) {
    dRow.failing--
    throw new Error("db down")
  }
  dRow.value = value
  dRow.writes.push(value)
}
/** Emails in the delivered list's last committed write. */
const lastDelivered = () => JSON.parse(dRow.writes.at(-1)!) as { month: string; emails: string[] }
/** findUnique mock: lease row (`last`) plus the delivered row (`delivered`, or none), which writes then update. */
const setRows = (last: string, delivered?: { month: string; emails: string[] }) => {
  dRow.value = delivered ? JSON.stringify(delivered) : null
  findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
    where.key === KEY ? { key: KEY, value: last } : dRow.value === null ? null : { key: DKEY, value: dRow.value })
}
const updateMany = prisma.appSetting.updateMany as jest.Mock
const settingDeleteMany = prisma.appSetting.deleteMany as jest.Mock
const users = prisma.user.findMany as jest.Mock
const send = sendEmail as jest.Mock

const KEY = "clearanceDigestLastMonth"
const FIRST = new Date("2026-10-31T20:00:00Z") // Sun 2026-11-01 07:00 AEDT
const MONTH = "2026-11"
const lease = (at: Date) => `running:${MONTH}:tok:${at.getTime()}`
/** Matches any value of this run's lease (the heartbeat restamps it). */
const mine = (at: Date) => ({ startsWith: lease(at).replace(/\d+$/, "") })

const flaggedRows = () => [
  toComplianceRow({
    id: 1, firstName: "Alex", lastName: "Testperson", ministryRoles: ["STAFF"], family: { name: "F" },
    clearances: [{ id: "c11", type: "WWCC", number: "enc:WWC0000000E", expiresAt: new Date("2020-01-01T00:00:00Z"), verifiedAt: new Date() }],
  }, new Date("2026-11-01T00:00:00Z")),
]
const cleanRows = () => [
  toComplianceRow({
    id: 2, firstName: "Bo", lastName: "Sample", ministryRoles: ["STAFF"], family: { name: "F" },
    clearances: [
      { id: "c21", type: "WWCC", number: "enc:x", expiresAt: new Date("2030-01-01T00:00:00Z"), verifiedAt: new Date() },
      { id: "c22", type: "SAFE_MINISTRY", number: null, expiresAt: new Date("2030-01-01T00:00:00Z"), verifiedAt: new Date() },
    ],
  }, new Date("2026-11-01T00:00:00Z")),
]

// The lease is stamped with the run's `now`; pin the clock to it so the
// heartbeat's expiry check (wall clock vs lease stamp) sees a fresh lease.
beforeEach(() => jest.useFakeTimers({ now: FIRST, doNotFake: ["setTimeout", "clearTimeout"] })) // withRetry backoff stays real
afterEach(() => jest.useRealTimers())

beforeEach(() => {
  jest.clearAllMocks()
  setRows("2026-10")
  dRow.writes = []
  dRow.failing = 0
  updateMany.mockImplementation(async ({ where, data }: { where: { key: string; value: string }; data: { value: string } }) => {
    if (where.key !== DKEY) return { count: 1 }
    if (dRow.value !== where.value) return { count: 0 }
    writeDelivered(data.value)
    return { count: 1 }
  })
  settingDeleteMany.mockResolvedValue({ count: 1 })
  create.mockImplementation(async ({ data }: { data: { key: string; value: string } }) => {
    if (data.key !== DKEY) return {}
    if (dRow.value !== null) throw Object.assign(new Error("unique"), { code: "P2002" })
    writeDelivered(data.value)
    return {}
  })
  users.mockResolvedValue([{ email: "admin@example.com" }, { email: "pastor@example.com" }])
  send.mockResolvedValue(undefined)
  ;(loadComplianceRows as jest.Mock).mockResolvedValue({ rows: flaggedRows() })
})

describe("runClearanceDigestLocked", () => {
  it("emails every active ADMIN, PASTOR and OFFICE_ADMIN once, with names and no sensitive values, then records the month", async () => {
    const r = await runClearanceDigestLocked(FIRST)
    expect(users).toHaveBeenCalledWith({ where: { role: { in: ["ADMIN", "PASTOR", "OFFICE_ADMIN"] }, archivedAt: null }, select: { email: true } })
    expect(send).toHaveBeenCalledTimes(2)
    const [to, subject, html, text] = send.mock.calls[0]
    expect(to).toBe("admin@example.com")
    expect(subject).toBe("Clearance compliance digest — Test Church")
    expect(text).toContain("Alex Testperson — Working With Children Check")
    expect(html + text).not.toContain("WWC0000000E")
    expect(r).toEqual({ flagged: 1, sent: 2, failed: 0 })
    expect(updateMany).toHaveBeenNthCalledWith(1, { where: { key: KEY, value: "2026-10" }, data: { value: lease(FIRST) } })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: MONTH } })
    expect(logAudit).toHaveBeenCalledWith(null, "CLEARANCE_DIGEST_SENT", "Person", undefined, expect.objectContaining({ sent: 2, failed: 0, flagged: 1 }))
  })

  it("creates the setting row on the very first run", async () => {
    findUnique.mockResolvedValue(null)
    await runClearanceDigestLocked(FIRST)
    expect(create).toHaveBeenCalledWith({ data: { key: KEY, value: lease(FIRST) } })
  })

  it("covers people past the page cap (digest is not truncated)", async () => {
    const many = Array.from({ length: COMPLIANCE_CAP + 3 }, (_, i) => toComplianceRow({
      id: i + 1, firstName: "P" + i, lastName: "Testperson", ministryRoles: ["STAFF"], family: { name: "F" }, clearances: [],
    }, new Date()))
    ;(loadComplianceRows as jest.Mock).mockResolvedValue({ rows: many })
    const r = await runClearanceDigestLocked(FIRST)
    expect(r).toMatchObject({ flagged: COMPLIANCE_CAP + 3, sent: 2, failed: 0 })
  })

  it("sends nothing when every bucket is empty, but still records the month so it is not retried", async () => {
    ;(loadComplianceRows as jest.Mock).mockResolvedValue({ rows: cleanRows() })
    const r = await runClearanceDigestLocked(FIRST)
    expect(send).not.toHaveBeenCalled()
    expect(r).toEqual({ flagged: 0, sent: 0, failed: 0 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: MONTH } })
  })

  it("is 'done' (no work) when this month already ran, unless forced", async () => {
    setRows(MONTH)
    expect(await runClearanceDigestLocked(FIRST)).toBe("done")
    expect(send).not.toHaveBeenCalled()
    expect(await runClearanceDigestLocked(FIRST, { force: true })).toMatchObject({ sent: 2 })
  })

  it("is 'locked' while another run holds a fresh lease", async () => {
    setRows(lease(new Date(FIRST.getTime() - 60_000)))
    expect(await runClearanceDigestLocked(FIRST)).toBe("locked")
    expect(send).not.toHaveBeenCalled()
  })

  it("reclaims a stale lease (crashed run)", async () => {
    setRows(lease(new Date(FIRST.getTime() - 3 * 60 * 60_000)))
    expect(await runClearanceDigestLocked(FIRST)).toMatchObject({ sent: 2 })
  })

  it("is 'locked' when it loses the compare-and-set race", async () => {
    updateMany.mockResolvedValueOnce({ count: 0 })
    expect(await runClearanceDigestLocked(FIRST)).toBe("locked")
    expect(send).not.toHaveBeenCalled()
  })

  it("releases the lease and reports failures when every send fails, so the scheduler retries", async () => {
    send.mockRejectedValue(new Error("smtp down"))
    const r = await runClearanceDigestLocked(FIRST)
    expect(r).toEqual({ flagged: 1, sent: 0, failed: 2 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: "2026-10" } })
  })

  it("after a partial failure records who got it, keeps the month open, and a retry emails only the failed one", async () => {
    send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("bad address"))
    const r = await runClearanceDigestLocked(FIRST)
    expect(r).toEqual({ flagged: 1, sent: 1, failed: 1 })
    expect(lastDelivered()).toEqual({ month: MONTH, emails: ["admin@example.com"] })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: "2026-10" } }) // open

    jest.clearAllMocks()
    send.mockResolvedValue(undefined)
    setRows("2026-10", { month: MONTH, emails: ["admin@example.com"] })
    const retry = await runClearanceDigestLocked(new Date(FIRST.getTime() + 30 * 60_000))
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe("pastor@example.com")
    expect(retry).toEqual({ flagged: 1, sent: 1, failed: 0 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: { startsWith: expect.stringContaining("running:") } }, data: { value: MONTH } })
  })

  it("marks the month done without sending when everyone already has it (case-insensitive)", async () => {
    setRows("2026-10", { month: MONTH, emails: ["ADMIN@example.com", "pastor@Example.com"] })
    const r = await runClearanceDigestLocked(FIRST)
    expect(send).not.toHaveBeenCalled()
    expect(r).toEqual({ flagged: 1, sent: 0, failed: 0 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: MONTH } })
  })

  it("force resends to everyone and keeps the delivered list whole", async () => {
    setRows(MONTH, { month: MONTH, emails: ["admin@example.com", "pastor@example.com"] })
    const r = await runClearanceDigestLocked(FIRST, { force: true })
    expect(send).toHaveBeenCalledTimes(2)
    expect(r).toMatchObject({ sent: 2, failed: 0 })
    expect(dRow.writes).toEqual([]) // merging changed nothing: no write
    expect(JSON.parse(dRow.value!)).toEqual({ month: MONTH, emails: ["admin@example.com", "pastor@example.com"] })
  })

  it("merges into recipients another run saved meanwhile instead of overwriting them (#232)", async () => {
    users.mockResolvedValue([{ email: "admin@example.com" }, { email: "pastor@example.com" }, { email: "office@example.com" }])
    // While our first send is in flight, a run that took the lease over saves office@.
    send.mockImplementationOnce(async () => { dRow.value = JSON.stringify({ month: MONTH, emails: ["office@example.com"] }) })
    const held = jest.fn().mockReturnValueOnce(true).mockReturnValue(false)
    await expect(sendClearanceDigest(FIRST, { leaseHeld: held })).rejects.toBeInstanceOf(LeaseLostError)
    expect(lastDelivered().emails.sort()).toEqual(["admin@example.com", "office@example.com"])
  })

  it("does not let a late run from an earlier month replace a newer month's list", async () => {
    // While our November send is in flight, a December run takes over and saves its list.
    const dec = JSON.stringify({ month: "2026-12", emails: ["office@example.com"] })
    send.mockImplementationOnce(async () => { dRow.value = dec })
    const held = jest.fn().mockReturnValueOnce(true).mockReturnValue(false)
    await expect(sendClearanceDigest(FIRST, { leaseHeld: held })).rejects.toBeInstanceOf(LeaseLostError)
    expect(dRow.value).toBe(dec)
  })

  it("retries the delivered-list save before giving up the lease (#232)", async () => {
    failDeliveredWrites(3) // every attempt of the per-send save fails
    const held = jest.fn().mockReturnValueOnce(true).mockReturnValue(false)
    await expect(sendClearanceDigest(FIRST, { leaseHeld: held })).rejects.toBeInstanceOf(LeaseLostError)
    expect(lastDelivered()).toEqual({ month: MONTH, emails: ["admin@example.com"] })
  })

  it("emails an address once when two accounts differ only by case or spaces", async () => {
    users.mockResolvedValue([{ email: "admin@example.com" }, { email: " Admin@Example.com " }])
    const r = await runClearanceDigestLocked(FIRST)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe("Admin@Example.com") // trimmed, original case
    expect(r).toEqual({ flagged: 1, sent: 1, failed: 0 })
    expect(lastDelivered().emails).toEqual(["admin@example.com"])
  })

  it("does not report failures for retry when the delivered list could not be saved", async () => {
    send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("bad address"))
    failDeliveredWrites(Infinity)
    const r = await runClearanceDigestLocked(FIRST)
    expect(r).toEqual({ flagged: 1, sent: 1, failed: 0 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: MONTH } }) // done, no repeat
  })

  it("marks the month done when the checkpoint fails and every recipient is sent", async () => {
    failDeliveredWrites(Infinity)
    const r = await runClearanceDigestLocked(FIRST)
    expect(send).toHaveBeenCalledTimes(2)
    expect(r).toEqual({ flagged: 1, sent: 2, failed: 0 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: MONTH } })
  })

  it("allows a retry when an early checkpoint failed but a later write saved the full set", async () => {
    failDeliveredWrites(3) // the first save's retries all fail; later saves succeed
    send.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("bad address"))
    users.mockResolvedValue([{ email: "admin@example.com" }, { email: "pastor@example.com" }, { email: "office@example.com" }])
    const r = await runClearanceDigestLocked(FIRST)
    expect(r).toEqual({ flagged: 1, sent: 2, failed: 1 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: "2026-10" } }) // open
  })

  it("ignores a delivered list from an earlier month", async () => {
    setRows("2026-10", { month: "2026-10", emails: ["admin@example.com", "pastor@example.com"] })
    const r = await runClearanceDigestLocked(FIRST)
    expect(send).toHaveBeenCalledTimes(2)
    expect(r).toMatchObject({ sent: 2 })
    expect(lastDelivered()).toEqual({ month: MONTH, emails: ["admin@example.com", "pastor@example.com"] })
  })

  it("stores only email addresses in the delivered list", async () => {
    await runClearanceDigestLocked(FIRST)
    expect(dRow.writes.length).toBeGreaterThan(0)
    for (const w of dRow.writes) expect(Object.keys(JSON.parse(w)).sort()).toEqual(["emails", "month"])
  })

  it("treats an ambiguous delivery error as sent (never resend on a maybe)", async () => {
    send.mockRejectedValue(Object.assign(new Error("socket closed"), { ambiguous: true }))
    expect(await runClearanceDigestLocked(FIRST)).toEqual({ flagged: 1, sent: 2, failed: 0 })
  })

  it("records the month with no send when there is nobody to email", async () => {
    users.mockResolvedValue([])
    expect(await runClearanceDigestLocked(FIRST)).toEqual({ flagged: 1, sent: 0, failed: 0 })
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: MONTH } })
  })

  it("releases the lease and rethrows when the query throws", async () => {
    ;(loadComplianceRows as jest.Mock).mockRejectedValue(new Error("db down"))
    await expect(runClearanceDigestLocked(FIRST)).rejects.toThrow("db down")
    expect(updateMany).toHaveBeenLastCalledWith({ where: { key: KEY, value: mine(FIRST) }, data: { value: "2026-10" } })
  })
})

describe("runClearanceDigest (scheduler entry)", () => {
  it("returns zeros when the month is already done", async () => {
    setRows(MONTH)
    expect(await runClearanceDigest(FIRST)).toEqual({ flagged: 0, sent: 0, failed: 0 })
  })
  it("throws when locked so the scheduler does not record success", async () => {
    setRows(lease(new Date(FIRST.getTime() - 60_000)))
    await expect(runClearanceDigest(FIRST)).rejects.toThrow(/in progress/)
  })
})

describe("sendClearanceDigest lease loss", () => {
  it("stops emailing once its lease is lost, audits what it sent, then aborts", async () => {
    const held = jest.fn().mockReturnValueOnce(true).mockReturnValue(false)
    await expect(sendClearanceDigest(FIRST, { leaseHeld: held })).rejects.toBeInstanceOf(LeaseLostError)
    expect(send).toHaveBeenCalledTimes(1)
    expect(logAudit).toHaveBeenCalledWith(null, "CLEARANCE_DIGEST_SENT", "Person", undefined, expect.objectContaining({ sent: 1 }))
  })
})
