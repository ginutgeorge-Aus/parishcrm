/** @jest-environment node */
jest.mock("@/lib/featureFlags")
jest.mock("@/auth", () => ({ auth: jest.fn(async () => ({ user: { id: "1", role: "ADMIN" } })) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    person: { findUnique: jest.fn(), findMany: jest.fn() },
    celebrationSend: { create: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({ decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")) }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(async () => {}), isAmbiguousDeliveryError: () => false }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(async () => {}) }))
jest.mock("@/lib/actions/settings", () => ({ getBirthdayTemplate: jest.fn(async () => ({ subject: "Hi {firstName}", body: "Happy birthday" })) }))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn(async () => ({ name: "Test Church", address: "", abn: "", email: "", website: "" })),
}))

import { sendBirthdayEmail, sendBirthdayEmailsBulk } from "@/lib/actions/birthday"
import { prisma } from "@/lib/prisma"
import { sendEmail } from "@/lib/email"

beforeEach(() => jest.clearAllMocks())

test("#1253: single birthday send to a no-greetings family is blocked before any claim or email", async () => {
  ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({
    id: 1, firstName: "Sam", email: "enc:sam@example.com", emailConsent: true, archivedAt: null, gender: "MALE",
    dateOfBirth: "enc:2000-06-15T00:00:00.000Z", family: { noGreetings: true },
  })
  expect(await sendBirthdayEmail(1)).toEqual({ error: expect.stringContaining("no greetings") })
  expect(prisma.celebrationSend.create).not.toHaveBeenCalled()
  expect(sendEmail).not.toHaveBeenCalled()
  // The block only works if the query actually loads the family flag.
  expect((prisma.person.findUnique as jest.Mock).mock.calls[0][0].select).toMatchObject({ family: { select: { noGreetings: true } } })
})

test("#1253: bulk birthday send only loads members of families that have not opted out", async () => {
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
  await sendBirthdayEmailsBulk()
  expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where).toMatchObject({ family: { noGreetings: false } })
})

test("#3475: single birthday send to a deceased member is blocked before any claim or email", async () => {
  ;(prisma.person.findUnique as jest.Mock).mockResolvedValue({
    id: 1, firstName: "Sam", email: "enc:sam@example.com", emailConsent: true, archivedAt: null, deceasedAt: new Date(), gender: "MALE",
    dateOfBirth: "enc:2000-06-15T00:00:00.000Z", family: { noGreetings: false },
  })
  expect(await sendBirthdayEmail(1)).toEqual({ error: expect.stringContaining("deceased") })
  expect(prisma.celebrationSend.create).not.toHaveBeenCalled()
  expect(sendEmail).not.toHaveBeenCalled()
  expect((prisma.person.findUnique as jest.Mock).mock.calls[0][0].select).toMatchObject({ deceasedAt: true })
})

test("#3475: bulk birthday send never loads deceased members", async () => {
  ;(prisma.person.findMany as jest.Mock).mockResolvedValue([])
  await sendBirthdayEmailsBulk()
  expect((prisma.person.findMany as jest.Mock).mock.calls[0][0].where).toMatchObject({ deceasedAt: null })
})
