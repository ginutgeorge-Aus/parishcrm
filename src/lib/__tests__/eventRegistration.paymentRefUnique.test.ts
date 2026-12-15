// AUD-6-11: Registration.paymentRef is unique in the database. A second insert for the same
// PaymentIntent (P2002) must come back as a duplicate of the booking that already holds it,
// never as an error that sends the Stripe webhook into a retry loop.

jest.mock("@/lib/prisma", () => ({
  prisma: {
    registration: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}))
jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => `enc:${v}`) }))
jest.mock("@/lib/dbRateLimit", () => ({
  dbRateLimit: jest.fn(() => Promise.resolve(true)),
  dbRateLimitCharge: jest.fn(async () => ({ allowed: true, windowResetAt: null })),
}))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true), rateLimitRefund: jest.fn() }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn(async () => ({ name: "Test Church" })) }))
jest.mock("@/lib/email", () => ({ sendRegistrationConfirmationEmail: jest.fn(() => Promise.resolve()) }))
jest.mock("@/lib/ics", () => ({ buildIcs: jest.fn(() => ""), googleCalendarUrl: jest.fn(() => "") }))
jest.mock("@/lib/generated/prisma/client", () => ({
  Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } },
}))

import { persistRegistration } from "@/lib/eventRegistrationPersist"
import type { EventWithTickets, PricedRegistration } from "@/lib/eventRegistrationPricing"
import { prisma } from "@/lib/prisma"
import { sendRegistrationConfirmationEmail } from "@/lib/email"

const $transaction = prisma.$transaction as jest.Mock
const findUnique = prisma.registration.findUnique as jest.Mock

const event = { id: 1, slug: "fete", title: "Fete", ticketTypes: [], customQuestions: [] } as unknown as EventWithTickets
const priced = {
  firstName: "Jane", lastName: "Doe", email: "jane@example.com", emailHash: "h",
  items: [], totalAmount: 20, waivedCount: 0, capacityChecks: [],
} as unknown as PricedRegistration

beforeEach(() => jest.clearAllMocks())

it("returns the existing booking as a duplicate when the PaymentIntent is already on a registration", async () => {
  $transaction.mockRejectedValue({ code: "P2002" })
  findUnique.mockResolvedValue({ publicToken: "REG-HOLDER" })

  const result = await persistRegistration(event, priced, { paymentStatus: "PAID", paymentRef: "pi_1" })

  expect(result).toEqual({ ok: true, ref: "REG-HOLDER", duplicate: true })
  expect(findUnique).toHaveBeenCalledWith({ where: { paymentRef: "pi_1" }, select: { publicToken: true } })
  expect(sendRegistrationConfirmationEmail).not.toHaveBeenCalled()
})

it("rethrows a unique violation that is not about a held paymentRef", async () => {
  $transaction.mockRejectedValue({ code: "P2002" })
  findUnique.mockResolvedValue(null)

  await expect(persistRegistration(event, priced, { paymentStatus: "PAID", paymentRef: "pi_2" })).rejects.toEqual({ code: "P2002" })
})

it("does not look up a paymentRef for a bank-transfer registration", async () => {
  $transaction.mockRejectedValue({ code: "P2002" })

  await expect(persistRegistration(event, priced, { paymentStatus: "PENDING" })).rejects.toEqual({ code: "P2002" })
  expect(findUnique).not.toHaveBeenCalled()
})
