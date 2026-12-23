/** @jest-environment node */
import { UserRole } from "@/lib/generated/prisma/enums"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => `enc:${v}`) }))
jest.mock("@/lib/prisma", () => {
  const m = {
    group: { findFirst: jest.fn() },
    groupMessage: { create: jest.fn(), findFirst: jest.fn() },
    groupMessageRecipient: { createMany: jest.fn(), updateMany: jest.fn() },
    groupLeaderAccess: { findUnique: jest.fn() },
    rateLimit: { deleteMany: jest.fn() },
    $transaction: jest.fn(),
  }
  m.$transaction.mockImplementation((fn: (tx: typeof m) => unknown) => fn(m))
  return { prisma: m }
})
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null) }))
jest.mock("@/lib/dbRateLimit", () => {
  const dbRateLimit = jest.fn()
  // dbRateLimitCharge delegates to dbRateLimit so tests keep steering allow/deny through one mock.
  const dbRateLimitCharge = async (...a: unknown[]) => {
    const allowed = await (dbRateLimit as unknown as (...x: unknown[]) => Promise<boolean>)(...a)
    return { allowed, windowResetAt: allowed ? new Date(5000) : null }
  }
  return { dbRateLimit, dbRateLimitCharge, dbRateLimitRefund: jest.fn(async () => {}), }
})
jest.mock("@/lib/groupRecipients", () => ({ selectRecipients: jest.fn() }))
jest.mock("@/lib/groupMessageDeliver", () => ({ deliverGroupMessage: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }))
jest.mock("next/server", () => ({ after: jest.fn((fn: () => unknown) => fn()) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn((url: string) => { throw new Error(`REDIRECT:${url}`) }) }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { logAuditTx } from "@/lib/audit"
import { dbRateLimit, dbRateLimitRefund } from "@/lib/dbRateLimit"
import { selectRecipients } from "@/lib/groupRecipients"
import { deliverGroupMessage } from "@/lib/groupMessageDeliver"
import { sendGroupMessage, retryFailedGroupMessageRecipients } from "@/lib/actions/groupMessage"

const as = (role: UserRole | undefined) => (auth as jest.Mock).mockResolvedValue(role ? { user: { id: "9", role } } : null)
const p = prisma as unknown as {
  group: { findFirst: jest.Mock }
  groupMessage: { create: jest.Mock; findFirst: jest.Mock }
  groupMessageRecipient: { createMany: jest.Mock; updateMany: jest.Mock }
  groupLeaderAccess: { findUnique: jest.Mock }
  rateLimit: { deleteMany: jest.Mock }
  $transaction: jest.Mock
}
const form = (o: Record<string, string>) => {
  const f = new FormData()
  for (const [k, v] of Object.entries(o)) f.set(k, v)
  return f
}
const ok = form({ subject: "Hello", body: "Rehearsal at 7" })
const run = (id = 4, f = ok) => sendGroupMessage(id, undefined, f)

beforeEach(() => {
  jest.clearAllMocks()
  as(UserRole.ADMIN)
  p.group.findFirst.mockResolvedValue({ id: 4 })
  p.groupMessage.create.mockResolvedValue({ id: 70 })
  p.groupLeaderAccess.findUnique.mockResolvedValue({ id: 1 })
  ;(selectRecipients as jest.Mock).mockResolvedValue({ recipients: [{ personId: 1, name: "A" }, { personId: 2, name: "B" }], skipped: [{ personId: 3, name: "C", reason: "NO_CONSENT" }] })
  ;(dbRateLimit as jest.Mock).mockResolvedValue(true)
  ;(dbRateLimitRefund as jest.Mock).mockResolvedValue(undefined)
  ;(deliverGroupMessage as jest.Mock).mockResolvedValue({})
  p.rateLimit.deleteMany.mockResolvedValue({ count: 1 })
  p.groupMessage.findFirst.mockResolvedValue(null)
})

describe("sendGroupMessage", () => {
  it("queues the message + PENDING recipients + audit in one transaction, then drains and redirects", async () => {
    await expect(run()).rejects.toThrow("REDIRECT:/groups/4/messages")
    expect(p.$transaction).toHaveBeenCalledTimes(1)
    expect(p.groupMessage.create.mock.calls[0][0].data).toEqual({ groupId: 4, sentById: 9, subject: "Hello", body: "enc:Rehearsal at 7" })
    expect(p.groupMessageRecipient.createMany).toHaveBeenCalledWith({ data: [{ messageId: 70, personId: 1 }, { messageId: 70, personId: 2 }] })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 9, "GROUP_MESSAGE_SENT", "Group", 4, { messageId: 70, recipients: 2, skipped: 1 })
    expect(deliverGroupMessage).toHaveBeenCalledWith(70)
  })

  it("a failing immediate drain does not undo the queued message", async () => {
    ;(deliverGroupMessage as jest.Mock).mockRejectedValue(new Error("smtp down"))
    await expect(run()).rejects.toThrow("REDIRECT:/groups/4/messages")
    expect(p.groupMessage.create).toHaveBeenCalled()
  })

  it("rate limit: one send per group per 5 minutes; refusal writes nothing", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValue(false)
    expect(await run()).toEqual({ error: expect.stringContaining("5 minutes") })
    expect(dbRateLimit).toHaveBeenCalledWith("group-message:4", 1, 5 * 60 * 1000)
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it("per-user cap: refused across groups, gives the group slot back, writes nothing", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await run()).toEqual({ error: expect.stringContaining("last hour") })
    expect(dbRateLimit).toHaveBeenCalledWith("group-message-user:9", 10, 60 * 60 * 1000)
    expect(dbRateLimit).toHaveBeenCalledWith("group-message:4", 1, 5 * 60 * 1000)
    expect(p.rateLimit.deleteMany).toHaveBeenCalledWith({ where: { key: "group-message:4", resetAt: { lte: expect.any(Date) } } })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it("per-user limiter throwing does not leave the group slot charged", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("limiter down"))
    await expect(run()).rejects.toThrow("limiter down")
    expect(p.rateLimit.deleteMany).toHaveBeenCalledWith({ where: { key: "group-message:4", resetAt: { lte: expect.any(Date) } } })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it("releases the rate-limit slot when the queue transaction fails, and rethrows", async () => {
    p.$transaction.mockRejectedValueOnce(new Error("db down"))
    await expect(run()).rejects.toThrow("db down")
    expect(p.rateLimit.deleteMany).toHaveBeenCalledWith({ where: { key: "group-message:4", resetAt: { lte: expect.any(Date) } } })
    expect(dbRateLimitRefund).toHaveBeenCalledWith("group-message-user:9", new Date(5000))
    expect(deliverGroupMessage).not.toHaveBeenCalled()
  })

  it("keeps both slots charged when the failed transaction may have committed (no duplicate send)", async () => {
    p.$transaction.mockRejectedValueOnce(new Error("commit reply lost"))
    p.groupMessage.findFirst.mockResolvedValueOnce({ id: 77 })
    await expect(run()).rejects.toThrow("commit reply lost")
    expect(p.rateLimit.deleteMany).not.toHaveBeenCalled()
    expect(dbRateLimitRefund).not.toHaveBeenCalled()
  })

  it("keeps both slots charged when the committed-check itself fails", async () => {
    p.$transaction.mockRejectedValueOnce(new Error("db down"))
    p.groupMessage.findFirst.mockRejectedValueOnce(new Error("still down"))
    await expect(run()).rejects.toThrow("db down")
    expect(p.rateLimit.deleteMany).not.toHaveBeenCalled()
  })

  it("normalises CRLF line breaks before the length check", async () => {
    const body = "a\r\n".repeat(5000) // 10000 chars as submitted by a browser, 5000 after normalising
    await expect(run(4, form({ subject: "Hello", body }))).rejects.toThrow("REDIRECT:")
    expect(p.groupMessage.create.mock.calls[0][0].data.body).not.toContain("\r")
  })

  it("refuses when every member is opted out / has no address, without using the rate-limit slot", async () => {
    ;(selectRecipients as jest.Mock).mockResolvedValue({ recipients: [], skipped: [{ personId: 3, name: "C", reason: "NO_CONSENT" }] })
    expect(await run()).toEqual({ error: expect.stringContaining("No members can receive") })
    expect(dbRateLimit).not.toHaveBeenCalled()
  })

  it.each([
    ["empty subject", { subject: " ", body: "x" }],
    ["subject with newline", { subject: "a\nBcc: x", body: "x" }],
    ["empty body", { subject: "s", body: "" }],
    ["subject too long", { subject: "s".repeat(151), body: "x" }],
    ["body too long", { subject: "s", body: "x".repeat(10001) }],
  ])("rejects %s", async (_n, v) => {
    expect(await run(4, form(v))).toEqual({ error: expect.any(String) })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it("unauthenticated is refused", async () => {
    as(undefined)
    expect(await run()).toEqual({ error: "Unauthorized" })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it.each([UserRole.VIEWER, UserRole.AUDITOR])("%s is refused", async (role) => {
    as(role)
    expect(await run()).toEqual({ error: "Unauthorized" })
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it.each([UserRole.ADMIN, UserRole.PASTOR, UserRole.OFFICE_ADMIN])("%s may send", async (role) => {
    as(role)
    await expect(run()).rejects.toThrow("REDIRECT:/groups/4/messages")
    expect(p.$transaction).toHaveBeenCalledTimes(1)
  })

  it("linked EVENT_ORGANISER may send and is sent to the portal history", async () => {
    as(UserRole.EVENT_ORGANISER)
    await expect(run()).rejects.toThrow("REDIRECT:/my-groups/4/messages")
    expect(p.groupLeaderAccess.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId_userId: { groupId: 4, userId: 9 } } }))
  })

  it("IDOR: an organiser not linked to this group is refused", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue(null)
    expect(await run()).toEqual({ error: "Unauthorized" })
    expect(selectRecipients).not.toHaveBeenCalled()
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it("an archived or missing group is refused", async () => {
    p.group.findFirst.mockResolvedValue(null)
    expect(await run()).toEqual({ error: "Group not found" })
  })

  it("invalid group id is refused", async () => {
    expect(await run(-1)).toEqual({ error: "Invalid group" })
  })
})

describe("retryFailedGroupMessageRecipients", () => {
  beforeEach(() => {
    p.groupMessage.findFirst.mockResolvedValue({ id: 70 })
    p.groupMessageRecipient.updateMany.mockResolvedValue({ count: 2 })
  })

  it("re-queues only FAILED rows, audits, and drains the message", async () => {
    expect(await retryFailedGroupMessageRecipients(4, 70)).toEqual({ success: expect.stringContaining("Retrying 2 failed recipients") })
    expect(p.groupMessage.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 70, groupId: 4, group: { archivedAt: null } } }))
    expect(p.groupMessageRecipient.updateMany).toHaveBeenCalledWith({
      where: { messageId: 70, status: "FAILED" },
      data: { attempts: 0, claimedAt: null },
    })
    expect(logAuditTx).toHaveBeenCalledWith(expect.anything(), 9, "GROUP_MESSAGE_RETRIED", "Group", 4, { messageId: 70, recipients: 2 })
    expect(deliverGroupMessage).toHaveBeenCalledWith(70)
  })

  it("is throttled to one retry per message per minute and re-queues nothing when refused", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValue(false)
    expect(await retryFailedGroupMessageRecipients(4, 70)).toEqual({ error: expect.stringContaining("wait a minute") })
    expect(dbRateLimit).toHaveBeenCalledWith("group-message-retry:70", 1, 60 * 1000)
    expect(p.groupMessageRecipient.updateMany).not.toHaveBeenCalled()
    expect(deliverGroupMessage).not.toHaveBeenCalled()
  })

  it("releases only its own throttle window and rethrows when the re-queue transaction fails", async () => {
    p.$transaction.mockRejectedValueOnce(new Error("db down"))
    await expect(retryFailedGroupMessageRecipients(4, 70)).rejects.toThrow("db down")
    expect(dbRateLimitRefund).toHaveBeenCalledWith("group-message-retry:70", new Date(5000))
    expect(deliverGroupMessage).not.toHaveBeenCalled()
  })

  it("says so, releases the throttle slot and does not drain when nothing is FAILED", async () => {
    p.groupMessageRecipient.updateMany.mockResolvedValue({ count: 0 })
    expect(await retryFailedGroupMessageRecipients(4, 70)).toEqual({ error: "No failed recipients to retry" })
    expect(dbRateLimitRefund).toHaveBeenCalledWith("group-message-retry:70", new Date(5000))
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(deliverGroupMessage).not.toHaveBeenCalled()
  })

  it("IDOR: a message from another group (or an archived group) is refused", async () => {
    p.groupMessage.findFirst.mockResolvedValue(null)
    expect(await retryFailedGroupMessageRecipients(4, 99)).toEqual({ error: "Message not found" })
    expect(p.groupMessageRecipient.updateMany).not.toHaveBeenCalled()
  })

  it("an organiser not linked to the group is refused", async () => {
    as(UserRole.EVENT_ORGANISER)
    p.groupLeaderAccess.findUnique.mockResolvedValue(null)
    expect(await retryFailedGroupMessageRecipients(4, 70)).toEqual({ error: "Unauthorized" })
    expect(p.groupMessageRecipient.updateMany).not.toHaveBeenCalled()
  })

  it.each([UserRole.VIEWER, UserRole.AUDITOR])("%s is refused", async (role) => {
    as(role)
    expect(await retryFailedGroupMessageRecipients(4, 70)).toEqual({ error: "Unauthorized" })
    expect(p.groupMessageRecipient.updateMany).not.toHaveBeenCalled()
  })

  it("invalid ids are refused", async () => {
    expect(await retryFailedGroupMessageRecipients(4, -1)).toEqual({ error: "Invalid ID" })
    expect(await retryFailedGroupMessageRecipients(0, 70)).toEqual({ error: "Invalid ID" })
    expect(await retryFailedGroupMessageRecipients(4, { id: 1 } as unknown as number)).toEqual({ error: "Invalid ID" })
    expect(p.groupMessage.findFirst).not.toHaveBeenCalled()
  })

  it("a failing drain does not fail the action", async () => {
    ;(deliverGroupMessage as jest.Mock).mockRejectedValue(new Error("smtp down"))
    expect(await retryFailedGroupMessageRecipients(4, 70)).toEqual({ success: expect.any(String) })
  })
})
