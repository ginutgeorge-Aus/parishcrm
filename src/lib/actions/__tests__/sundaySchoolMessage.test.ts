/** @jest-environment node */
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => {
  const m = {
    sundaySchoolMessage: { create: jest.fn(), findFirst: jest.fn() },
    sundaySchoolMessageRecipient: { createMany: jest.fn() },
    rateLimit: { deleteMany: jest.fn() },
  }
  return { prisma: m }
})
jest.mock("@/lib/sundaySchoolYearLock", () => ({ withAuditedLiveClass: jest.fn(), lockEnrolled: jest.fn() }))
jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => `enc:${v}`) }))
jest.mock("@/lib/sundaySchoolAccess", () => ({ canMarkRoll: jest.fn() }))
jest.mock("@/lib/featureFlags", () => ({ featureGuard: jest.fn(async () => null) }))
jest.mock("@/lib/auditGuard", () => ({ logAuditGuardedTx: jest.fn() }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn(), dbRateLimitCharge: jest.fn(), dbRateLimitRefund: jest.fn() }))
jest.mock("@/lib/sundaySchoolParents", () => ({ selectParentRecipients: jest.fn() }))
jest.mock("@/lib/sundaySchoolMessageDeliver", () => ({ deliverSsMessage: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }))
jest.mock("next/server", () => ({ after: jest.fn((fn: () => unknown) => fn()) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn((url: string) => { throw new Error(`REDIRECT:${url}`) }) }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditGuardedTx } from "@/lib/auditGuard"
import { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { featureGuard } from "@/lib/featureFlags"
import { canMarkRoll } from "@/lib/sundaySchoolAccess"
import { lockEnrolled, withAuditedLiveClass } from "@/lib/sundaySchoolYearLock"
import { SS_MESSAGE_MAX_RECIPIENTS, SS_MESSAGE_USER_DAILY_LIMIT, SS_MESSAGE_USER_DAILY_WINDOW_MS } from "@/lib/sundaySchoolMessageSchema"
import { selectParentRecipients } from "@/lib/sundaySchoolParents"
import { deliverSsMessage } from "@/lib/sundaySchoolMessageDeliver"
import { sendSsParentMessage } from "@/lib/actions/sundaySchoolMessage"

const as = (role: UserRole | undefined) => (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "9", role } } : null)
const p = prisma as unknown as {
  sundaySchoolMessage: { create: jest.Mock; findFirst: jest.Mock }
  sundaySchoolMessageRecipient: { createMany: jest.Mock }
  rateLimit: { deleteMany: jest.Mock }
}
const form = (o: { subject?: string; body?: string; studentIds?: string[] }) => {
  const f = new FormData()
  if (o.subject !== undefined) f.set("subject", o.subject)
  if (o.body !== undefined) f.set("body", o.body)
  for (const id of o.studentIds ?? []) f.append("studentId", id)
  return f
}
const ok = () => form({ subject: "No class Sunday", body: "See you next week", studentIds: ["1", "2"] })
const run = (id = 4, f = ok()) => sendSsParentMessage(id, undefined, f)

beforeEach(() => {
  jest.clearAllMocks()
  as(UserRole.ADMIN)
  ;(canMarkRoll as jest.Mock).mockResolvedValue(true)
  ;(featureGuard as jest.Mock).mockResolvedValue(null)
  ;(selectParentRecipients as jest.Mock).mockResolvedValue({
    students: 2, recipients: [{ personId: 10, name: "A" }, { personId: 11, name: "B" }], skipped: [{ personId: 2, name: "C", reason: "NO_PARENT" }],
  })
  ;(dbRateLimit as jest.Mock).mockResolvedValue(true)
  ;(deliverSsMessage as jest.Mock).mockResolvedValue({})
  ;(dbRateLimitCharge as jest.Mock).mockResolvedValue({ allowed: true, windowResetAt: new Date("2030-01-01") })
  ;(dbRateLimitRefund as jest.Mock).mockResolvedValue(undefined)
  ;(withAuditedLiveClass as jest.Mock).mockImplementation(async (_l: string, _id: number, fn: (tx: unknown) => Promise<unknown>) => ({ value: await fn(prisma) }))
  p.sundaySchoolMessage.findFirst.mockResolvedValue(null)
  p.sundaySchoolMessage.create.mockResolvedValue({ id: 70 })
  p.rateLimit.deleteMany.mockResolvedValue({ count: 1 })
})

describe("sendSsParentMessage", () => {
  it("queues message + recipients + audit inside the live-class transaction, drains, redirects (staff)", async () => {
    await expect(run()).rejects.toThrow("REDIRECT:/sunday-school/4/message?sent=1")
    expect(selectParentRecipients).toHaveBeenCalledWith(4, [1, 2])
    expect(withAuditedLiveClass).toHaveBeenCalledWith("sendSsParentMessage", 4, expect.any(Function))
    expect(p.sundaySchoolMessage.create.mock.calls[0][0].data).toEqual({ classId: 4, sentById: 9, subject: "enc:No class Sunday", body: "enc:See you next week" })
    expect(p.sundaySchoolMessageRecipient.createMany).toHaveBeenCalledWith({ data: [{ messageId: 70, personId: 10 }, { messageId: 70, personId: 11 }] })
    expect(logAuditGuardedTx).toHaveBeenCalledWith(expect.anything(), 9, "SS_PARENT_MESSAGE_SENT", "SundaySchoolClass", 4, { messageId: 70, students: 2, recipients: 2, skipped: 1 })
    expect(JSON.stringify((logAuditGuardedTx as jest.Mock).mock.calls[0])).not.toContain("@")
    expect(deliverSsMessage).toHaveBeenCalledWith(70)
  })

  it("re-selects recipients inside the transaction under an enrolment lock and queues only the fresh set", async () => {
    ;(selectParentRecipients as jest.Mock)
      .mockResolvedValueOnce({ students: 2, recipients: [{ personId: 10, name: "A" }, { personId: 11, name: "B" }], skipped: [] })
      .mockResolvedValueOnce({ students: 1, recipients: [{ personId: 10, name: "A" }], skipped: [{ personId: 2, name: "C", reason: "NO_PARENT" }] })
    await expect(run()).rejects.toThrow("REDIRECT")
    expect(lockEnrolled).toHaveBeenCalledWith(prisma, 4, [1, 2])
    expect(selectParentRecipients).toHaveBeenLastCalledWith(4, [1, 2], prisma)
    // The lock must be taken before the in-transaction re-selection, or the re-check races an enrolment change.
    const lockOrder = (lockEnrolled as jest.Mock).mock.invocationCallOrder[0]
    const selects = (selectParentRecipients as jest.Mock).mock.invocationCallOrder
    expect(lockOrder).toBeGreaterThan(selects[0])
    expect(lockOrder).toBeLessThan(selects[1])
    expect(p.sundaySchoolMessageRecipient.createMany).toHaveBeenCalledWith({ data: [{ messageId: 70, personId: 10 }] })
    expect(logAuditGuardedTx).toHaveBeenCalledWith(expect.anything(), 9, "SS_PARENT_MESSAGE_SENT", "SundaySchoolClass", 4, { messageId: 70, students: 1, recipients: 1, skipped: 1 })
  })

  it("queues nothing and gives both slots back when every child left the class before the transaction", async () => {
    ;(selectParentRecipients as jest.Mock)
      .mockResolvedValueOnce({ students: 2, recipients: [{ personId: 10, name: "A" }], skipped: [] })
      .mockResolvedValueOnce({ students: 0, recipients: [], skipped: [] })
    expect(await run()).toEqual({ error: expect.stringContaining("Select at least one child") })
    expect(p.sundaySchoolMessage.create).not.toHaveBeenCalled()
    expect(p.sundaySchoolMessageRecipient.createMany).not.toHaveBeenCalled()
    expect(p.rateLimit.deleteMany).toHaveBeenCalled()
    expect(dbRateLimitRefund).toHaveBeenCalled()
    expect(deliverSsMessage).not.toHaveBeenCalled()
  })

  it("queues nothing when the parents became unreachable before the transaction", async () => {
    ;(selectParentRecipients as jest.Mock)
      .mockResolvedValueOnce({ students: 2, recipients: [{ personId: 10, name: "A" }], skipped: [] })
      .mockResolvedValueOnce({ students: 2, recipients: [], skipped: [] })
    expect(await run()).toEqual({ error: expect.stringContaining("parent who can receive email") })
    expect(p.sundaySchoolMessage.create).not.toHaveBeenCalled()
  })

  it("caps one send at SS_MESSAGE_MAX_RECIPIENTS parents, before any rate-limit charge", async () => {
    const many = Array.from({ length: SS_MESSAGE_MAX_RECIPIENTS + 1 }, (_, i) => ({ personId: i + 1, name: `P${i}` }))
    ;(selectParentRecipients as jest.Mock).mockResolvedValue({ students: 2, recipients: many, skipped: [] })
    expect(await run()).toEqual({ error: expect.stringContaining(`at most ${SS_MESSAGE_MAX_RECIPIENTS}`) })
    expect(dbRateLimit).not.toHaveBeenCalled()
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("allows exactly SS_MESSAGE_MAX_RECIPIENTS parents", async () => {
    const edge = Array.from({ length: SS_MESSAGE_MAX_RECIPIENTS }, (_, i) => ({ personId: i + 1, name: `P${i}` }))
    ;(selectParentRecipients as jest.Mock).mockResolvedValue({ students: 2, recipients: edge, skipped: [] })
    await expect(run()).rejects.toThrow("REDIRECT")
  })

  it("per-sender daily cap: refuses, gives the class slot and the hourly charge back", async () => {
    const hourWindow = new Date("2030-01-01")
    ;(dbRateLimitCharge as jest.Mock)
      .mockResolvedValueOnce({ allowed: true, windowResetAt: hourWindow })
      .mockResolvedValueOnce({ allowed: false, windowResetAt: null })
    expect(await run()).toEqual({ error: expect.stringContaining("today's limit") })
    expect((dbRateLimitCharge as jest.Mock).mock.calls[1]).toEqual(["ss-message-user-day:9", SS_MESSAGE_USER_DAILY_LIMIT, SS_MESSAGE_USER_DAILY_WINDOW_MS])
    expect(p.rateLimit.deleteMany).toHaveBeenCalled()
    expect(dbRateLimitRefund).toHaveBeenCalledWith("ss-message-user:9", hourWindow)
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("an assigned teacher is redirected to the volunteer portal", async () => {
    as(UserRole.TEACHER)
    await expect(run()).rejects.toThrow("REDIRECT:/my-classes/4/message?sent=1")
  })

  it.each([UserRole.VIEWER, UserRole.AUDITOR, undefined])("refuses role %s before any lookup", async (role) => {
    as(role)
    expect(await run()).toEqual({ error: "Unauthorized" })
    expect(canMarkRoll).not.toHaveBeenCalled()
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("refuses a teacher not assigned to the class", async () => {
    as(UserRole.TEACHER)
    ;(canMarkRoll as jest.Mock).mockResolvedValue(false)
    expect(await run()).toEqual({ error: "Unauthorized" })
    expect(selectParentRecipients).not.toHaveBeenCalled()
  })

  it("refuses an invalid class id", async () => {
    expect(await run(0)).toEqual({ error: "Invalid ID" })
  })

  it("refuses while the Sunday School feature is off", async () => {
    ;(featureGuard as jest.Mock).mockResolvedValue({ error: "off" })
    expect(await run()).toEqual({ error: "off" })
  })

  it.each([
    ["oversize subject", { subject: "x".repeat(201), body: "b", studentIds: ["1"] }, "Subject must be 200"],
    ["oversize body", { subject: "s", body: "x".repeat(10001), studentIds: ["1"] }, "Message must be 10000"],
    ["multi-line subject", { subject: "a\nb", body: "b", studentIds: ["1"] }, "single line"],
    ["no children", { subject: "s", body: "b", studentIds: [] }, "Select at least one child"],
    ["bad child id", { subject: "s", body: "b", studentIds: ["abc"] }, "Invalid child"],
    ["out-of-range child id", { subject: "s", body: "b", studentIds: ["9999999999"] }, "Invalid child"],
  ])("rejects %s server-side", async (_n, input, msg) => {
    expect(await run(4, form(input))).toEqual({ error: expect.stringContaining(msg) })
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("accepts a 200-char subject and a 10,000-char body (CRLF counted as one)", async () => {
    const body = "a\r\n".repeat(3333) + "a"
    await expect(run(4, form({ subject: "x".repeat(200), body, studentIds: ["1"] }))).rejects.toThrow("REDIRECT")
    // The stored (encrypted) body is the normalised text: LF only, 3333 + 1 line characters.
    expect(p.sundaySchoolMessage.create.mock.calls[0][0].data.body).toBe(`enc:${"a\n".repeat(3333)}a`)
    expect(p.sundaySchoolMessage.create.mock.calls[0][0].data.subject).toBe(`enc:${"x".repeat(200)}`)
  })

  it("refuses when no selected child has a reachable parent", async () => {
    ;(selectParentRecipients as jest.Mock).mockResolvedValue({ students: 1, recipients: [], skipped: [{ personId: 2, name: "C", reason: "NO_PARENT" }] })
    expect(await run()).toEqual({ error: expect.stringContaining("parent who can receive email") })
    expect(dbRateLimit).not.toHaveBeenCalled()
  })

  it("refuses when none of the ids is a child in this class", async () => {
    ;(selectParentRecipients as jest.Mock).mockResolvedValue({ students: 0, recipients: [], skipped: [] })
    expect(await run()).toEqual({ error: expect.stringContaining("Select at least one child") })
  })

  it("rate limit: one send per class per 5 minutes", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValue(false)
    expect(await run()).toEqual({ error: expect.stringContaining("5 minutes") })
    expect(dbRateLimit).toHaveBeenCalledWith("ss-message:4", 1, 5 * 60 * 1000)
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("refuses a locked (rolled-over) year and gives the send slot back", async () => {
    ;(withAuditedLiveClass as jest.Mock).mockResolvedValue({ error: "This school year is locked — it can no longer be changed" })
    expect(await run()).toEqual({ error: expect.stringContaining("locked") })
    expect(p.rateLimit.deleteMany).toHaveBeenCalledWith({ where: { key: "ss-message:4", resetAt: { lte: expect.any(Date) } } })
    expect(dbRateLimitRefund).toHaveBeenCalled()
    expect(deliverSsMessage).not.toHaveBeenCalled()
  })

  it("releases the slot and rethrows when the queue transaction fails", async () => {
    ;(withAuditedLiveClass as jest.Mock).mockRejectedValue(new Error("db down"))
    await expect(run()).rejects.toThrow("db down")
    expect(p.rateLimit.deleteMany).toHaveBeenCalledWith({ where: { key: "ss-message:4", resetAt: { lte: expect.any(Date) } } })
    expect(dbRateLimitRefund).toHaveBeenCalled()
  })

  it("keeps both slots charged when the failed commit may have landed (fail closed)", async () => {
    ;(withAuditedLiveClass as jest.Mock).mockRejectedValue(new Error("reply lost"))
    p.sundaySchoolMessage.findFirst.mockResolvedValue({ id: 70 })
    await expect(run()).rejects.toThrow("reply lost")
    expect(p.rateLimit.deleteMany).not.toHaveBeenCalled()
    expect(dbRateLimitRefund).not.toHaveBeenCalled()
  })

  it("per-sender hourly cap: refuses and gives the class slot back", async () => {
    ;(dbRateLimitCharge as jest.Mock).mockResolvedValue({ allowed: false, windowResetAt: null })
    expect(await run()).toEqual({ error: expect.stringContaining("last hour") })
    expect(p.rateLimit.deleteMany).toHaveBeenCalled()
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("gives the class slot back and rethrows when the per-sender charge itself errors", async () => {
    ;(dbRateLimitCharge as jest.Mock).mockRejectedValue(new Error("rate db down"))
    await expect(run()).rejects.toThrow("rate db down")
    expect(p.rateLimit.deleteMany).toHaveBeenCalledWith({ where: { key: "ss-message:4", resetAt: { lte: expect.any(Date) } } })
    expect(withAuditedLiveClass).not.toHaveBeenCalled()
  })

  it("refuses non-number class ids and a non-FormData body without touching the DB", async () => {
    expect(await sendSsParentMessage({ $ne: 1 } as unknown as number, undefined, ok())).toEqual({ error: "Invalid ID" })
    expect(await sendSsParentMessage(4, undefined, {} as FormData)).toEqual({ error: "Invalid form data" })
    expect(selectParentRecipients).not.toHaveBeenCalled()
  })

  it("a failing immediate drain does not undo the queued message", async () => {
    ;(deliverSsMessage as jest.Mock).mockRejectedValue(new Error("smtp down"))
    await expect(run()).rejects.toThrow("REDIRECT")
    expect(p.sundaySchoolMessage.create).toHaveBeenCalled()
  })
})
