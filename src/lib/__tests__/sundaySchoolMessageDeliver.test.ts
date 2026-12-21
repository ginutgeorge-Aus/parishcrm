/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: {
    sundaySchoolMessage: { findUnique: jest.fn(), findMany: jest.fn() },
    sundaySchoolMessageRecipient: { updateMany: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    person: { findUnique: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({ decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn(async () => ({ name: "Test Church" })) }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(), isAmbiguousDeliveryError: jest.fn(() => false), alertOwnerEmailFailure: jest.fn(async () => {}) }))

import { prisma } from "@/lib/prisma"
import { sendEmail, isAmbiguousDeliveryError, alertOwnerEmailFailure } from "@/lib/email"
import { MAX_DELIVERY_ATTEMPTS, GROUP_MESSAGE_LEASE_MS } from "@/lib/groupMessageDeliver"
import { claimSsRecipient, deliverSsMessage, runSsMessageSweep, __resetSsOwnerAlertThrottle } from "@/lib/sundaySchoolMessageDeliver"

const p = prisma as unknown as {
  sundaySchoolMessage: { findUnique: jest.Mock; findMany: jest.Mock }
  sundaySchoolMessageRecipient: { updateMany: jest.Mock; update: jest.Mock; findMany: jest.Mock }
  person: { findUnique: jest.Mock }
}
const send = sendEmail as jest.Mock
const updates = () => p.sundaySchoolMessageRecipient.update.mock.calls.map((c) => c[0].data)

beforeEach(() => {
  jest.clearAllMocks()
  __resetSsOwnerAlertThrottle()
  p.sundaySchoolMessage.findUnique.mockResolvedValue({ subject: "No class", body: "enc:See you next week", class: { name: "Year 3" } })
  p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([{ id: 11, personId: 1, status: "PENDING", claimedAt: null }])
  p.sundaySchoolMessageRecipient.updateMany.mockResolvedValue({ count: 1 })
  p.sundaySchoolMessageRecipient.update.mockResolvedValue({})
  p.person.findUnique.mockResolvedValue({ firstName: "Ann", email: "enc:ann@example.com", emailConsent: true, archivedAt: null, role: "HEAD" })
  send.mockResolvedValue(undefined)
  ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValue(false)
})

describe("claimSsRecipient", () => {
  it("closes a stale claim as UNKNOWN, then claims only queued PENDING or retryable FAILED", async () => {
    expect(await claimSsRecipient(5)).toBe(true)
    const stale = p.sundaySchoolMessageRecipient.updateMany.mock.calls[0][0]
    // Only a PENDING row whose lease has lapsed is closed: a fresh claim or a FAILED row must never match.
    expect(stale.where).toEqual({ id: 5, status: "PENDING", claimedAt: { lt: expect.any(Date) } })
    expect(stale.where.claimedAt.lt.getTime()).toBeLessThanOrEqual(Date.now() - GROUP_MESSAGE_LEASE_MS + 1000)
    expect(stale.data).toEqual({ status: "UNKNOWN" })
    const arg = p.sundaySchoolMessageRecipient.updateMany.mock.calls[1][0]
    expect(arg.where).toEqual({ id: 5, OR: [{ status: "FAILED", attempts: { lt: MAX_DELIVERY_ATTEMPTS } }, { status: "PENDING", claimedAt: null }] })
    expect(arg.data.attempts).toEqual({ increment: 1 })
  })

  it("loses when another pass holds the row", async () => {
    p.sundaySchoolMessageRecipient.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 })
    expect(await claimSsRecipient(5)).toBe(false)
  })
})

describe("deliverSsMessage", () => {
  it("sends greeting the parent, signs with class + church, records SENT", async () => {
    expect(await deliverSsMessage(7)).toEqual({ sent: 1, failed: 0, unknown: 0, inFlight: 0 })
    expect(send).toHaveBeenCalledWith("ann@example.com", "No class", expect.any(String), "Hello Ann,\n\nSee you next week\n\n—\nYear 3\nTest Church", undefined, { alertOwner: false, replyTo: undefined })
    expect(updates()).toEqual([{ status: "SENT" }])
  })

  it("sets reply-to, no owner alert, and an opt-out line when the church has a contact address", async () => {
    const { getChurchSettings } = jest.requireMock("@/lib/churchSettings") as { getChurchSettings: jest.Mock }
    getChurchSettings.mockResolvedValueOnce({ name: "Test Church", email: " office@example.org " })
    await deliverSsMessage(7)
    const [to, , , text, , opts] = send.mock.calls[0]
    expect(to).toBe("ann@example.com")
    expect(text).toContain("To stop these emails, reply to this message or write to office@example.org.")
    expect(opts).toEqual({ alertOwner: false, replyTo: "office@example.org" })
  })

  it("sends one individual email per parent: never another parent's address in the text or recipients", async () => {
    p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([1, 2].map((id) => ({ id, personId: id, status: "PENDING", claimedAt: null })))
    p.person.findUnique
      .mockResolvedValueOnce({ firstName: "Ann", email: "enc:ann@example.com", emailConsent: true, archivedAt: null, role: "HEAD" })
      .mockResolvedValueOnce({ firstName: "Bob", email: "enc:bob@example.com", emailConsent: true, archivedAt: null, role: "SPOUSE" })
    await deliverSsMessage(7)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls.map((c) => c[0])).toEqual(["ann@example.com", "bob@example.com"])
    expect(send.mock.calls[0][3]).not.toContain("bob@example.com")
    expect(send.mock.calls[1][3]).not.toContain("ann@example.com")
  })

  it("an undecryptable message body sends nothing, alerts the owner once and throws", async () => {
    const { decrypt } = jest.requireMock("@/lib/crypto") as { decrypt: jest.Mock }
    decrypt.mockImplementationOnce(() => { throw new Error("bad key") })
    await expect(deliverSsMessage(7)).rejects.toThrow("could not be decrypted")
    expect(send).not.toHaveBeenCalled()
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
    decrypt.mockImplementationOnce(() => { throw new Error("bad key") })
    await expect(deliverSsMessage(7)).rejects.toThrow()
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1) // throttled
  })

  it("clean send failure is retryable FAILED; ambiguous is terminal UNKNOWN", async () => {
    send.mockRejectedValueOnce(new Error("refused"))
    expect((await deliverSsMessage(7)).failed).toBe(1)
    expect(updates()).toEqual([{ status: "FAILED" }])
    jest.clearAllMocks()
    send.mockRejectedValueOnce(new Error("timeout"))
    ;(isAmbiguousDeliveryError as jest.Mock).mockReturnValue(true)
    expect((await deliverSsMessage(7)).unknown).toBe(1)
  })

  it.each([
    ["opted out", { emailConsent: false }],
    ["archived", { archivedAt: new Date() }],
    ["no longer a parent", { role: "CHILD" }],
    ["address gone", { email: null }],
  ])("a parent %s since queueing is closed as terminal FAILED without sending", async (_n, patch) => {
    p.person.findUnique.mockResolvedValue({ firstName: "Ann", email: "enc:ann@example.com", emailConsent: true, archivedAt: null, role: "HEAD", ...patch })
    await deliverSsMessage(7)
    expect(send).not.toHaveBeenCalled()
    expect(updates()).toEqual([{ status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS }])
  })

  it("SENT write failing after delivery marks UNKNOWN (never resent)", async () => {
    p.sundaySchoolMessageRecipient.update.mockRejectedValueOnce(new Error("db")).mockResolvedValue({})
    expect((await deliverSsMessage(7)).unknown).toBe(1)
    expect(updates()).toEqual([{ status: "SENT" }, { status: "UNKNOWN" }])
  })

  it("stops after 3 consecutive clean failures (SMTP down)", async () => {
    p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4].map((id) => ({ id, personId: id, status: "PENDING", claimedAt: null })))
    send.mockRejectedValue(new Error("down"))
    const c = await deliverSsMessage(7)
    expect(c.aborted).toBe(true)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it("decrypts an encrypted subject and still sends a legacy plaintext one as is", async () => {
    p.sundaySchoolMessage.findUnique.mockResolvedValue({ subject: "enc:No class", body: "enc:Hi", class: { name: "Year 3" } })
    await deliverSsMessage(7)
    expect(send.mock.calls[0][1]).toBe("No class")
    p.sundaySchoolMessage.findUnique.mockResolvedValue({ subject: "Plain old", body: "enc:Hi", class: { name: "Year 3" } })
    await deliverSsMessage(7)
    expect(send.mock.calls[1][1]).toBe("Plain old")
  })

  it("an undecryptable subject sends nothing", async () => {
    const { decrypt } = jest.requireMock("@/lib/crypto") as { decrypt: jest.Mock }
    decrypt.mockImplementationOnce((v: string) => v).mockImplementationOnce(() => { throw new Error("bad key") })
    await expect(deliverSsMessage(7)).rejects.toThrow("could not be decrypted")
    expect(send).not.toHaveBeenCalled()
  })

  it("orders open recipients fewest attempts first so passes rotate through the list", async () => {
    await deliverSsMessage(7)
    expect(p.sundaySchoolMessageRecipient.findMany.mock.calls[0][0].orderBy).toEqual([{ attempts: "asc" }, { id: "asc" }])
  })

  it("an aborted outage pass gives back the attempt the streak used", async () => {
    p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4].map((id) => ({ id, personId: id, status: "PENDING", claimedAt: null })))
    send.mockRejectedValue(new Error("down"))
    expect((await deliverSsMessage(7)).aborted).toBe(true)
    const refund = p.sundaySchoolMessageRecipient.updateMany.mock.calls.map((c) => c[0]).find((a) => a.data.attempts?.decrement)
    // Fenced to each failure's own claim: claimedAt is the timestamp that claim wrote.
    const claimTimes = p.sundaySchoolMessageRecipient.updateMany.mock.calls.map((c) => c[0]).filter((a) => a.data.attempts?.increment).map((a) => a.data.claimedAt)
    expect(refund).toEqual({
      where: { OR: [1, 2, 3].map((id, i) => ({ id, claimedAt: claimTimes[i], status: "FAILED", attempts: { gt: 0 } })) },
      data: { attempts: { decrement: 1 } },
    })
    expect(refund.where.OR.every((w: { claimedAt: unknown }) => w.claimedAt instanceof Date)).toBe(true)
  })

  it("sends one throttled owner summary per pass when any send failed, counts only", async () => {
    send.mockRejectedValueOnce(new Error("refused"))
    await deliverSsMessage(7)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
    const [summary, cause, ambiguous] = (alertOwnerEmailFailure as jest.Mock).mock.calls[0]
    expect(summary).toBe('Sunday School email "No class" (Year 3): 1 failed, 0 unknown')
    expect(cause).toBeInstanceOf(Error)
    expect(ambiguous).toBe(false)
    send.mockRejectedValueOnce(new Error("refused"))
    await deliverSsMessage(7)
    expect(alertOwnerEmailFailure).toHaveBeenCalledTimes(1)
  })

  it("no owner alert when every send succeeds or a parent is only skipped", async () => {
    await deliverSsMessage(7)
    expect(alertOwnerEmailFailure).not.toHaveBeenCalled()
  })

  it("a failing FAILED write is retried once so the row is not left PENDING", async () => {
    send.mockRejectedValueOnce(new Error("refused"))
    p.sundaySchoolMessageRecipient.update.mockRejectedValueOnce(new Error("db")).mockResolvedValue({})
    expect((await deliverSsMessage(7)).failed).toBe(1)
    expect(updates()).toEqual([{ status: "FAILED" }])
    // The retry is fenced to this pass's claim so it cannot overwrite a later pass's SENT.
    const claimedAt = p.sundaySchoolMessageRecipient.updateMany.mock.calls.map((c) => c[0]).find((a) => a.data.attempts?.increment).data.claimedAt
    const retry = p.sundaySchoolMessageRecipient.updateMany.mock.calls.map((c) => c[0]).find((a) => a.where.claimedAt === claimedAt && a.data.status === "FAILED")
    expect(retry).toEqual({ where: { id: 11, claimedAt }, data: { status: "FAILED" } })
  })

  it("passes the owner alert only a sanitized error category, never the SMTP response text", async () => {
    send.mockRejectedValueOnce(Object.assign(new Error("450 mailbox ann@example.com unavailable"), { code: "EENVELOPE", responseCode: 450 }))
    await deliverSsMessage(7)
    const [, cause] = (alertOwnerEmailFailure as jest.Mock).mock.calls[0]
    expect(cause.message).toBe("Send failed: EENVELOPE (SMTP 450)")
    expect(cause.message).not.toContain("ann@example.com")
  })

  it("keeps a Resend error's lower-case code and HTTP status in the owner alert", async () => {
    send.mockRejectedValueOnce(Object.assign(new Error("Resend API error 403 (validation_error)"), { name: "ResendError", code: "validation_error", status: 403 }))
    await deliverSsMessage(7)
    const [, cause] = (alertOwnerEmailFailure as jest.Mock).mock.calls[0]
    expect(cause.message).toBe("Send failed: validation_error (HTTP 403)")
  })

  it("permanently rejected addresses close terminal FAILED and never count toward the outage streak", async () => {
    const bad = Object.assign(new Error("no such user"), { command: "RCPT TO", responseCode: 550 })
    p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((id) => ({ id, personId: id, status: "PENDING", claimedAt: null })))
    send.mockRejectedValueOnce(bad).mockRejectedValueOnce(bad).mockRejectedValueOnce(bad).mockRejectedValueOnce(bad).mockResolvedValueOnce(undefined)
    const c = await deliverSsMessage(7)
    expect(c.aborted).toBeUndefined()
    expect(c).toMatchObject({ sent: 1, failed: 4 })
    expect(updates().slice(0, 4)).toEqual(Array(4).fill({ status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS }))
  })

  it("a rejected address resets the streak (server is reachable)", async () => {
    const bad = Object.assign(new Error("no such user"), { command: "RCPT TO", responseCode: 550 })
    p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([1, 2, 3, 4, 5].map((id) => ({ id, personId: id, status: "PENDING", claimedAt: null })))
    send.mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(bad)
      .mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down"))
    const c = await deliverSsMessage(7)
    expect(c.aborted).toBeUndefined()
    expect(send).toHaveBeenCalledTimes(5)
  })

  it("a failed recipient lookup releases the claim as retryable FAILED and sends nothing", async () => {
    p.person.findUnique.mockRejectedValueOnce(new Error("db down"))
    expect((await deliverSsMessage(7)).failed).toBe(1)
    expect(send).not.toHaveBeenCalled()
    expect(updates()).toEqual([{ status: "FAILED" }])
  })

  it("an undecryptable parent address is closed as terminal FAILED without sending", async () => {
    const { decrypt } = jest.requireMock("@/lib/crypto") as { decrypt: jest.Mock }
    decrypt.mockImplementationOnce((v: string) => v.replace(/^enc:/, "")) // message body
    decrypt.mockImplementationOnce((v: string) => v.replace(/^enc:/, "")) // message subject
    decrypt.mockImplementationOnce(() => { throw new Error("bad key") }) // address
    await deliverSsMessage(7)
    expect(send).not.toHaveBeenCalled()
    expect(updates()).toEqual([{ status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS }])
  })

  it("counts a lost claim as unknown when its lease is stale, inFlight when fresh", async () => {
    const stale = new Date(Date.now() - 24 * 60 * 60 * 1000)
    p.sundaySchoolMessageRecipient.findMany.mockResolvedValue([
      { id: 1, personId: 1, status: "PENDING", claimedAt: stale },
      { id: 2, personId: 2, status: "PENDING", claimedAt: new Date() },
    ])
    p.sundaySchoolMessageRecipient.updateMany.mockResolvedValue({ count: 0 })
    expect(await deliverSsMessage(7)).toEqual({ sent: 0, failed: 0, unknown: 1, inFlight: 1 })
    expect(send).not.toHaveBeenCalled()
  })

  it("missing message is a no-op", async () => {
    p.sundaySchoolMessage.findUnique.mockResolvedValue(null)
    expect(await deliverSsMessage(7)).toEqual({ sent: 0, failed: 0, unknown: 0, inFlight: 0 })
  })
})

describe("runSsMessageSweep", () => {
  it("drains recent messages with open recipients and sums the counts", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([{ id: 7 }, { id: 8 }])
    const now = new Date("2026-11-14T00:00:00Z")
    p.sundaySchoolMessageRecipient.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 })
    expect(await runSsMessageSweep(now)).toEqual({ sent: 2, failed: 0, unknown: 0, inFlight: 0, messages: 2, closed: 0 })
    expect(p.sundaySchoolMessage.findMany.mock.calls[0][0].where.createdAt).toEqual({ gte: new Date("2026-11-07T00:00:00Z") })
  })

  it("closes recipients of messages past the retry window: never-claimed -> FAILED, stale claim -> UNKNOWN", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([])
    p.sundaySchoolMessageRecipient.updateMany.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 1 })
    const now = new Date("2026-11-14T00:00:00Z")
    expect((await runSsMessageSweep(now)).closed).toBe(3)
    const [never, stale] = p.sundaySchoolMessageRecipient.updateMany.mock.calls.map((c) => c[0])
    const old = { createdAt: { lt: new Date("2026-11-07T00:00:00Z") } }
    expect(never).toEqual({ where: { status: "PENDING", claimedAt: null, message: old }, data: { status: "FAILED", attempts: MAX_DELIVERY_ATTEMPTS } })
    expect(stale.where).toMatchObject({ status: "PENDING", message: old })
    expect(stale.data).toEqual({ status: "UNKNOWN" })
  })

  it("one message that throws does not starve the later ones, but the sweep still reports failure", async () => {
    p.sundaySchoolMessage.findMany.mockResolvedValue([{ id: 7 }, { id: 8 }])
    p.sundaySchoolMessageRecipient.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 })
    p.sundaySchoolMessage.findUnique.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ subject: "S", body: "enc:B", class: { name: "Y3" } })
    await expect(runSsMessageSweep(new Date())).rejects.toThrow("1 message(s) failed")
    expect(send).toHaveBeenCalledTimes(1) // message 8 was still delivered
  })
})
