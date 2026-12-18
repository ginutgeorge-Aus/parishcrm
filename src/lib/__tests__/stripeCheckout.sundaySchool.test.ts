/** @jest-environment node */
// A Sunday School fee session is routed to its own handler and never reaches the event/fundraiser paths.
jest.mock("@/lib/stripe", () => {
  const webhooks = { constructEvent: jest.fn() }
  return { getStripe: () => ({ webhooks, checkout: { sessions: { list: jest.fn() } } }), STRIPE_API_VERSION: "2026-11-18.endive" }
})
jest.mock("@/lib/prisma", () => ({ prisma: {
  checkoutSession: { findUnique: jest.fn(), updateMany: jest.fn() },
  stripeEvent: { create: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
} }))
jest.mock("@/lib/sundaySchoolCheckout", () => ({
  isSundaySchoolSession: jest.requireActual("@/lib/sundaySchoolCheckout").isSundaySchoolSession,
  completeSundaySchoolPayment: jest.fn().mockResolvedValue({ status: 200 }),
  failSundaySchoolPayment: jest.fn().mockResolvedValue({ status: 200 }),
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/notifications", () => ({ notifyStripeAlert: jest.fn() }))
jest.mock("@/lib/stripeWebhookAlert", () => ({ recordWebhookVerificationFailure: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))

import { handleStripeWebhook } from "@/lib/stripeCheckout"
const { prisma } = require("@/lib/prisma")
const { getStripe } = require("@/lib/stripe")
const { completeSundaySchoolPayment, failSundaySchoolPayment } = require("@/lib/sundaySchoolCheckout")
const constructEvent = getStripe().webhooks.constructEvent

beforeEach(() => {
  jest.clearAllMocks()
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_x"
  prisma.stripeEvent.create.mockResolvedValue({})
  prisma.stripeEvent.updateMany.mockResolvedValue({ count: 0 })
})

const ssSession = (extra: Record<string, unknown> = {}) => ({ id: "cs_ss", payment_status: "paid", metadata: { sundaySchoolRegistrationId: "41" }, ...extra })
const deliver = (type: string, object: unknown) => {
  constructEvent.mockReturnValue({ id: "evt_1", type, livemode: false, api_version: "2026-11-18.endive", data: { object } })
  return handleStripeWebhook("{}", "sig")
}

it("hands a paid completed session to the Sunday School handler and touches no event staging row", async () => {
  expect(await deliver("checkout.session.completed", ssSession())).toEqual({ status: 200 })
  expect(completeSundaySchoolPayment).toHaveBeenCalledTimes(1)
  expect(prisma.checkoutSession.findUnique).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
})

it("hands async_payment_succeeded to the Sunday School handler", async () => {
  await deliver("checkout.session.async_payment_succeeded", ssSession({ payment_status: "paid" }))
  expect(completeSundaySchoolPayment).toHaveBeenCalledTimes(1)
})

it("does not record an unpaid completed session (delayed method) and leaves event rows alone", async () => {
  expect(await deliver("checkout.session.completed", ssSession({ payment_status: "unpaid" }))).toEqual({ status: 200 })
  expect(completeSundaySchoolPayment).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
})

it("acks an expired Sunday School session without settling it or touching event rows", async () => {
  expect(await deliver("checkout.session.expired", ssSession())).toEqual({ status: 200 })
  expect(completeSundaySchoolPayment).not.toHaveBeenCalled()
  expect(failSundaySchoolPayment).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
})

it("defense in depth: routes async_payment_failed (never sent for card-only checkout today) to the failure handler and never marks it paid", async () => {
  const failed = ssSession({ payment_status: "unpaid" })
  expect(await deliver("checkout.session.async_payment_failed", failed)).toEqual({ status: 200 })
  expect(failSundaySchoolPayment).toHaveBeenCalledTimes(1)
  expect(failSundaySchoolPayment).toHaveBeenCalledWith(expect.objectContaining({ id: failed.id }))
  expect(completeSundaySchoolPayment).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
})

it("still sends a session without the metadata down the event path", async () => {
  prisma.checkoutSession.findUnique.mockResolvedValue(null)
  await deliver("checkout.session.completed", { id: "cs_evt", payment_status: "paid", metadata: { eventId: "3" } })
  expect(completeSundaySchoolPayment).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.findUnique).toHaveBeenCalled()
})
