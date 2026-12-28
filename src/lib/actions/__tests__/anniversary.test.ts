jest.mock("@/lib/featureFlags")
jest.mock("@/auth", () => ({ auth: jest.fn(async () => ({ user: { id: "1", role: "ADMIN" } })) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    family: { findUnique: jest.fn(), findMany: jest.fn() },
    celebrationSend: { create: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({ decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")), safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/email", () => ({
  sendEmail: jest.fn(async () => {}),
  isAmbiguousDeliveryError: (e: unknown) =>
    typeof (e as { code?: string })?.code === "string" &&
    ["ETIMEDOUT", "ECONNRESET", "ESOCKET", "EPIPE"].includes((e as { code: string }).code),
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(async () => {}) }))
jest.mock("@/lib/actions/settings", () => ({ getAnniversaryTemplate: jest.fn(async () => ({ subject: "For {names}", body: "Bless {names}, {years} years." })) }))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn(async () => ({ name: "Test Church", address: "", abn: "", email: "", website: "" })),
}))

import { sendAnniversaryEmail, sendAnniversaryEmailsBulk } from "@/lib/actions/anniversary"
import { prisma } from "@/lib/prisma"
import { sendEmail } from "@/lib/email"
import { logAudit } from "@/lib/audit"

const create = prisma.celebrationSend.create as jest.Mock
const updateMany = prisma.celebrationSend.updateMany as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  create.mockResolvedValue({ id: 1 })
  updateMany.mockResolvedValue({ count: 0 })
})

test("sends to both consenting spouses, names both", async () => {
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
    id: 10, archivedAt: null, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
    people: [
      { id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
      { id: 2, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
    ],
  })
  const res = await sendAnniversaryEmail(10)
  expect(res).toHaveProperty("success")
  expect(sendEmail).toHaveBeenCalledTimes(2)
  expect((sendEmail as jest.Mock).mock.calls[0][3]).toContain("Bless Sam and Pat")
})

test("error when no spouse has a consented email", async () => {
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
    id: 11, archivedAt: null, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
    people: [
      { id: 3, firstName: "Sam", role: "HEAD", email: null, emailConsent: false },
      { id: 4, firstName: "Pat", role: "SPOUSE", email: null, emailConsent: false },
    ],
  })
  const res = await sendAnniversaryEmail(11)
  expect(res).toEqual({ error: expect.stringContaining("consented email") })
  expect(sendEmail).not.toHaveBeenCalled()
})

test("error on missing/archived family or no marriage date", async () => {
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue(null)
  expect(await sendAnniversaryEmail(99)).toEqual({ error: "Family not found" })
})

test(" already sent today (claim collision on every recipient) is reported, not silently re-sent", async () => {
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
    id: 10, archivedAt: null, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
    people: [
      { id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
      { id: 2, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
    ],
  })
  create.mockRejectedValue(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }))
  updateMany.mockResolvedValue({ count: 0 }) // no FAILED slot to reclaim — already SENT/PENDING
  const res = await sendAnniversaryEmail(10)
  expect(res).toEqual({ error: "Anniversary email already sent to Sam and Pat for this anniversary" })
  expect(sendEmail).not.toHaveBeenCalled()
})

test("AUD-5-48: a marriage date in the current year (0 years) is rejected, nothing sent", async () => {
  const { sydneyToday } = jest.requireActual("@/lib/dates") as typeof import("@/lib/dates")
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
    id: 12, archivedAt: null, marriageDate: sydneyToday(),
    people: [{ id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true }],
  })
  const res = await sendAnniversaryEmail(12)
  expect(res).toEqual({ error: expect.stringContaining("first wedding anniversary") })
  expect(sendEmail).not.toHaveBeenCalled()
})

test("AUD-5-49: single send refused when only one spouse is active, nothing sent", async () => {
  ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
    id: 13, archivedAt: null, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
    people: [{ id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true }],
  })
  const res = await sendAnniversaryEmail(13)
  expect(res).toEqual({ error: expect.stringContaining("both spouses") })
  expect(sendEmail).not.toHaveBeenCalled()
})

describe("sendAnniversaryEmailsBulk is due-today only", () => {
  const spouses = (id: number) => [
    { id: id * 10 + 1, firstName: "Sam", role: "HEAD", email: "enc:s@x.com", emailConsent: true },
    { id: id * 10 + 2, firstName: "Pat", role: "SPOUSE", email: "enc:p@x.com", emailConsent: true },
  ]
  const onDay = (offsetDays: number) => {
    const { sydneyToday } = jest.requireActual("@/lib/dates") as typeof import("@/lib/dates")
    const d = new Date(sydneyToday().getTime() + offsetDays * 86_400_000)
    return new Date(Date.UTC(d.getUTCFullYear() - 6, d.getUTCMonth(), d.getUTCDate()))
  }

  test("takes no window argument and logs the batch audit row with window 0", async () => {
    ;(prisma.family.findMany as jest.Mock).mockResolvedValue([])
    await sendAnniversaryEmailsBulk()
    expect(logAudit).toHaveBeenCalledWith(1, "ANNIVERSARY_EMAIL_BATCH_SENT", "Family", undefined, { window: 0, sent: 0, skipped: 0, failed: 0 })
  })

  test("emails today's couple, not one 3 days out, though inside the 7-day window", async () => {
    ;(prisma.family.findMany as jest.Mock).mockResolvedValue([
      { id: 1, name: "Today", marriageDate: onDay(0), people: spouses(1) },
      { id: 2, name: "Soon", marriageDate: onDay(3), people: spouses(2) },
    ])
    const res = await sendAnniversaryEmailsBulk()
    expect(res).toEqual({ sent: 2, skipped: 0, failed: 0, sentIds: [1] })
    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  test("AUD-5-49: a widowed family due today is not emailed", async () => {
    ;(prisma.family.findMany as jest.Mock).mockResolvedValue([
      { id: 3, name: "Widow", marriageDate: onDay(0), people: [spouses(3)[0]] },
    ])
    const res = await sendAnniversaryEmailsBulk()
    expect(res).toEqual({ sent: 0, skipped: 0, failed: 0, sentIds: [] })
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

test("AUD-5-48: an early single send claims the anniversary's own day, so the sweep on the day finds it sent", async () => {
  jest.useFakeTimers({ now: new Date("2026-06-01T00:00:00Z") })
  try {
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
      id: 10, archivedAt: null, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
      people: [
        { id: 1, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
        { id: 2, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
      ],
    })
    await sendAnniversaryEmail(10)
    expect(create.mock.calls.map((c) => c[0].data.sendDate)).toEqual(["2026-06-15", "2026-06-15"])
  } finally {
    jest.useRealTimers()
  }
})

describe("per-family no-greetings switch (#1253)", () => {
  test("single send is blocked and nothing is claimed or emailed", async () => {
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
      id: 12, archivedAt: null, noGreetings: true, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
      people: [
        { id: 5, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true },
        { id: 6, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true },
      ],
    })
    expect(await sendAnniversaryEmail(12)).toEqual({ error: expect.stringContaining("no greetings") })
    expect(create).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    // The block only works if the query actually loads the flag.
    expect((prisma.family.findUnique as jest.Mock).mock.calls[0][0].select).toMatchObject({ noGreetings: true })
  })

  test("bulk send only loads families that have not opted out", async () => {
    ;(prisma.family.findMany as jest.Mock).mockResolvedValue([])
    await sendAnniversaryEmailsBulk()
    expect((prisma.family.findMany as jest.Mock).mock.calls[0][0].where).toMatchObject({ noGreetings: false })
  })
})

describe("deceased spouse (#3475)", () => {
  test("single send is blocked and nothing is claimed or emailed", async () => {
    ;(prisma.family.findUnique as jest.Mock).mockResolvedValue({
      id: 12, archivedAt: null, noGreetings: false, marriageDate: new Date("2020-06-15T00:00:00.000Z"),
      people: [
        { id: 5, firstName: "Sam", role: "HEAD", email: "enc:sam@x.com", emailConsent: true, deceasedAt: null },
        { id: 6, firstName: "Pat", role: "SPOUSE", email: "enc:pat@x.com", emailConsent: true, deceasedAt: new Date() },
      ],
    })
    expect(await sendAnniversaryEmail(12)).toEqual({ error: expect.stringContaining("deceased") })
    expect(create).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect((prisma.family.findUnique as jest.Mock).mock.calls.at(-1)?.[0].select.people.select).toMatchObject({ deceasedAt: true })
  })

  test("bulk send excludes couples with a deceased spouse", async () => {
    ;(prisma.family.findMany as jest.Mock).mockResolvedValue([])
    await sendAnniversaryEmailsBulk()
    expect((prisma.family.findMany as jest.Mock).mock.calls.at(-1)?.[0].where).toMatchObject({
      NOT: { people: { some: { deceasedAt: { not: null } } } },
    })
  })
})
