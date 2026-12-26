/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({
  prisma: {
    person: { findMany: jest.fn(async () => []), count: jest.fn(async () => 1) },
    family: { findMany: jest.fn(async () => []), count: jest.fn(async () => 1) },
    celebrationSend: { create: jest.fn(), updateMany: jest.fn(), update: jest.fn(), findUnique: jest.fn(), deleteMany: jest.fn() },
  },
}))
jest.mock("@/lib/email", () => ({
  sendEmail: jest.fn(async () => {}),
  // Mirror the real classifier (email.ts): post-submission socket errors are ambiguous.
  isAmbiguousDeliveryError: (e: unknown) =>
    typeof (e as { code?: string })?.code === "string" &&
    ["ETIMEDOUT", "ECONNRESET", "ESOCKET", "EPIPE"].includes((e as { code: string }).code),
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(async () => {}) }))
jest.mock("@/lib/crypto", () => ({ decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/celebrationSettings", () => ({
  readAutoEmailFlags: jest.fn(async () => ({ birthday: false, anniversary: false })),
  readBirthdayTemplate: jest.fn(async () => ({ subject: "Birthday {firstName}", body: "Bless {firstName}, guide {them}." })),
  readAnniversaryTemplate: jest.fn(async () => ({ subject: "Anniversary {names}", body: "Bless {names}, {years} years." })),
}))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn(async () => ({ name: "Test Church", address: "", abn: "", email: "", website: "" })),
}))

import { sendDueCelebrations, runCelebrationSweep } from "@/lib/celebrationSweep"
import { prisma } from "@/lib/prisma"
import { sendEmail } from "@/lib/email"
import { logAudit } from "@/lib/audit"
import { readAutoEmailFlags } from "@/lib/celebrationSettings"
import { logger } from "@/lib/logger"
import { DeliveryStatus } from "@/lib/generated/prisma/enums"

const NOW = new Date("2026-06-15T02:00:00.000Z") // Sydney 2026-06-15 (UTC+10)
const flags = readAutoEmailFlags as jest.Mock
const create = prisma.celebrationSend.create as jest.Mock
const updateMany = prisma.celebrationSend.updateMany as jest.Mock
const update = prisma.celebrationSend.update as jest.Mock

function p2002() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env.CRON_SECRET = "s3cret"
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.family.findMany as jest.Mock).mockResolvedValue([])
  flags.mockResolvedValue({ birthday: false, anniversary: false })
  create.mockResolvedValue({ id: 1 })
  updateMany.mockResolvedValue({ count: 0 })
  update.mockResolvedValue({})
  ;(prisma.person.count as jest.Mock).mockResolvedValue(1)
  ;(prisma.family.count as jest.Mock).mockResolvedValue(1)
})

test("503 when CRON_SECRET unset", async () => {
  delete process.env.CRON_SECRET
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.status).toBe(503)
  expect(sendEmail).not.toHaveBeenCalled()
})

test("401 on bad bearer", async () => {
  const res = await sendDueCelebrations("Bearer wrong", NOW)
  expect(res.status).toBe(401)
  expect(sendEmail).not.toHaveBeenCalled()
})

test("logs a loud error when every due birthday send fails — SMTP-outage signal, no silent failure", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error("SMTP down"))
  const errSpy = jest.spyOn(logger, "error").mockImplementation(() => {})

  const res = await sendDueCelebrations("Bearer s3cret", NOW)

  expect(res.body).toMatchObject({ birthdays: { sent: 0, failed: 1 } })
  expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/birthday.*fail/i))
  // The failed send resolves the claim to FAILED (retryable next run), not left PENDING forever.
  expect(update).toHaveBeenCalledWith({
    where: { personId_action_sendDate: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-15" } },
    data: { status: "FAILED" },
  })
  errSpy.mockRestore()
})

test("both toggles off ⇒ no queries beyond the flag read", async () => {
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.status).toBe(200)
  const zero = { sent: 0, skipped: 0, failed: 0 }
  expect(res.body).toEqual({ birthdays: zero, anniversaries: zero, catchUp: { birthdays: zero, anniversaries: zero } })
  expect(prisma.person.findMany).not.toHaveBeenCalled()
  expect(prisma.family.findMany).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

test("sends today's birthday, consent-gated, with gendered pronoun — claims BEFORE sending", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
    { id: 2, firstName: "No", lastName: "Consent", dateOfBirth: "1990-06-15T00:00:00.000Z", email: "enc:no@x.com", emailConsent: false, gender: "FEMALE", family: { name: "Fam" } },
  ])
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.body).toMatchObject({ birthdays: { sent: 1, skipped: 1, failed: 0 } })
  expect(sendEmail).toHaveBeenCalledTimes(1)
  expect((sendEmail as jest.Mock).mock.calls[0][3]).toContain("guide him") // MALE → him
  expect(logAudit).toHaveBeenCalledWith(null, "BIRTHDAY_EMAIL_SENT", "Person", 1)
  // Claim created before the send, resolved to SENT after.
  expect(create).toHaveBeenCalledWith({
    data: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-15", status: "PENDING" },
  })
  const createOrder = create.mock.invocationCallOrder[0]
  const sendOrder = (sendEmail as jest.Mock).mock.invocationCallOrder[0]
  expect(createOrder).toBeLessThan(sendOrder)
  expect(update).toHaveBeenCalledWith({
    where: { personId_action_sendDate: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-15" } },
    data: { status: "SENT" },
  })
})

test(" an ambiguous post-submission send error resolves to UNKNOWN (terminal), never a retryable FAILED", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  // ESOCKET after DATA: the mail may already be delivered — retrying would double-send.
  ;(sendEmail as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("socket hang up"), { code: "ESOCKET" }))

  await sendDueCelebrations("Bearer s3cret", NOW)

  expect(update).toHaveBeenCalledWith({
    where: { personId_action_sendDate: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-15" } },
    data: { status: "UNKNOWN" },
  })
  expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "FAILED" } }))
})

test(" a delivered send whose SENT write fails is marked UNKNOWN (not left reclaimable), and logs loudly", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  // sendEmail succeeds (default mock), but persisting SENT fails; the fallback UNKNOWN write succeeds.
  update.mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce({})
  const errSpy = jest.spyOn(logger, "error").mockImplementation(() => {})

  const res = await sendDueCelebrations("Bearer s3cret", NOW)

  // Delivered — counted as sent, and audited.
  expect(res.body).toMatchObject({ birthdays: { sent: 1 } })
  expect(logAudit).toHaveBeenCalledWith(null, "BIRTHDAY_EMAIL_SENT", "Person", 1)
  // First tried SENT, then fell back to terminal UNKNOWN so a later stale-lease reclaim can't resend.
  expect(update).toHaveBeenNthCalledWith(1, {
    where: { personId_action_sendDate: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-15" } },
    data: { status: "SENT" },
  })
  expect(update).toHaveBeenNthCalledWith(2, {
    where: { personId_action_sendDate: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-15" } },
    data: { status: "UNKNOWN" },
  })
  expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/deliver|SENT|UNKNOWN/i))
  errSpy.mockRestore()
})

test("sends today's anniversary to both spouses, names both", async () => {
  flags.mockResolvedValue({ birthday: false, anniversary: true })
  ;(prisma.family.findMany as jest.Mock).mockResolvedValue([
    {
      id: 10, name: "Fam", marriageDate: new Date("2020-06-15T00:00:00.000Z"),
      people: [
        { id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
        { id: 2, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
      ],
    },
  ])
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.body).toMatchObject({ anniversaries: { sent: 2, skipped: 0, failed: 0 } })
  expect((sendEmail as jest.Mock).mock.calls[0][3]).toContain("Bless Sam and Pat, 6 years")
  expect(logAudit).toHaveBeenCalledWith(null, "ANNIVERSARY_EMAIL_SENT", "Person", 1)
})

test("dedupe: a claim collision (P2002) on an already-SENT slot is skipped, not re-sent", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  // Simulates another invocation (cron re-run, or manual send) already having
  // claimed/resolved today's slot: the create() collides, and the reclaim
  // (which only matches a FAILED row) finds nothing to take over.
  create.mockRejectedValueOnce(p2002())
  updateMany.mockResolvedValueOnce({ count: 0 })
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.body).toMatchObject({ birthdays: { sent: 0, skipped: 1, failed: 0 } })
  expect(sendEmail).not.toHaveBeenCalled()
})

test(" a claim collision on a previously-FAILED slot is reclaimed and resent", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  create.mockRejectedValueOnce(p2002())
  updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }) // no stale PENDING; reclaimed a FAILED row
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.body).toMatchObject({ birthdays: { sent: 1, skipped: 0, failed: 0 } })
  expect(sendEmail).toHaveBeenCalledTimes(1)
})

test(" two overlapping invocations racing the same person: only the create() winner sends", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  const person = { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } }
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([person])

  // Invocation A: create() succeeds — it sends.
  create.mockResolvedValueOnce({ id: 1 })
  const runA = await sendDueCelebrations("Bearer s3cret", NOW)

  // Invocation B (racing overlap): create() collides (A already holds/resolved
  // the slot); the reclaim only matches a FAILED row, which doesn't exist yet
  // since A's send hasn't failed — B must not send.
  create.mockRejectedValueOnce(p2002())
  updateMany.mockResolvedValueOnce({ count: 0 })
  const runB = await sendDueCelebrations("Bearer s3cret", NOW)

  expect(runA.body).toMatchObject({ birthdays: { sent: 1 } })
  expect(runB.body).toMatchObject({ birthdays: { sent: 0, skipped: 1 } })
  expect(sendEmail).toHaveBeenCalledTimes(1)
})

test("runCelebrationSweep runs without CRON_SECRET or an Authorization header (in-app scheduler entry)", async () => {
  delete process.env.CRON_SECRET
  const body = await runCelebrationSweep(NOW)
  expect(body).toHaveProperty("birthdays")
  expect(body).toHaveProperty("anniversaries")
})

test("reports a slot held by another in-flight invocation as inFlight, not skipped, so the scheduler retries", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  create.mockRejectedValue(p2002())
  updateMany.mockResolvedValue({ count: 0 })
  ;(prisma.celebrationSend.findUnique as jest.Mock).mockResolvedValue({ status: "PENDING" })
  const body = await runCelebrationSweep(NOW)
  expect(body).toMatchObject({ birthdays: { sent: 0, skipped: 0, failed: 0, inFlight: 1 } })
  expect(sendEmail).not.toHaveBeenCalled()
})

test("a slot another invocation just marked FAILED is retried too (inFlight), not skipped", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  create.mockRejectedValue(p2002())
  updateMany.mockResolvedValue({ count: 0 })
  ;(prisma.celebrationSend.findUnique as jest.Mock).mockResolvedValue({ status: "FAILED" })
  expect(await runCelebrationSweep(NOW)).toMatchObject({ birthdays: { inFlight: 1, skipped: 0 } })
})

test("an already-SENT slot is still a plain skip", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  create.mockRejectedValue(p2002())
  updateMany.mockResolvedValue({ count: 0 })
  ;(prisma.celebrationSend.findUnique as jest.Mock).mockResolvedValue({ status: "SENT" })
  const body = await runCelebrationSweep(NOW)
  expect(body).toMatchObject({ birthdays: { sent: 0, skipped: 1, failed: 0 }, anniversaries: { sent: 0, skipped: 0, failed: 0 } })
  expect(body.birthdays).not.toHaveProperty("inFlight")
})

describe("one-day catch-up (AUD-6-09)", () => {
  const SAM_YESTERDAY = { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-14T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } }
  const findUnique = prisma.celebrationSend.findUnique as jest.Mock
  const slot = (personId: number, sendDate: string, action = "BIRTHDAY_EMAIL_SENT") =>
    ({ where: { personId_action_sendDate: { personId, action, sendDate } }, select: { status: true } })

  test("sends yesterday's unsent birthday under yesterday's slot", async () => {
    flags.mockResolvedValue({ birthday: true, anniversary: false })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([SAM_YESTERDAY])
    findUnique.mockResolvedValue(null) // no slot today
    const body = await runCelebrationSweep(NOW)
    expect(body).toMatchObject({ birthdays: { sent: 0 }, catchUp: { birthdays: { sent: 1, skipped: 0, failed: 0 } } })
    expect(findUnique).toHaveBeenCalledWith(slot(1, "2026-06-15"))
    expect(create).toHaveBeenCalledWith({ data: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-06-14", status: "PENDING" } })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(logAudit).toHaveBeenCalledWith(null, "BIRTHDAY_EMAIL_BATCH_SENT", "Person", undefined, { window: 0, catchUpFor: "2026-06-14", sent: 1, skipped: 0, failed: 0 })
  })

  test("never resends a slot yesterday already sent (claim collision on a SENT slot)", async () => {
    flags.mockResolvedValue({ birthday: true, anniversary: false })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([SAM_YESTERDAY])
    findUnique.mockImplementation(async (a: { where: { personId_action_sendDate: { sendDate: string } } }) =>
      a.where.personId_action_sendDate.sendDate === "2026-06-14" ? { status: "SENT" } : null)
    create.mockRejectedValue(p2002())
    updateMany.mockResolvedValue({ count: 0 }) // SENT is not reclaimable
    const body = await runCelebrationSweep(NOW)
    expect(body).toMatchObject({ catchUp: { birthdays: { sent: 0, skipped: 1, failed: 0 } } })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test("retries a slot that failed yesterday (3 failed attempts)", async () => {
    flags.mockResolvedValue({ birthday: true, anniversary: false })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([SAM_YESTERDAY])
    findUnique.mockResolvedValue(null)
    create.mockRejectedValue(p2002())
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }) // no stale PENDING; FAILED slot reclaimed
    const body = await runCelebrationSweep(NOW)
    expect(body).toMatchObject({ catchUp: { birthdays: { sent: 1 } } })
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ personId: 1, sendDate: "2026-06-14" })
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  test("skips a recipient already sent today (manual send) — no claim, no email", async () => {
    flags.mockResolvedValue({ birthday: true, anniversary: false })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([SAM_YESTERDAY])
    findUnique.mockResolvedValue({ status: "SENT" })
    const body = await runCelebrationSweep(NOW)
    expect(body).toMatchObject({ catchUp: { birthdays: { sent: 0, skipped: 1 } } })
    expect(create).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test("a today's slot that FAILED does not block the catch-up", async () => {
    flags.mockResolvedValue({ birthday: true, anniversary: false })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([SAM_YESTERDAY])
    findUnique.mockResolvedValue({ status: "FAILED" })
    const body = await runCelebrationSweep(NOW)
    expect(body).toMatchObject({ catchUp: { birthdays: { sent: 1 } } })
  })

  test("sends yesterday's anniversary with yesterday's years, skipping a spouse already sent today", async () => {
    flags.mockResolvedValue({ birthday: false, anniversary: true })
    ;(prisma.family.findMany as jest.Mock).mockResolvedValue([
      {
        id: 10, name: "Fam", marriageDate: new Date("2020-06-14T00:00:00.000Z"),
        people: [
          { id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
          { id: 2, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
        ],
      },
    ])
    findUnique.mockImplementation(async (a: { where: { personId_action_sendDate: { personId: number } } }) =>
      a.where.personId_action_sendDate.personId === 2 ? { status: "SENT" } : null)
    const body = await runCelebrationSweep(NOW)
    expect(body).toMatchObject({ anniversaries: { sent: 0 }, catchUp: { anniversaries: { sent: 1, skipped: 1, failed: 0 } } })
    expect(findUnique).toHaveBeenCalledWith(slot(2, "2026-06-15", "ANNIVERSARY_EMAIL_SENT"))
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect((sendEmail as jest.Mock).mock.calls[0][3]).toContain("6 years")
    expect(create).toHaveBeenCalledWith({ data: { personId: 1, action: "ANNIVERSARY_EMAIL_SENT", sendDate: "2026-06-14", status: "PENDING" } })
  })

  test("across a DST change the catch-up still targets the previous Sydney calendar day", async () => {
    // 2026-10-05 07:30 AEDT (UTC+11), the day after DST starts on 2026-10-04.
    flags.mockResolvedValue({ birthday: true, anniversary: false })
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([{ ...SAM_YESTERDAY, dateOfBirth: "2000-10-04T00:00:00.000Z" }])
    findUnique.mockResolvedValue(null)
    const body = await runCelebrationSweep(new Date("2026-10-04T20:30:00.000Z"))
    expect(body).toMatchObject({ catchUp: { birthdays: { sent: 1 } } })
    expect(create).toHaveBeenCalledWith({ data: { personId: 1, action: "BIRTHDAY_EMAIL_SENT", sendDate: "2026-10-04", status: "PENDING" } })
  })
})

test("writes no batch audit row when nothing was sent or failed (AUD-6-18)", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: true })
  await sendDueCelebrations("Bearer s3cret", NOW)
  const actions = (logAudit as jest.Mock).mock.calls.map((c) => c[1])
  expect(actions).not.toContain("BIRTHDAY_EMAIL_BATCH_SENT")
  expect(actions).not.toContain("ANNIVERSARY_EMAIL_BATCH_SENT")
})

test("AUD-5-50: the sweep prunes send-log rows older than 7 Sydney days, and still runs if the prune fails", async () => {
  const deleteMany = prisma.celebrationSend.deleteMany as jest.Mock
  deleteMany.mockResolvedValueOnce({ count: 3 })
  await runCelebrationSweep(NOW)
  // Normal rows go after 7 Sydney days; UNKNOWN rows (may mean mail is out) after 90.
  expect(deleteMany).toHaveBeenCalledWith({
    where: {
      OR: [
        { sendDate: { lt: "2026-06-08" }, status: { not: DeliveryStatus.UNKNOWN } },
        { sendDate: { lt: "2026-03-17" }, status: DeliveryStatus.UNKNOWN },
      ],
    },
  })

  deleteMany.mockRejectedValueOnce(new Error("db down"))
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  const errSpy = jest.spyOn(logger, "error").mockImplementation(() => {})
  try {
    ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
      { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
    ])
    const body = await runCelebrationSweep(NOW)
    expect(errSpy).toHaveBeenCalledWith("[celebration] send-log cleanup failed: db down")
    expect(body).toMatchObject({ birthdays: { sent: 1, skipped: 0, failed: 0 } })
  } finally {
    errSpy.mockRestore()
  }
})

test("#1253: the sweep never loads members or couples of a no-greetings family", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: true })
  await sendDueCelebrations("Bearer s3cret", NOW)
  // The sweep queries again for catch-up, so every call must carry the filter.
  const personCalls = (prisma.person.findMany as jest.Mock).mock.calls
  const familyCalls = (prisma.family.findMany as jest.Mock).mock.calls
  expect(personCalls.length).toBeGreaterThan(0)
  expect(familyCalls.length).toBeGreaterThan(0)
  for (const c of personCalls) expect(c[0].where).toMatchObject({ family: { noGreetings: false } })
  for (const c of familyCalls) expect(c[0].where).toMatchObject({ noGreetings: false })
})

test("#3475: the sweep never loads deceased members or couples with a deceased spouse", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: true })
  await sendDueCelebrations("Bearer s3cret", NOW)
  const personCalls = (prisma.person.findMany as jest.Mock).mock.calls
  const familyCalls = (prisma.family.findMany as jest.Mock).mock.calls
  expect(personCalls.length).toBeGreaterThan(0)
  expect(familyCalls.length).toBeGreaterThan(0)
  for (const c of personCalls) expect(c[0].where).toMatchObject({ deceasedAt: null })
  for (const c of familyCalls) expect(c[0].where).toMatchObject({ NOT: { people: { some: { deceasedAt: { not: null } } } } })
})

test("#3475: a person marked deceased after the batch loaded is skipped, not emailed", async () => {
  flags.mockResolvedValue({ birthday: true, anniversary: false })
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([
    { id: 1, firstName: "Sam", lastName: "X", dateOfBirth: "2000-06-15T00:00:00.000Z", email: "enc:sam@x.com", emailConsent: true, gender: "MALE", family: { name: "Fam" } },
  ])
  ;(prisma.person.count as jest.Mock).mockResolvedValue(0)
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.body).toMatchObject({ birthdays: { sent: 0, skipped: 1, failed: 0 } })
  expect(sendEmail).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

test("#3475: a spouse marked deceased after the batch loaded skips the whole couple", async () => {
  flags.mockResolvedValue({ birthday: false, anniversary: true })
  ;(prisma.family.findMany as jest.Mock).mockResolvedValue([
    {
      id: 10, name: "Fam", marriageDate: new Date("2020-06-15T00:00:00.000Z"),
      people: [
        { id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
        { id: 2, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
      ],
    },
  ])
  ;(prisma.family.count as jest.Mock).mockResolvedValue(0)
  const res = await sendDueCelebrations("Bearer s3cret", NOW)
  expect(res.body).toMatchObject({ anniversaries: { sent: 0, skipped: 2, failed: 0 } })
  expect(sendEmail).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})
