/** @jest-environment node */
// StMarkCRM#3331 PR 3 (i): handleStripeWebhook against the REAL Stripe
// signature check (no mocked constructEvent). stripeCheckout.webhook.test.ts
// fakes constructEvent, so a broken verification call would never be caught.
// An unhandled event type is used so a verified delivery returns 200 with no
// DB work; only the signature gate is under test.
import { handleStripeWebhook } from "@/lib/stripeCheckout"
import { getStripe } from "@/lib/stripe"

jest.mock("@/lib/prisma", () => ({ prisma: {} }))
jest.mock("@/lib/eventRegistrationPersist", () => ({ persistRegistration: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/notifications", () => ({ notifyStripeAlert: jest.fn() }))
jest.mock("@/lib/stripeWebhookAlert", () => ({ recordWebhookVerificationFailure: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))

const SECRET = "whsec_test_signature_secret"
const payload = JSON.stringify({ id: "evt_sig_1", object: "event", type: "customer.created", data: { object: {} } })

/**
 * Signs a payload with the real Stripe SDK helper.
 * @param body payload to sign
 * @param timestamp optional unix-seconds timestamp (defaults to now)
 */
function sign(body: string, timestamp?: number): string {
  return getStripe().webhooks.generateTestHeaderString({ payload: body, secret: SECRET, timestamp })
}

beforeEach(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy"
  process.env.STRIPE_WEBHOOK_SECRET = SECRET
})

it("accepts a validly signed payload", async () => {
  expect((await handleStripeWebhook(payload, sign(payload))).status).toBe(200)
})

it("rejects a body tampered after signing", async () => {
  const header = sign(payload)
  expect((await handleStripeWebhook(payload.replace("evt_sig_1", "evt_sig_2"), header)).status).toBe(400)
})

it("rejects a payload signed with a different secret", async () => {
  const header = getStripe().webhooks.generateTestHeaderString({ payload, secret: "whsec_other" })
  expect((await handleStripeWebhook(payload, header)).status).toBe(400)
})

it("rejects a stale timestamp (replay outside the tolerance window)", async () => {
  const old = Math.floor(Date.now() / 1000) - 3600
  expect((await handleStripeWebhook(payload, sign(payload, old))).status).toBe(400)
})
