/** @jest-environment node */

// startEventCheckout's other security gates (Stripe-not-configured, rate-limit,
// unpublished/past event, online-payment-disabled, free-event) are already
// covered by src/lib/__tests__/eventCheckout.test.ts ( review). The one
// guard missing there is the trusted-base-URL config check (line ~68 of
// src/lib/actions/eventCheckout.ts) — it only bites when NODE_ENV=production
// and neither AUTH_URL nor APP_URL is set, so it needs its own env setup.
// Mock style mirrors that file.

jest.mock("@/lib/featureFlags")
jest.mock("next/headers", () => ({
  headers: jest.fn(),
}))
jest.mock("@/lib/stripe", () => ({
  stripeConfigured: jest.fn(),
}))
jest.mock("@/lib/rateLimit", () => ({
  rateLimit: jest.fn(),
}))
jest.mock("@/lib/eventRegistrationPricing", () => ({
  fetchEventWithTickets: jest.fn(),
  validateAndPriceRegistration: jest.fn(),
}))
jest.mock("@/lib/prisma", () => ({ prisma: {} }))
jest.mock("@/lib/formNonce", () => ({
  spendFormNonce: jest.fn(),
  releaseFormNonce: jest.fn(),
  purgeExpiredFormNonces: jest.fn(),
}))
jest.mock("@/lib/stripeCheckout", () => ({
  createEventCheckoutSession: jest.fn(),
  leftNoPayableSession: jest.fn(() => false),
}))

import { startEventCheckout } from "../eventCheckout"
import { headers } from "next/headers"
import { stripeConfigured } from "@/lib/stripe"
import { rateLimit } from "@/lib/rateLimit"
import { fetchEventWithTickets, validateAndPriceRegistration } from "@/lib/eventRegistrationPricing"
import { createEventCheckoutSession, leftNoPayableSession } from "@/lib/stripeCheckout"
import { spendFormNonce, releaseFormNonce, purgeExpiredFormNonces } from "@/lib/formNonce"

const headersMock = headers as jest.Mock
const stripeConfiguredMock = stripeConfigured as jest.Mock
const rateLimitMock = rateLimit as jest.Mock
const fetchEventMock = fetchEventWithTickets as jest.Mock
const validateMock = validateAndPriceRegistration as jest.Mock
const createCheckoutMock = createEventCheckoutSession as jest.Mock

function makeHeaders(map: Record<string, string> = {}) {
  return { get: (k: string) => map[k] ?? null }
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    slug: "fete",
    title: "Spring Fete",
    isPublished: true,
    date: null,
    endDate: null,
    onlinePaymentEnabled: true,
    ...overrides,
  }
}

const rawBody = { firstName: "Jane", lastName: "Doe", email: "jane@example.com", tickets: { "1": 1 } }

const ORIGINAL_ENV = { ...process.env }

beforeEach(() => {
  jest.clearAllMocks()
  process.env = { ...ORIGINAL_ENV }
  stripeConfiguredMock.mockReturnValue(true)
  rateLimitMock.mockReturnValue(true)
  fetchEventMock.mockResolvedValue(makeEvent())
  validateMock.mockResolvedValue({
    ok: true,
    priced: { totalAmount: 20, items: [], firstName: "Jane", lastName: "Doe", email: "jane@example.com", emailHash: "hash", capacityChecks: [] },
  })
  createCheckoutMock.mockResolvedValue({ url: "https://checkout.stripe.com/session/abc" })
})

afterAll(() => {
  process.env = ORIGINAL_ENV
})

test("missing trusted base URL in production (no AUTH_URL/APP_URL) → 500, never trusts the origin header, Stripe not invoked", async () => {
  (process.env as Record<string, string>).NODE_ENV = "production"
  delete process.env.AUTH_URL
  delete process.env.APP_URL
  // Even though an origin header is present, prod must never fall back to it —
  // a spoofed header would be an open-redirect off the back of a real payment.
  headersMock.mockResolvedValue(
    makeHeaders({ "x-forwarded-for": "1.2.3.4", origin: "https://evil.example.com" }),
  )

  const result = await startEventCheckout("fete", rawBody)

  expect(result).toEqual({ ok: false, status: 500, error: "Payment configuration error" })
  expect(createCheckoutMock).not.toHaveBeenCalled()
})

test("AUTH_URL present in production → succeeds using the trusted base, not the origin header", async () => {
  (process.env as Record<string, string>).NODE_ENV = "production"
  process.env.AUTH_URL = "https://app.example.org"
  delete process.env.APP_URL
  headersMock.mockResolvedValue(
    makeHeaders({ "x-forwarded-for": "1.2.3.4", origin: "https://evil.example.com" }),
  )

  const result = await startEventCheckout("fete", rawBody)

  expect(result).toEqual({ ok: true, url: "https://checkout.stripe.com/session/abc" })
  expect(createCheckoutMock).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    "https://app.example.org",
  )
})

test("price the configured currency can't charge (fractional zero-decimal) → handled 400, not a thrown 500", async () => {
  process.env.AUTH_URL = "https://app.example.com"
  headersMock.mockResolvedValue(makeHeaders({ "x-forwarded-for": "1.2.3.4" }))
  const { CurrencyPrecisionError } = jest.requireActual("@/lib/stripeAmount")
  createCheckoutMock.mockRejectedValueOnce(new CurrencyPrecisionError(100050, "JPY"))

  const result = await startEventCheckout("fete", rawBody)

  expect(result).toEqual({ ok: false, status: 400, error: expect.stringContaining("JPY") })
})

describe("single-use form nonce (#3312)", () => {
  const spendMock = spendFormNonce as jest.Mock
  const pricedWithNonce = {
    totalAmount: 20, items: [], firstName: "Jane", lastName: "Doe", email: "jane@example.com", emailHash: "hash", capacityChecks: [], formNonce: "n1",
  }

  beforeEach(() => {
    process.env.AUTH_URL = "https://app.example.com"
    headersMock.mockResolvedValue(makeHeaders({ "x-forwarded-for": "1.2.3.4" }))
    validateMock.mockResolvedValue({ ok: true, priced: pricedWithNonce })
  })

  test("first use spends the nonce and stages the payload WITHOUT it (webhook must not re-spend)", async () => {
    spendMock.mockResolvedValue(true)
    const result = await startEventCheckout("fete", rawBody)
    expect(result.ok).toBe(true)
    expect(spendMock).toHaveBeenCalledWith(expect.anything(), "n1")
    const staged = createCheckoutMock.mock.calls[0][1]
    expect(staged).not.toHaveProperty("formNonce")
  })

  test("purges expired nonces only after the spend succeeds (paid-only deployments)", async () => {
    const purgeMock = purgeExpiredFormNonces as jest.Mock
    purgeMock.mockClear()
    spendMock.mockResolvedValue(true)
    await startEventCheckout("fete", rawBody)
    expect(purgeMock).toHaveBeenCalledTimes(1)
    expect(spendMock.mock.invocationCallOrder[0]).toBeLessThan(purgeMock.mock.invocationCallOrder[0])
    purgeMock.mockClear()
    spendMock.mockResolvedValue(false)
    await startEventCheckout("fete", rawBody)
    expect(purgeMock).not.toHaveBeenCalled()
  })

  test("replayed token opens no second checkout session", async () => {
    spendMock.mockResolvedValue(false)
    const result = await startEventCheckout("fete", rawBody)
    expect(result).toEqual({ ok: false, status: 400, error: expect.stringMatching(/already submitted.*payment page.*refresh/i) })
    expect(createCheckoutMock).not.toHaveBeenCalled()
  })

  describe("nonce release on failure", () => {
    const releaseMock = releaseFormNonce as jest.Mock
    beforeEach(() => {
      spendMock.mockResolvedValue(true)
      releaseMock.mockClear()
    })

    test("currency rejection (no session created) releases the nonce so retry works", async () => {
      const { CurrencyPrecisionError } = jest.requireActual("@/lib/stripeAmount")
      createCheckoutMock.mockRejectedValueOnce(new CurrencyPrecisionError(100050, "JPY"))
      const result = await startEventCheckout("fete", rawBody)
      expect(result.ok).toBe(false)
      expect(releaseMock).toHaveBeenCalledWith("n1")
    })

    test("Stripe rejection releases the nonce and rethrows", async () => {
      createCheckoutMock.mockRejectedValueOnce(Object.assign(new Error("bad"), { type: "StripeInvalidRequestError" }))
      await expect(startEventCheckout("fete", rawBody)).rejects.toThrow("bad")
      expect(releaseMock).toHaveBeenCalledWith("n1")
    })

    test("Stripe rate limit (429, request refused) releases the nonce", async () => {
      createCheckoutMock.mockRejectedValueOnce(Object.assign(new Error("slow down"), { type: "StripeRateLimitError" }))
      await expect(startEventCheckout("fete", rawBody)).rejects.toThrow("slow down")
      expect(releaseMock).toHaveBeenCalledWith("n1")
    })

    test("a session that was created then confirmed expired releases the nonce", async () => {
      ;(leftNoPayableSession as jest.Mock).mockReturnValueOnce(true)
      createCheckoutMock.mockRejectedValueOnce(new Error("Stripe returned no checkout URL"))
      await expect(startEventCheckout("fete", rawBody)).rejects.toThrow("no checkout URL")
      expect(releaseMock).toHaveBeenCalledWith("n1")
    })

    test("uncertain failure (connection error) keeps the nonce spent", async () => {
      createCheckoutMock.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }))
      await expect(startEventCheckout("fete", rawBody)).rejects.toThrow("timeout")
      expect(releaseMock).not.toHaveBeenCalled()
    })

    test("success never releases", async () => {
      const result = await startEventCheckout("fete", rawBody)
      expect(result.ok).toBe(true)
      expect(releaseMock).not.toHaveBeenCalled()
    })
  })
})
