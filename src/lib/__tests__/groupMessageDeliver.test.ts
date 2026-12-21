/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: {
    groupMessage: { findUnique: jest.fn(), findMany: jest.fn() },
    groupMessageRecipient: { updateMany: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    person: { findMany: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({ decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn(async () => ({ name: "Test Church" })), getChurchContactEmail: jest.fn(async () => "") }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(), isAmbiguousDeliveryError: jest.fn(() => false), alertOwnerEmailFailure: jest.fn() }))

import { prisma } from "@/lib/prisma"
import { logger } from "@/lib/logger"
import { sendEmail, isAmbiguousDeliveryError, alertOwnerEmailFailure } from "@/lib/email"
import { getChurchContactEmail } from "@/lib/churchSettings"
import {
  claimGroupRecipient, deliverGroupMessage, renderGroupMessageText, runGroupMessageSweep, MAX_DELIVERY_ATTEMPTS, SEND_CONCURRENCY,
  GROUP_MESSAGE_LEASE_MS, RETRY_WINDOW_MS, isRecipientRejection, __resetOwnerAlertThrottle,
} from "@/lib/groupMessageDeliver"

const p = prisma as unknown as {
  groupMessage: { findUnique: jest.Mock; findMany: jest.Mock }
  groupMessageRecipient: { updateMany: jest.Mock; update: jest.Mock; findMany: jest.Mock }
  person: { findMany: jest.Mock }
}
const send = sendEmail as jest.Mock
/** Every queried person id resolves to a mailable person, with `patch` applied. */
const setPerson = (patch: object) =>
  p.person.findMany.mockImplementation(async (a: { where: { id: { in: number[] } } }) =>
    a.where.id.in.map((id) => ({ id, firstName: "Ann", email: "enc:ann@example.com", emailConsent: true, archivedAt: null, groupMemberships: [{ id: 1 }], ...patch })))
const statuses = () => p.groupMessageRecipient.update.mock.calls.map((c) => c[0].data.status)

beforeEach(() => {
  jest.clearAllMocks()
  __resetOwnerAlertThrottle()
  ;(getChurchContactEmail as jest.Mock).mockResolvedValue("")
  p.groupMessage.findUnique.mockResolvedValue({ groupId: 3, subject: "Hi", body: "Rehearsal at 7", group: { name: "Choir" } })
  p.groupMessageRecipient.findMany.mockResolvedValue([{ id: 11, personId: 1 }])
  p.groupMessageRecipient.updateMany.mockResolvedValue({ count: 1 })
  p.groupMessageRecipient.update.mockResolvedValue({})
  setPerson({})
  send.mockResolvedValue(undefined)
  ;(alertOwnerEmailFailure as jest.Mock).mockResolvedValue(true)
  ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValue(false)
})

describe("renderGroupMessageText", () => {
  it("adds an opt-out line that names the contact address, without promising replies are read", () => {
    const t = renderGroupMessageText("Ann", "Body", "Choir", "Test Church", "office@church.test")
    expect(t).toContain("To stop group emails, write to office@church.test.")
    expect(t).not.toContain("reply to this message")
  })

  it("greets by first name and brands with group + church", () => {
    expect(renderGroupMessageText("Ann", "  Body  ", "Choir", "Test Church")).toBe("Hello Ann,\n\nBody\n\n—\nChoir\nTest Church")
  })
})

describe("claimGroupRecipient", () => {
  afterEach(() => jest.useRealTimers())

  it("claims only queued PENDING or retryable FAILED rows; a stale claim is never reclaimed", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-13T00:00:00Z"))
    expect(await claimGroupRecipient(5)).toBe(true)
    const arg = p.groupMessageRecipient.updateMany.mock.calls[1][0]
    expect(arg.where).toEqual({
      id: 5,
      OR: [{ status: "FAILED", attempts: { lt: MAX_DELIVERY_ATTEMPTS } }, { status: "PENDING", claimedAt: null }],
    })
    expect(arg.data.attempts).toEqual({ increment: 1 })
  })

  it("stamps claimedAt with the real claim time, not the pass start", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-13T00:00:00Z"))
    const passStart = new Date()
    jest.setSystemTime(new Date("2026-11-13T00:30:00Z")) // a long pass: 30 min later
    await claimGroupRecipient(5)
    const data = p.groupMessageRecipient.updateMany.mock.calls[1][0].data
    expect(data.claimedAt).toEqual(new Date("2026-11-13T00:30:00Z"))
    expect(data.claimedAt).not.toEqual(passStart)
  })

  it("closes any stale PENDING row (any attempts) as terminal UNKNOWN instead of resending it", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-13T00:00:00Z"))
    await claimGroupRecipient(5)
    expect(p.groupMessageRecipient.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 5, status: "PENDING", claimedAt: { lt: new Date("2026-11-12T23:50:00Z") } },
      data: { status: "UNKNOWN" },
    })
  })

  it("loses when the row is SENT/UNKNOWN or held by a fresh claim (count 0)", async () => {
    p.groupMessageRecipient.updateMany.mockResolvedValue({ count: 0 })
    expect(await claimGroupRecipient(5)).toBe(false)
  })
})

describe("deliverGroupMessage", () => {
  it("SENT: delivers with plain text + html and records SENT", async () => {
    const c = await deliverGroupMessage(1)
    expect(c).toEqual({ sent: 1, failed: 0, unknown: 0, inFlight: 0 })
    expect(send).toHaveBeenCalledWith("ann@example.com", "Hi", expect.stringContaining("Rehearsal at 7"), expect.stringContaining("Test Church"), undefined, { alertOwner: false })
    expect(statuses()).toEqual(["SENT"])
  })

  it("FAILED (retryable): clean pre-delivery error", async () => {
    send.mockRejectedValue(new Error("535 auth"))
    expect(await deliverGroupMessage(1)).toMatchObject({ sent: 0, failed: 1, unknown: 0 })
    expect(statuses()).toEqual(["FAILED"])
  })

  it("UNKNOWN (terminal): ambiguous post-submission error", async () => {
    send.mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }))
    ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValue(true)
    expect(await deliverGroupMessage(1)).toMatchObject({ unknown: 1, failed: 0 })
    expect(statuses()).toEqual(["UNKNOWN"])
  })

  it("UNKNOWN: delivered but the SENT write fails, never a retryable FAILED", async () => {
    p.groupMessageRecipient.update.mockRejectedValueOnce(new Error("db down")).mockResolvedValue({})
    expect(await deliverGroupMessage(1)).toMatchObject({ unknown: 1, sent: 0, failed: 0 })
    expect(statuses()).toEqual(["SENT", "UNKNOWN"])
  })

  it("lost claim: not sent, counted in flight", async () => {
    p.groupMessageRecipient.updateMany.mockResolvedValue({ count: 0 })
    expect(await deliverGroupMessage(1)).toMatchObject({ sent: 0, inFlight: 1 })
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    ["opted out since queueing", { emailConsent: false }],
    ["archived since queueing", { archivedAt: new Date() }],
    ["address removed", { email: null }],
    ["removed from the group or the group archived", { groupMemberships: [] }],
  ])("terminal FAILED without sending when the person is %s", async (_n, patch) => {
    setPerson(patch)
    expect(await deliverGroupMessage(1)).toMatchObject({ failed: 1, sent: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(p.groupMessageRecipient.update.mock.calls[0][0].data).toEqual({ status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS })
  })

  it("selects queued, retryable FAILED and stale PENDING (for closing) recipients; SENT/UNKNOWN never", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-13T00:00:00Z"))
    await deliverGroupMessage(1)
    jest.useRealTimers()
    expect(p.groupMessageRecipient.findMany.mock.calls[0][0].where).toEqual({
      messageId: 1,
      OR: [
        { status: "FAILED", attempts: { lt: MAX_DELIVERY_ATTEMPTS } },
        { status: "PENDING", OR: [{ claimedAt: null }, { claimedAt: { lt: new Date("2026-11-12T23:50:00Z") } }] },
      ],
    })
  })

  it("checks membership of the message's own live group at send time", async () => {
    await deliverGroupMessage(1)
    expect(p.person.findMany.mock.calls[0][0].select.groupMemberships.where).toEqual({ groupId: 3, group: { archivedAt: null } })
  })

  it("aborts the pass after 3 consecutive clean failures so the owner is not alerted per recipient", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValue(new Error("connect refused"))
    const c = await deliverGroupMessage(1)
    expect(send).toHaveBeenCalledTimes(3)
    expect(c).toMatchObject({ failed: 3, aborted: true })
  })

  it("refunds the attempt of the failures that aborted the pass (outage), so retries do not exhaust them", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValue(new Error("connect refused"))
    await deliverGroupMessage(1)
    const refund = p.groupMessageRecipient.updateMany.mock.calls.find((c) => c[0].data.attempts?.decrement === 1)
    expect(refund?.[0].where).toEqual({ id: { in: [1, 2, 3] }, status: "FAILED", attempts: { gt: 0 } })
  })

  it("does not abort on recipient rejections (SMTP 5xx at RCPT TO): dead addresses at the head must not stall the queue", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((i) => ({ id: i, personId: i })))
    const rejected = Object.assign(new Error("550 no such user"), { code: "EENVELOPE", command: "RCPT TO", responseCode: 550 })
    send.mockRejectedValueOnce(rejected).mockRejectedValueOnce(rejected).mockRejectedValueOnce(rejected).mockResolvedValue(undefined)
    const c = await deliverGroupMessage(1)
    expect(send).toHaveBeenCalledTimes(5)
    expect(c).toMatchObject({ sent: 2, failed: 3 })
    expect(c.aborted).toBeUndefined()
    expect(p.groupMessageRecipient.updateMany.mock.calls.some((c) => c[0].data.attempts?.decrement)).toBe(false)
  })

  it("refunds the failures that crossed the threshold even when a later send in the chunk resets the streak", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5, 6].map((i) => ({ id: i, personId: i })))
    const fail = new Error("connect refused")
    // chunk 1: SENT F F; chunk 2: F (crosses at id 4) SENT F
    send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(fail).mockRejectedValueOnce(fail)
      .mockRejectedValueOnce(fail).mockResolvedValueOnce(undefined).mockRejectedValueOnce(fail)
    const c = await deliverGroupMessage(1)
    expect(c.aborted).toBe(true)
    const refund = p.groupMessageRecipient.updateMany.mock.calls.find((c) => c[0].data.attempts?.decrement === 1)
    expect(refund?.[0].where.id).toEqual({ in: [2, 3, 4] })
  })

  it("logs (does not swallow silently) a failed refund", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValue(new Error("connect refused"))
    p.groupMessageRecipient.updateMany.mockImplementation(async (a: { data: { attempts?: unknown } }) => {
      if ((a.data.attempts as { decrement?: number } | undefined)?.decrement) throw new Error("db blip")
      return { count: 1 }
    })
    await deliverGroupMessage(1)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("refund failed"), { error: "db blip" })
  })

  it("does not refund when the pass completes without aborting", async () => {
    send.mockRejectedValueOnce(new Error("bad address"))
    await deliverGroupMessage(1)
    expect(p.groupMessageRecipient.updateMany.mock.calls.some((c) => c[0].data.attempts?.decrement)).toBe(false)
  })

  it("sets Reply-To and an opt-out line from the church contact email", async () => {
    ;(getChurchContactEmail as jest.Mock).mockResolvedValueOnce("office@church.test")
    await deliverGroupMessage(1)
    const [, , , text, , opts] = send.mock.calls[0]
    expect(opts).toEqual({ alertOwner: false, replyTo: "office@church.test" })
    expect(text).toContain("To stop group emails, write to office@church.test")
  })

  it("adds no Reply-To or opt-out line when no church email was explicitly set", async () => {
    await deliverGroupMessage(1)
    const [, , , text, , opts] = send.mock.calls[0]
    expect(opts).toEqual({ alertOwner: false, replyTo: undefined })
    expect(text).not.toContain("To stop group emails")
  })

  it("alerts the owner at most once per window for a message that keeps failing", async () => {
    send.mockRejectedValue(new Error("connect refused"))
    await deliverGroupMessage(1)
    await deliverGroupMessage(1)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
    await deliverGroupMessage(2) // a different message still alerts
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(2)
    jest.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 60 * 60 * 1000)
    await deliverGroupMessage(1)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(3)
    jest.restoreAllMocks()
  })

  it("does not start the throttle window when the alert could not be sent", async () => {
    send.mockRejectedValue(new Error("connect refused"))
    ;(alertOwnerEmailFailure as jest.Mock).mockResolvedValueOnce(false)
    await deliverGroupMessage(1)
    await deliverGroupMessage(1) // the first alert never went out, so this pass retries it
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(2)
  })

  it("an UNKNOWN outcome alerts even inside the throttle window", async () => {
    send.mockRejectedValue(new Error("x"))
    await deliverGroupMessage(1) // clean failure: alert, window starts
    ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValue(true)
    await deliverGroupMessage(1) // ambiguous: must not be swallowed by the 6h window
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(2)
    expect((alertOwnerEmailFailure as jest.Mock).mock.calls[1][2]).toBe(true)
  })

  it("concurrent passes for one message raise a single owner alert", async () => {
    send.mockRejectedValue(new Error("connect refused"))
    let finish: (v: boolean) => void = () => {}
    ;(alertOwnerEmailFailure as jest.Mock).mockReturnValue(new Promise<boolean>((r) => { finish = r }))
    const a = deliverGroupMessage(1)
    const b = deliverGroupMessage(1)
    await new Promise((r) => setTimeout(r, 20)) // both passes reach the alert step while the first alert is in flight
    finish(true)
    await Promise.all([a, b])
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
  })

  it("releases the reserved window when the alert send throws", async () => {
    send.mockRejectedValue(new Error("connect refused"))
    ;(alertOwnerEmailFailure as jest.Mock).mockRejectedValueOnce(new Error("smtp down"))
    await expect(deliverGroupMessage(1)).rejects.toThrow("smtp down")
    await deliverGroupMessage(1)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(2)
  })

  it("alerts for an UNKNOWN-only pass (SENT write failed after a successful send)", async () => {
    p.groupMessageRecipient.update.mockRejectedValueOnce(new Error("db down")).mockResolvedValue({})
    await deliverGroupMessage(1)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
    const [summary, cause, ambiguous] = (alertOwnerEmailFailure as jest.Mock).mock.calls[0]
    expect(summary).toContain("1 unknown")
    expect((cause as Error).message).toContain("could not be recorded")
    expect(ambiguous).toBe(true)
  })

  it("a success resets the failure streak", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined).mockRejectedValue(new Error("x"))
    await deliverGroupMessage(1)
    expect(send).toHaveBeenCalledTimes(5)
  })

  it("loads persons in one query per chunk (fresh each chunk) and sends without the per-send owner alert", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4].map((i) => ({ id: i, personId: i })))
    await deliverGroupMessage(1)
    expect(p.person.findMany).toHaveBeenCalledTimes(2)
    expect(p.person.findMany.mock.calls[0][0].where).toEqual({ id: { in: [1, 2, 3] } })
    expect(p.person.findMany.mock.calls[1][0].where).toEqual({ id: { in: [4] } })
    expect(send).toHaveBeenCalledTimes(4)
    for (const c of send.mock.calls) expect(c[5]).toEqual({ alertOwner: false })
    expect(alertOwnerEmailFailure).not.toHaveBeenCalled()
  })

  it("honours an opt-out that lands mid-pass (later chunk re-reads the person)", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4].map((i) => ({ id: i, personId: i })))
    setPerson({ emailConsent: false }) // person 4 opts out while the first chunk is sending
    p.person.findMany.mockImplementationOnce(async (a: { where: { id: { in: number[] } } }) =>
      a.where.id.in.map((id) => ({ id, firstName: "Ann", email: "enc:a@example.com", emailConsent: true, archivedAt: null, groupMemberships: [{ id: 1 }] })))
    const c = await deliverGroupMessage(1)
    expect(send).toHaveBeenCalledTimes(3)
    expect(c).toMatchObject({ sent: 3, failed: 1 })
  })

  it("raises one owner alert per pass, not per recipient", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValue(new Error("connect refused"))
    await deliverGroupMessage(1)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
    const [summary, cause, ambiguous] = (alertOwnerEmailFailure as jest.Mock).mock.calls[0]
    expect(summary).toContain("3 failed")
    expect(summary).not.toContain("@")
    expect((cause as Error).message).toBe("connect refused")
    expect(ambiguous).toBe(false)
  })

  it("flags the owner alert ambiguous when any send is UNKNOWN, even beside a clean failure", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2].map((i) => ({ id: i, personId: i })))
    ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValueOnce(true).mockReturnValue(false)
    send.mockRejectedValue(new Error("x"))
    const c = await deliverGroupMessage(1)
    expect(c).toMatchObject({ unknown: 1, failed: 1 })
    expect((alertOwnerEmailFailure as jest.Mock).mock.calls[0][2]).toBe(true)
  })

  it("a stale-claim closure beside a clean failure does not make the alert ambiguous", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([
      { id: 1, personId: 1 },
      { id: 2, personId: 2, status: "PENDING", claimedAt: new Date(Date.now() - GROUP_MESSAGE_LEASE_MS - 60_000) },
    ])
    p.groupMessageRecipient.updateMany.mockImplementation(async (a: { where: { id: number; OR?: unknown } }) => ({ count: a.where.id === 2 && a.where.OR ? 0 : 1 }))
    send.mockRejectedValue(new Error("535 auth"))
    const c = await deliverGroupMessage(1)
    expect(c).toMatchObject({ failed: 1, unknown: 1 })
    expect((alertOwnerEmailFailure as jest.Mock).mock.calls[0][2]).toBe(false)
  })

  it("a delivered-but-unrecorded send (UNKNOWN) beside a clean failure keeps the alert ambiguous", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValueOnce(new Error("535 auth")).mockResolvedValueOnce(undefined)
    // recipient 1: FAILED write ok; recipient 2: SENT write fails, then UNKNOWN write ok
    p.groupMessageRecipient.update.mockImplementation(async (a: { where: { id: number }; data: { status: string } }) => {
      if (a.where.id === 2 && a.data.status === "SENT") throw new Error("db blip")
      return {}
    })
    const c = await deliverGroupMessage(1)
    expect(c).toMatchObject({ failed: 1, unknown: 1 })
    expect((alertOwnerEmailFailure as jest.Mock).mock.calls[0][2]).toBe(true)
  })

  it("skip-path terminal write failure releases the claim as retryable FAILED, then rethrows", async () => {
    setPerson({ emailConsent: false })
    p.groupMessageRecipient.update.mockRejectedValueOnce(new Error("db blip")).mockResolvedValue({})
    await expect(deliverGroupMessage(1)).rejects.toThrow("db blip")
    expect(send).not.toHaveBeenCalled()
    expect(p.groupMessageRecipient.update.mock.calls[1][0].data).toEqual({ status: "FAILED" })
  })

  it("keeps the ambiguous flag when the send error is ambiguous but the status write then fails", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([{ id: 1, personId: 1 }])
    ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValue(true)
    send.mockRejectedValue(new Error("timeout"))
    p.groupMessageRecipient.update.mockRejectedValue(new Error("db down"))
    await expect(deliverGroupMessage(1)).rejects.toThrow("db down")
    expect((alertOwnerEmailFailure as jest.Mock).mock.calls[0][2]).toBe(true)
  })

  it("aborts when the failure streak crosses the threshold mid-chunk, even if later sends in that chunk succeed", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ({ id: i, personId: i })))
    const fail = new Error("x")
    // chunk 1: SENT, FAILED, FAILED; chunk 2: FAILED, SENT, SENT (streak hits 3 then resets to 0)
    send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(fail).mockRejectedValueOnce(fail)
      .mockRejectedValueOnce(fail).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    const c = await deliverGroupMessage(1)
    expect(send).toHaveBeenCalledTimes(6)
    expect(c).toMatchObject({ sent: 3, failed: 3, aborted: true })
  })

  it("a person-lookup error in a later chunk still raises the pass alert, then rethrows", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4].map((i) => ({ id: i, personId: i })))
    send.mockRejectedValueOnce(new Error("connect refused")).mockResolvedValue(undefined)
    p.person.findMany.mockImplementationOnce(async (a: { where: { id: { in: number[] } } }) =>
      a.where.id.in.map((id) => ({ id, firstName: "Ann", email: "enc:a@example.com", emailConsent: true, archivedAt: null, groupMemberships: [{ id: 1 }] })))
    p.person.findMany.mockRejectedValueOnce(new Error("lookup down"))
    await expect(deliverGroupMessage(1)).rejects.toThrow("lookup down")
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
  })

  it("a DB error in one send lets its chunk siblings settle before the pass rethrows", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4].map((i) => ({ id: i, personId: i })))
    p.groupMessageRecipient.updateMany.mockImplementation(async (a: { where: { id: number } }) => {
      if (a.where.id === 1) throw new Error("db down")
      return { count: 1 }
    })
    let settled = 0
    send.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 5)); settled++ })
    await expect(deliverGroupMessage(1)).rejects.toThrow("db down")
    expect(settled).toBe(2) // siblings 2 and 3 finished before the rethrow
    expect(statuses()).toEqual(["SENT", "SENT"])
    expect(send).toHaveBeenCalledTimes(2) // the next chunk never starts
  })

  it("never has more than SEND_CONCURRENCY sends in flight", async () => {
    p.groupMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5, 6, 7].map((i) => ({ id: i, personId: i })))
    let live = 0
    let peak = 0
    send.mockImplementation(async () => {
      peak = Math.max(peak, ++live)
      await new Promise((r) => setTimeout(r, 5))
      live--
    })
    const c = await deliverGroupMessage(1)
    expect(c.sent).toBe(7)
    expect(peak).toBeLessThanOrEqual(SEND_CONCURRENCY)
    expect(peak).toBeGreaterThan(1)
  })

  it("no-ops for a missing message", async () => {
    p.groupMessage.findUnique.mockResolvedValue(null)
    expect(await deliverGroupMessage(9)).toEqual({ sent: 0, failed: 0, unknown: 0, inFlight: 0 })
  })
})

describe("runGroupMessageSweep", () => {
  it("drains each recent message with open recipients and sums the counts", async () => {
    p.groupMessage.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }])
    const r = await runGroupMessageSweep(new Date("2026-11-13T00:00:00Z"))
    expect(r).toEqual({ sent: 2, failed: 0, unknown: 0, inFlight: 0, messages: 2, closed: 2 })
  })

  it("a message whose delivery throws (e.g. undecryptable body) is skipped; later messages still drain", async () => {
    p.groupMessage.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }])
    p.groupMessage.findUnique.mockRejectedValueOnce(new Error("Decryption failed: unknown key id"))
    const r = await runGroupMessageSweep(new Date("2026-11-13T00:00:00Z"))
    expect(r.messages).toBe(1)
    expect(r.sent).toBe(1)
  })

  it("logs the closed count per sweep, and stays quiet when nothing closed", async () => {
    p.groupMessage.findMany.mockResolvedValue([])
    await runGroupMessageSweep(new Date("2026-11-13T00:00:00Z"))
    expect((logger.info as jest.Mock).mock.calls.some((c) => String(c[0]).includes("closed 2"))).toBe(true)
    jest.clearAllMocks()
    p.groupMessageRecipient.updateMany.mockResolvedValue({ count: 0 })
    await runGroupMessageSweep(new Date("2026-11-13T00:00:00Z"))
    expect(logger.info).not.toHaveBeenCalled()
  })

  it("past the retry window: never-claimed rows close as FAILED, stale claims as UNKNOWN", async () => {
    p.groupMessage.findMany.mockResolvedValue([])
    const now = new Date("2026-11-13T00:00:00Z")
    const message = { createdAt: { lt: new Date(now.getTime() - RETRY_WINDOW_MS) } }
    await runGroupMessageSweep(now)
    expect(p.groupMessageRecipient.updateMany).toHaveBeenCalledWith({
      where: { status: "PENDING", claimedAt: null, message },
      data: { status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS },
    })
    expect(p.groupMessageRecipient.updateMany).toHaveBeenCalledWith({
      where: { status: "PENDING", claimedAt: { lt: new Date(now.getTime() - GROUP_MESSAGE_LEASE_MS) }, message },
      data: { status: "UNKNOWN" },
    })
  })
})

describe("isRecipientRejection", () => {
  it("classifies per-recipient rejections, not outages", () => {
    expect(isRecipientRejection(Object.assign(new Error("x"), { code: "EENVELOPE" }))).toBe(true)
    expect(isRecipientRejection(Object.assign(new Error("x"), { command: "RCPT TO", responseCode: 550 }))).toBe(true)
    expect(isRecipientRejection(Object.assign(new Error("x"), { name: "ResendError", status: 422 }))).toBe(true)
    expect(isRecipientRejection(Object.assign(new Error("x"), { command: "RCPT TO", responseCode: 450 }))).toBe(false)
    expect(isRecipientRejection(Object.assign(new Error("x"), { code: "EENVELOPE", command: "RCPT TO", responseCode: 451 }))).toBe(false)
    expect(isRecipientRejection(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe(false)
    expect(isRecipientRejection(Object.assign(new Error("x"), { command: "AUTH", responseCode: 535 }))).toBe(false)
    expect(isRecipientRejection(null)).toBe(false)
  })
})
