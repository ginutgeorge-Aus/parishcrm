/** @jest-environment node */
// Task 5: handleStripeWebhook — signature verification, idempotency, and
// refund-on-oversell for the Stripe event-payments flow. Security-critical:
// a forged/replayed webhook must never create a registration or leak the
// raw body into logs.
import { handleStripeWebhook } from "@/lib/stripeCheckout"
import { STRIPE_CURRENCY } from "@/lib/stripeAmount"

// NOTE on the mock shape below: jest.mock() factories are hoisted above every
// other top-level statement in this file (including `const x = jest.fn()`
// lines written textually above them), so a factory that reads an
// outer-scope variable directly — e.g. `() => ({ persistRegistration })` where
// `persistRegistration` is a `const` declared elsewhere in this file — throws
// a TDZ ReferenceError: the factory runs (at the transpiled `require()` call
// for the `import` above) before that `const` has initialized. Each factory
// here instead creates its own jest.fn()s as LOCAL variables (no outer-scope
// read), and the shared reference tests need is obtained by `require()`-ing
// the now-mocked module back out afterwards — same pattern already used below
// for `prisma`.
jest.mock("@/lib/stripe", () => {
  const webhooks = { constructEvent: jest.fn() }
  const refunds = { create: jest.fn() }
  const checkout = { sessions: { list: jest.fn() } }
  return { getStripe: () => ({ webhooks, refunds, checkout }), STRIPE_API_VERSION: "2026-11-18.endive" }
})
jest.mock("@/lib/eventRegistrationPersist", () => ({ persistRegistration: jest.fn() }))
jest.mock("@/lib/prisma", () => ({ prisma: {
  checkoutSession: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn(), count: jest.fn() },
  fundraiserPayment: { findUnique: jest.fn().mockResolvedValue(null) },
  event: { findUnique: jest.fn() },
  stripeEvent: { create: jest.fn(), deleteMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
  registration: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  // Callback-form $transaction: the tx handle exposes the same registration mock.
  $transaction: jest.fn(),
} }))
jest.mock("@/lib/crypto", () => ({ decrypt: (s: string) => s.replace("enc:", "") }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn() }))
jest.mock("@/lib/notifications", () => ({ notifyStripeAlert: jest.fn() }))
jest.mock("@/lib/stripeWebhookAlert", () => ({ recordWebhookVerificationFailure: jest.fn() }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))

const { prisma } = require("@/lib/prisma")
const { persistRegistration } = require("@/lib/eventRegistrationPersist")
const { getStripe } = require("@/lib/stripe")
const { notifyStripeAlert } = require("@/lib/notifications")
const constructEvent = getStripe().webhooks.constructEvent
const refundsCreate = getStripe().refunds.create
const sessionsList = getStripe().checkout.sessions.list

beforeEach(() => {
  jest.clearAllMocks()
  prisma.stripeEvent.create.mockResolvedValue({})
  prisma.stripeEvent.deleteMany.mockResolvedValue({ count: 1 })
  prisma.stripeEvent.updateMany.mockResolvedValue({ count: 0 })
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_x"
  // Default: this delivery wins the atomic OPEN→COMPLETED claim.
  prisma.checkoutSession.updateMany.mockResolvedValue({ count: 1 })
  // Default: a reversal's PaymentIntent maps to no Checkout Session.
  sessionsList.mockResolvedValue({ data: [] })
  // Default: callback-form $transaction runs against a tx exposing the registration mock.
  prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb({ registration: prisma.registration }))
})

// amountTotal defaults to 2000 cents = the toCents() of the staged totalAmount:20
// used in every payload below, so the server-side amount assertion passes.
function completedEvent(sessionId = "cs_1", pi = "pi_1", amountTotal = 2000) {
  return { type: "checkout.session.completed", data: { object: { id: sessionId, payment_intent: pi, currency: STRIPE_CURRENCY, amount_total: amountTotal, payment_status: "paid" } } }
}

it("rejects a bad signature with 400", async () => {
  constructEvent.mockImplementation(() => { throw new Error("bad sig") })
  expect(await handleStripeWebhook("{}", "t=1,v1=bad")).toEqual({ status: 400 })
  expect(persistRegistration).not.toHaveBeenCalled()
})

const { recordWebhookVerificationFailure } = require("@/lib/stripeWebhookAlert")

describe("AUD-4-22 test-mode events in production", () => {
  const env = process.env as Record<string, string | undefined>
  const origNodeEnv = env.NODE_ENV
  const origDemo = env.DEMO_MODE
  const origKey = env.STRIPE_SECRET_KEY
  afterEach(() => {
    env.NODE_ENV = origNodeEnv
    if (origDemo === undefined) delete env.DEMO_MODE
    else env.DEMO_MODE = origDemo
    if (origKey === undefined) delete env.STRIPE_SECRET_KEY
    else env.STRIPE_SECRET_KEY = origKey
  })

  it("acks 200 and does no work for livemode:false on a live key in production", async () => {
    env.NODE_ENV = "production"
    env.STRIPE_SECRET_KEY = "sk_live_dummy"
    delete env.DEMO_MODE
    constructEvent.mockReturnValue({ ...completedEvent(), livemode: false })
    expect(await handleStripeWebhook("{}", "t=1,v1=ok")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.findUnique).not.toHaveBeenCalled()
    expect(persistRegistration).not.toHaveBeenCalled()
  })

  it("still processes livemode:true on a live key in production", async () => {
    env.NODE_ENV = "production"
    env.STRIPE_SECRET_KEY = "sk_live_dummy"
    delete env.DEMO_MODE
    prisma.checkoutSession.findUnique.mockResolvedValue(null)
    constructEvent.mockReturnValue({ ...completedEvent(), livemode: true })
    await handleStripeWebhook("{}", "t=1,v1=ok")
    expect(prisma.checkoutSession.findUnique).toHaveBeenCalled()
  })

  it("ignores livemode:true on a test key in production (mismatch)", async () => {
    env.NODE_ENV = "production"
    env.STRIPE_SECRET_KEY = "sk_test_dummy"
    delete env.DEMO_MODE
    constructEvent.mockReturnValue({ ...completedEvent(), livemode: true })
    expect(await handleStripeWebhook("{}", "t=1,v1=ok")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.findUnique).not.toHaveBeenCalled()
  })

  it("processes livemode:false on a test key in production (self-host trial)", async () => {
    env.NODE_ENV = "production"
    env.STRIPE_SECRET_KEY = "sk_test_dummy"
    delete env.DEMO_MODE
    prisma.checkoutSession.findUnique.mockResolvedValue(null)
    constructEvent.mockReturnValue({ ...completedEvent(), livemode: false })
    await handleStripeWebhook("{}", "t=1,v1=ok")
    expect(prisma.checkoutSession.findUnique).toHaveBeenCalled()
  })

  it("does not skip livemode:false when not production (dev/test)", async () => {
    env.NODE_ENV = "test"
    prisma.checkoutSession.findUnique.mockResolvedValue(null)
    constructEvent.mockReturnValue({ ...completedEvent(), livemode: false })
    await handleStripeWebhook("{}", "t=1,v1=ok")
    expect(prisma.checkoutSession.findUnique).toHaveBeenCalled()
  })

  it("does not skip livemode:false on the demo deployment", async () => {
    env.NODE_ENV = "production"
    env.DEMO_MODE = "true"
    prisma.checkoutSession.findUnique.mockResolvedValue(null)
    constructEvent.mockReturnValue({ ...completedEvent(), livemode: false })
    await handleStripeWebhook("{}", "t=1,v1=ok")
    expect(prisma.checkoutSession.findUnique).toHaveBeenCalled()
  })
})


it("counts a bad signature toward the admin alert", async () => {
  constructEvent.mockImplementation(() => { throw new Error("bad sig") })
  await handleStripeWebhook("{}", "t=1,v1=bad")
  expect(recordWebhookVerificationFailure).toHaveBeenCalledTimes(1)
})

it("flags a signed failure so the alert fires on the first one", async () => {
  constructEvent.mockImplementation(() => { throw new Error("bad sig") })
  await handleStripeWebhook("{}", "t=1,v1=bad")
  expect(recordWebhookVerificationFailure).toHaveBeenCalledWith(true)
})

it("signature failure logs one line with no header value, body or secret", async () => {
  const { logger } = require("@/lib/logger")
  constructEvent.mockImplementation(() => { throw new Error("bad sig whsec_x") })
  await handleStripeWebhook('{"secret_body":1}', "t=1,v1=sentinelsig")
  expect(logger.warn).toHaveBeenCalledTimes(1)
  const logged = JSON.stringify(logger.warn.mock.calls[0])
  expect(logger.warn.mock.calls[0][0]).toBe("[stripe-webhook] signature verification failed")
  expect(logger.warn.mock.calls[0][1]).toEqual({ reason: "bad_signature" })
  expect(logged).not.toContain("sentinelsig")
  expect(logged).not.toContain("secret_body")
  expect(logged).not.toContain("whsec_x")
})

it("counts an unset secret toward the admin alert", async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  await handleStripeWebhook("{}", "sig")
  expect(recordWebhookVerificationFailure).toHaveBeenCalledTimes(1)
  errSpy.mockRestore()
})

it("does not count an unsigned request when the secret is unset", async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  await handleStripeWebhook("{}", null)
  expect(recordWebhookVerificationFailure).not.toHaveBeenCalled()
  errSpy.mockRestore()
})

it("does not count a missing signature header", async () => {
  await handleStripeWebhook("{}", null)
  expect(recordWebhookVerificationFailure).not.toHaveBeenCalled()
})

it("does not count a verified event", async () => {
  constructEvent.mockReturnValue({ type: "ping", data: { object: {} } })
  await handleStripeWebhook("{}", "sig")
  expect(recordWebhookVerificationFailure).not.toHaveBeenCalled()
})

it("rejects with 400 + loud console.error when STRIPE_WEBHOOK_SECRET is unset", async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 400 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(constructEvent).not.toHaveBeenCalled()
  // Own-side misconfig must be observable, not silent like routine bad traffic.
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("STRIPE_WEBHOOK_SECRET"))
  errSpy.mockRestore()
})

it("rejects with 400 + loud console.error when STRIPE_WEBHOOK_SECRET is whitespace-only", async () => {
  process.env.STRIPE_WEBHOOK_SECRET = "   "
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 400 })
  expect(constructEvent).not.toHaveBeenCalled()
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("STRIPE_WEBHOOK_SECRET"))
  errSpy.mockRestore()
})

it("warns once when the endpoint api_version differs from the app's", async () => {
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_x"
  const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
  constructEvent.mockReturnValue({ type: "ping", api_version: "2026-08-26.dahlia", data: { object: {} } })
  await handleStripeWebhook("{}", "sig")
  await handleStripeWebhook("{}", "sig")
  expect(warnSpy).toHaveBeenCalledTimes(1)
  expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("2026-08-26.dahlia"))
  warnSpy.mockRestore()
})

it("rejects with 400 when signature header is missing — silent, routine bad traffic", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  expect(await handleStripeWebhook("{}", null)).toEqual({ status: 400 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(constructEvent).not.toHaveBeenCalled()
  expect(errSpy).not.toHaveBeenCalled()
  errSpy.mockRestore()
})

it("creates a PAID registration on checkout.session.completed", async () => {
  constructEvent.mockReturnValue(completedEvent())
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-XYZ" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    { paymentStatus: "PAID", paymentRef: "pi_1" })
  // Row claimed atomically OPEN→COMPLETED, then publicToken stored on success.
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: 5, status: "OPEN" },
      data: expect.objectContaining({ status: "COMPLETED" }),
    }))
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { publicToken: "REG-XYZ" } }))
})

it("does NOT refund a GENUINE duplicate second charge (different PI) — keeps money, signals ops, resolves to original (no-refund policy)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_2", "pi_dup"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-ORIG", duplicate: true })
  // The existing registration was created by a DIFFERENT PaymentIntent —
  // this is a genuine second charge, not the same session redelivered.
  prisma.registration.findUnique.mockResolvedValue({ id: 99, paymentRef: "pi_original" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(refundsCreate).not.toHaveBeenCalled()
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("duplicate"))
  expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("duplicate charge"), expect.any(String))
  // AUD-4-21: the alert email names the registration by id, never by its public token.
  const alertBody = notifyStripeAlert.mock.calls[0][1] as string
  expect(alertBody).toContain("id 99")
  expect(alertBody).not.toContain("REG-ORIG")
  errSpy.mockRestore()
})

it("duplicate:true with a holder whose paymentRef matches THIS PI is a redelivery: token written, no alert", async () => {
  constructEvent.mockReturnValue(completedEvent("cs_2", "pi_same"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-ORIG", duplicate: true })
  // Same PaymentIntent already stored on the existing registration: same charge, not a second one.
  prisma.registration.findUnique.mockResolvedValue({ id: 99, paymentRef: "pi_same" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { publicToken: "REG-ORIG" } }))
  expect(notifyStripeAlert).not.toHaveBeenCalled()
})

it("does NOT write the victim's publicToken onto this payer's CheckoutSession on a genuine duplicate (PII/QR leak)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_2", "pi_dup"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-ORIG", duplicate: true })
  // Different PaymentIntent → a real second payer, not a redelivery.
  prisma.registration.findUnique.mockResolvedValue({ paymentRef: "pi_original" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  // The stranger's CheckoutSession must never resolve to the victim's ref via
  // the success page — no publicToken write on a genuine duplicate.
  expect(prisma.checkoutSession.update).not.toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ publicToken: expect.anything() }) }))
  // Instead the row is terminalized UNFULFILLED so the success page shows the
  // contact-us state, not "being finalised" forever.
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { status: "UNFULFILLED" } }))
  errSpy.mockRestore()
})

it("backfills a null publicToken on a COMPLETED redelivery — recovers a crash between persist and the token write", async () => {
  // A prior pass claimed COMPLETED and persisted the registration but died
  // before stamping publicToken (that write is outside persist's transaction).
  // Stripe redelivers; the row is COMPLETED with no token.
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "COMPLETED", publicToken: null, surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  // The registration created on the crashed pass carries this PaymentIntent.
  prisma.registration.findFirst.mockResolvedValue({ publicToken: "REG-CRASH" })

  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })

  // Recovered without re-running the claim/persist (money already taken once).
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(prisma.registration.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ paymentRef: "pi_1", eventId: 7 }) }))
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { publicToken: "REG-CRASH" } }))
})

it("alerts ops when a COMPLETED row has no publicToken AND no registration matches its PaymentIntent", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "COMPLETED", publicToken: null, surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.registration.findFirst.mockResolvedValue(null)

  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })

  expect(prisma.checkoutSession.update).not.toHaveBeenCalled()
  expect(notifyStripeAlert).toHaveBeenCalled()
  errSpy.mockRestore()
})

describe("AUD-4-17 stranded claim recovery", () => {
  const payload = "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] })
  const old = new Date(Date.now() - 10 * 60 * 1000)

  it("reopens an old COMPLETED row with payload and no matching registration, then completes it", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    const stranded = { id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, surchargeCents: 0, completedAt: old, payload }
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce(stranded)
      .mockResolvedValueOnce({ ...stranded, status: "OPEN", completedAt: null })
    prisma.registration.findFirst.mockResolvedValue(null)
    prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
    persistRegistration.mockResolvedValue({ ok: true, ref: "REG-NEW" })

    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })

    expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 5, status: "COMPLETED", publicToken: null }),
      data: expect.objectContaining({ status: "OPEN", completedAt: null }),
    }))
    expect(persistRegistration).toHaveBeenCalledTimes(1)
    expect(notifyStripeAlert).not.toHaveBeenCalled()
  })

  it("500s without alert or reopen for a young COMPLETED claim (may be mid-persist elsewhere)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, surchargeCents: 0, completedAt: new Date(), payload,
    })
    prisma.registration.findFirst.mockResolvedValue(null)
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
    expect(notifyStripeAlert).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("alerts (200) for an old COMPLETED row whose payload is empty — unrecoverable", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, surchargeCents: 0, completedAt: old, payload: "",
    })
    prisma.registration.findFirst.mockResolvedValue(null)
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalled()
    expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("leaves the reopened row retryable when persist fails again", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    const stranded = { id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, surchargeCents: 0, completedAt: old, payload }
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce(stranded)
      .mockResolvedValueOnce({ ...stranded, status: "OPEN", completedAt: null })
    prisma.registration.findFirst.mockResolvedValue(null)
    prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
    persistRegistration.mockRejectedValue(new Error("db down"))
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(prisma.checkoutSession.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: 5, status: "COMPLETED" }, data: expect.objectContaining({ status: "OPEN", completedAt: null }),
    }))
    errSpy.mockRestore()
  })

  it("returns 500 when another delivery wins the reopen", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, surchargeCents: 0, completedAt: old, payload,
    })
    prisma.registration.findFirst.mockResolvedValue(null)
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(persistRegistration).not.toHaveBeenCalled()
  })
})

describe("AUD-4-23 pay-now checkout whose registration was deleted", () => {
  it("marks the row UNFULFILLED, alerts specifically, returns 200 and never throws", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "OPEN", publicToken: null, registrationId: null, surchargeCents: 0, payload: "",
    })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 5, status: "OPEN" }, data: expect.objectContaining({ status: "UNFULFILLED" }),
    }))
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("registration deleted"), expect.any(String))
    expect(persistRegistration).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("still alerts when the OPEN-only update loses to the sweep (row EXPIRED)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce({ id: 5, eventId: 7, status: "OPEN", publicToken: null, registrationId: null, surchargeCents: 0, payload: "" })
      .mockResolvedValueOnce({ status: "EXPIRED" })
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("registration deleted"), expect.any(String))
    errSpy.mockRestore()
  })

  it("stays quiet when another delivery already settled it (UNFULFILLED)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce({ id: 5, eventId: 7, status: "OPEN", publicToken: null, registrationId: null, surchargeCents: 0, payload: "" })
      .mockResolvedValueOnce({ status: "UNFULFILLED" })
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

it("does NOT alert on a SAME-session redelivery after the publicToken update previously threw — quiet, expected, only one charge ever happened", async () => {
  // Mirrors the row's own earlier redelivery: same session id, same PI, and
  // persistRegistration's dedupe finds its own already-created registration.
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_1"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-ORIG", duplicate: true })
  // The existing registration was created by THIS SAME PaymentIntent.
  prisma.registration.findUnique.mockResolvedValue({ paymentRef: "pi_1" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(notifyStripeAlert).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { publicToken: "REG-ORIG" } }))
})

it("is idempotent — skips an already COMPLETED staging row", async () => {
  constructEvent.mockReturnValue(completedEvent())
  prisma.checkoutSession.findUnique.mockResolvedValue({ id: 5, status: "COMPLETED" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
})

it("no-ops a concurrent redelivery that loses the atomic claim (TOCTOU)", async () => {
  // Both deliveries pass findUnique (status OPEN), but this one's claim matches
  // 0 rows — the other delivery already flipped it. Must not persist or refund.
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
  prisma.checkoutSession.findUnique
    .mockResolvedValueOnce({
      id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
      payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
    })
    .mockResolvedValueOnce({ id: 5, eventId: 7, status: "COMPLETED", registrationId: null, payload: "enc:{}" })
  prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(refundsCreate).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.update).not.toHaveBeenCalled()
})

describe("#1227 CAS loser must stay retryable while the winner is unfinished", () => {
  const openRow = {
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  }

  it("returns 500 (not 200) when the loser re-reads a young COMPLETED row with no token", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce(openRow)
      .mockResolvedValueOnce({ id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, completedAt: new Date(), payload: "enc:{}" })
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(notifyStripeAlert).not.toHaveBeenCalled()
  })

  it("still 200s when the winner finished (token written)", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce(openRow)
      .mockResolvedValueOnce({ id: 5, eventId: 7, status: "COMPLETED", publicToken: "tok", registrationId: null, completedAt: new Date(), payload: "enc:{}" })
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  })

  it("returns 500 for a young tokenless COMPLETED pay-now row with no matching registration yet", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: 42, surchargeCents: 0, completedAt: new Date(), payload: "",
    })
    prisma.registration.findFirst.mockResolvedValue(null)
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(notifyStripeAlert).not.toHaveBeenCalled()
  })

  /** Claim stamped well past the 2-minute in-flight window (STRANDED_CLAIM_MS). */
  const agedAt = () => new Date(Date.now() - 10 * 60 * 1000)

  it("200s when the loser re-reads a COMPLETED tokenless row whose claim aged out of the in-flight window", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
    prisma.checkoutSession.findUnique
      .mockResolvedValueOnce(openRow)
      .mockResolvedValueOnce({ id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: null, completedAt: agedAt(), payload: "enc:{}" })
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(persistRegistration).not.toHaveBeenCalled()
  })

  it("alerts and 200s (not 500) for an aged-out tokenless COMPLETED pay-now row with no matching registration", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "COMPLETED", publicToken: null, registrationId: 42, surchargeCents: 0, completedAt: agedAt(), payload: "",
    })
    prisma.registration.findFirst.mockResolvedValue(null)
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("missing its registration token"), expect.any(String))
    errSpy.mockRestore()
  })
})

it("does NOT refund when capacity is gone — keeps money, signals ops, no registration (no-refund policy)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: false, status: 400, error: "Adult tickets sold out" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(refundsCreate).not.toHaveBeenCalled()
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("could not be created"))
  expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("registration not created"), expect.any(String))
  // Row was claimed COMPLETED atomically; no publicToken since no registration.
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "COMPLETED" }) }))
  // ...then marked terminal UNFULFILLED so the success page tells the customer
  // instead of "being finalised" forever. No publicToken written.
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { status: "UNFULFILLED" } }))
  errSpy.mockRestore()
})

it("keeps money + completes staging row when the event no longer exists — signals ops, no refund (no-refund policy)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue(null)
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(refundsCreate).not.toHaveBeenCalled()
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("could not be created"))
  // Claimed COMPLETED (money not stuck OPEN); no publicToken since no registration.
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5, status: "OPEN" }, data: expect.objectContaining({ status: "COMPLETED" }) }))
  // Then marked terminal UNFULFILLED for the success-page message.
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { status: "UNFULFILLED" } }))
  errSpy.mockRestore()
})

it("unclaims back to OPEN and returns 500 when persisting throws unexpectedly — so Stripe retries instead of the row being stuck COMPLETED forever", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockRejectedValue(new Error("transient DB error"))
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
  // First call is the atomic OPEN→COMPLETED claim; the row must be unclaimed
  // back to OPEN afterwards so a Stripe redelivery can retry the persist.
  // expiresAt is also reset — otherwise an unclaim near the end of the
  // 31-min window leaves too little runway for Stripe's retry before the
  // hourly sweep expires the row out from under it.
  expect(prisma.checkoutSession.updateMany).toHaveBeenNthCalledWith(2,
    { where: { id: 5, status: "COMPLETED" }, data: { status: "OPEN", completedAt: null, expiresAt: expect.any(Date), expiredAt: null } })
  const unclaimArg = prisma.checkoutSession.updateMany.mock.calls[1][0]
  expect(unclaimArg.data.expiresAt.getTime()).toBeGreaterThan(Date.now())
  expect(prisma.checkoutSession.update).not.toHaveBeenCalled()
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("unexpected error"), expect.any(Error))
  // Also emails ops: every other charged-but-undelivered branch alerts;
  // this one must too, or a persistent cause (corrupt payload/repeatable DB
  // error) stays silent for the whole ~3-day Stripe retry window.
  expect(notifyStripeAlert).toHaveBeenCalledWith(
    expect.stringContaining("persist"), expect.any(String))
  errSpy.mockRestore()
})

it("alerts when a PAID webhook has NO staging row at all — event/session cascade-deleted mid-checkout, money charged with zero CRM record", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_gone", "pi_gone"))
  prisma.checkoutSession.findUnique.mockResolvedValue(null)
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled() // nothing to claim
  expect(notifyStripeAlert).toHaveBeenCalledWith(
    expect.stringContaining("charged"), expect.any(String))
  errSpy.mockRestore()
})

// Regression: offertory Payment Link payments share this endpoint and used to
// raise a false "charged but no staging row — session vanished" ops alert (#498).
describe.each(["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed"])(
  "Payment Link session (offertory) via %s",
  (type) => {
    it("is ignored — no DB work, no alert, no registration", async () => {
      const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {})
      constructEvent.mockReturnValue({
        type,
        data: { object: { id: "cs_link", payment_intent: "pi_link", currency: STRIPE_CURRENCY, amount_total: 5000, payment_status: "paid", payment_link: "plink_1", metadata: {} } },
      })
      expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
      expect(prisma.checkoutSession.findUnique).not.toHaveBeenCalled()
      expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
      expect(persistRegistration).not.toHaveBeenCalled()
      expect(notifyStripeAlert).not.toHaveBeenCalled()
      infoSpy.mockRestore()
    })
  },
)

it("still alerts for an unstaged paid session with no metadata and no payment_link", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue({
    type: "checkout.session.completed",
    data: { object: { id: "cs_nometa", payment_intent: "pi_x", currency: STRIPE_CURRENCY, amount_total: 2000, payment_status: "paid" } },
  })
  prisma.checkoutSession.findUnique.mockResolvedValue(null)
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("charged"), expect.any(String))
  errSpy.mockRestore()
})

it("creates the registration (no alert) when a PAID webhook lands late on an EXPIRED row whose payload the sweep kept", async () => {
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_late"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "EXPIRED", registrationId: null, surchargeCents: 0, expiresAt: new Date(),
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-LATE" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  // Atomic claim from EXPIRED, guarded on the payload still being present (a
  // concurrent 72h scrub must make the claim lose).
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith({
    where: {
      id: 5, status: "EXPIRED", registrationId: null, payload: { not: "" },
      OR: [{ expiredAt: { gte: expect.any(Date) } }, { expiredAt: null, expiresAt: { gte: expect.any(Date) } }],
    },
    data: { status: "COMPLETED", completedAt: expect.any(Date) },
  })
  expect(persistRegistration).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    { paymentStatus: "PAID", paymentRef: "pi_late" })
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { publicToken: "REG-LATE" } }))
  expect(notifyStripeAlert).not.toHaveBeenCalled()
})

describe("late EXPIRED claim that loses the race", () => {
  const stale = { id: 5, eventId: 7, status: "EXPIRED", registrationId: null, surchargeCents: 0, payload: "enc:{}", expiresAt: new Date() }
  beforeEach(() => {
    constructEvent.mockReturnValue(completedEvent("cs_1", "pi_late"))
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
  })

  it("no-ops (idempotent) when another paid delivery already COMPLETED the row", async () => {
    prisma.checkoutSession.findUnique.mockResolvedValueOnce(stale).mockResolvedValueOnce({ ...stale, status: "COMPLETED" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(notifyStripeAlert).not.toHaveBeenCalled()
  })

  it("500s for redelivery when an unpaid delivery reopened the row under the stale read", async () => {
    prisma.checkoutSession.findUnique.mockResolvedValueOnce(stale).mockResolvedValueOnce({ ...stale, status: "OPEN" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(persistRegistration).not.toHaveBeenCalled()
  })

  it("alerts ops when the sweep scrubbed the payload before the claim", async () => {
    prisma.checkoutSession.findUnique.mockResolvedValueOnce(stale).mockResolvedValueOnce({ ...stale, payload: "" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("no longer claimable"), expect.any(String))
  })
})

it("does NOT late-claim a ticket row EXPIRED longer than the 72h grace even though its payload is held (#3369)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_late"))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "EXPIRED", registrationId: null, surchargeCents: 0, payload: "enc:{}",
    expiresAt: new Date(Date.now() - 80 * 60 * 60 * 1000), expiredAt: null,
  })
  await handleStripeWebhook("{}", "sig")
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
  expect(persistRegistration).not.toHaveBeenCalled()
  errSpy.mockRestore()
})

it("claims an EXPIRED pay-now row (registrationId set) and marks its registration PAID — late confirmation", async () => {
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9", 2000))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "EXPIRED", registrationId: 3, payload: "", surchargeCents: 0, expiresAt: new Date(),
  })
  prisma.checkoutSession.updateMany.mockResolvedValue({ count: 1 })
  prisma.registration.findUnique.mockResolvedValue({
    id: 3, publicToken: "tok-3", totalAmount: "20.00", eventId: 7, paymentStatus: "PENDING",
  })
  prisma.registration.updateMany.mockResolvedValue({ count: 1 })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 5, status: "EXPIRED", registrationId: { not: null }, OR: [{ expiredAt: { gte: expect.any(Date) } }, { expiredAt: null, expiresAt: { gte: expect.any(Date) } }] },
    data: expect.objectContaining({ status: "COMPLETED" }),
  }))
  expect(prisma.registration.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ paymentStatus: "PAID", paymentRef: "pi_9" }),
  }))
  expect(notifyStripeAlert).not.toHaveBeenCalled()
})

it("unclaims a late pay-now row back to EXPIRED and returns 500 when completion throws", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9", 2000))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "EXPIRED", registrationId: 3, payload: "", surchargeCents: 0, expiresAt: new Date(),
  })
  prisma.checkoutSession.updateMany.mockResolvedValue({ count: 1 })
  prisma.registration.findUnique.mockRejectedValue(new Error("db blip"))
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
  expect(prisma.checkoutSession.updateMany).toHaveBeenLastCalledWith({
    where: { id: 5, status: "COMPLETED" },
    data: { status: "EXPIRED", completedAt: null },
  })
  errSpy.mockRestore()
})

it("does NOT late-claim a pay-now row EXPIRED longer than the 72h grace — alerts ops, no claim, registration untouched (#3371)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9", 2000))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "EXPIRED", registrationId: 3, payload: "", surchargeCents: 0,
    expiresAt: new Date(Date.now() - 73 * 60 * 60 * 1000),
  })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
  expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  expect(notifyStripeAlert).toHaveBeenCalled()
  errSpy.mockRestore()
})

it("pay-now for a CANCELLED registration: alerts accurately, marks UNFULFILLED, never writes publicToken (#3371)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9", 2000))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "EXPIRED", registrationId: 3, payload: "", surchargeCents: 0, expiresAt: new Date(),
  })
  prisma.checkoutSession.updateMany.mockResolvedValue({ count: 1 })
  prisma.registration.findUnique.mockResolvedValue({
    id: 3, publicToken: "tok-3", totalAmount: "20.00", eventId: 7, paymentStatus: "CANCELLED", paymentRef: null,
  })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.registration.updateMany).not.toHaveBeenCalled()
  expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("cancelled"), expect.stringContaining("CANCELLED"))
  expect(notifyStripeAlert).not.toHaveBeenCalledWith(expect.stringContaining("already settled"), expect.anything())
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { status: "UNFULFILLED" } })
  expect(prisma.checkoutSession.update).not.toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ publicToken: expect.anything() }) }))
  errSpy.mockRestore()
})

it("alerts when a PAID webhook matches an already-EXPIRED staging row with an empty payload — scrubbed, money charged with no registration", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
  prisma.checkoutSession.findUnique.mockResolvedValue({ id: 5, eventId: 7, status: "EXPIRED", registrationId: null, payload: "" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled() // no claim attempt on a non-OPEN row
  expect(notifyStripeAlert).toHaveBeenCalledWith(
    expect.stringContaining("charged"), expect.any(String))
  errSpy.mockRestore()
})

it("stays quiet (no alert) when a redelivery matches an already-COMPLETED or UNFULFILLED row — that outcome already signalled ops on its own first pass", async () => {
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9"))
  // A successful first pass stamps publicToken, so a benign redelivery of a
  // COMPLETED row carries one — it must stay quiet (not the token-less crash
  // path, which recovers/alerts separately).
  prisma.checkoutSession.findUnique.mockResolvedValue({ id: 5, eventId: 7, status: "COMPLETED", publicToken: "REG-DONE" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(notifyStripeAlert).not.toHaveBeenCalled()
})

it("keeps money + never registers when charged amount ≠ server-priced total — signals ops, no refund (no-refund policy)", async () => {
  // Defense-in-depth: the staged total is 20 (→2000c) but Stripe reports a
  // 1000c charge. Must create no registration and keep the money, not honour it.
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue(completedEvent("cs_1", "pi_9", 1000))
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(refundsCreate).not.toHaveBeenCalled()
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("amount mismatch"))
  expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("amount mismatch"), expect.any(String))
  // Row was claimed COMPLETED so Stripe won't redeliver; no publicToken. Marked
  // terminal UNFULFILLED so the success page tells the customer.
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { status: "UNFULFILLED" } }))
  errSpy.mockRestore()
})

it("does NOT create a registration when payment_status is not 'paid' (async method not settled), but extends expiresAt to protect the row from the sweep", async () => {
  constructEvent.mockReturnValue({ type: "checkout.session.completed",
    data: { object: { id: "cs_async", payment_intent: "pi_a", currency: STRIPE_CURRENCY, amount_total: 2000, payment_status: "unpaid" } } })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.findUnique).not.toHaveBeenCalled()
  // A delayed/async method (e.g. BECS) can settle days later — extend the
  // staging row's expiry well past the hourly sweep so the eventual
  // async_payment_succeeded webhook doesn't hit an already-EXPIRED row.
  // An EXPIRED row that still holds its payload (unpaid `completed` delivered
  // late, after the sweep) keeps its EXPIRED status (no resurrection) and only
  // has expiresAt pushed out, so the 72h scrub can't wipe it before settlement.
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith({
    where: { stripeSessionId: "cs_async", status: "OPEN" },
    data: { expiresAt: expect.any(Date) }, // status untouched: never re-opened
  })
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith({
    where: {
      stripeSessionId: "cs_async",
      OR: [
        // bounded to the grace window (#3369): ticketDeferralWhere, not bare LATE_CLAIMABLE_WHERE
        expect.objectContaining({ status: "EXPIRED", registrationId: null, payload: { not: "" }, OR: expect.any(Array) }),
        expect.objectContaining({ status: "EXPIRED", registrationId: { not: null } }),
      ],
    },
    data: { expiredAt: expect.any(Date) }, // late-claimable row: push the scrub window only
  })
  const arg = prisma.checkoutSession.updateMany.mock.calls[0][0]
  expect(arg.data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60 * 1000)
  const lateArg = prisma.checkoutSession.updateMany.mock.calls[1][0]
  expect(lateArg.data.expiredAt.getTime()).toBeGreaterThan(Date.now() + 60 * 60 * 1000)
})

it("persists on checkout.session.async_payment_succeeded", async () => {
  constructEvent.mockReturnValue({ type: "checkout.session.async_payment_succeeded",
    data: { object: { id: "cs_1", payment_intent: "pi_1", currency: STRIPE_CURRENCY, amount_total: 2000, payment_status: "paid" } } })
  prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })
  prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
  persistRegistration.mockResolvedValue({ ok: true, ref: "REG-ASYNC" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    { paymentStatus: "PAID", paymentRef: "pi_1" })
  expect(prisma.checkoutSession.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 5 }, data: { publicToken: "REG-ASYNC" } }))
})

it("expires the staging row + clears payload on async_payment_failed, no registration", async () => {
  constructEvent.mockReturnValue({ type: "checkout.session.async_payment_failed",
    data: { object: { id: "cs_fail" } } })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(persistRegistration).not.toHaveBeenCalled()
  expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith({
    where: { stripeSessionId: "cs_fail", OR: [{ status: "OPEN" }, { status: "EXPIRED", registrationId: null, payload: { not: "" } }] },
    data: { status: "EXPIRED", payload: "" },
  })
})

describe("checkout.session.expired", () => {
  it("expires an OPEN staging row, scrubs payload, no registration, no refund", async () => {
    constructEvent.mockReturnValue({ type: "checkout.session.expired", data: { object: { id: "cs_exp" } } })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.updateMany).toHaveBeenCalledWith({
      where: { stripeSessionId: "cs_exp", status: "OPEN" },
      data: { status: "EXPIRED", expiredAt: expect.any(Date), payload: "" },
    })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(refundsCreate).not.toHaveBeenCalled()
  })

  it("is idempotent: a replay (no OPEN row left) still acks 200", async () => {
    prisma.checkoutSession.updateMany.mockResolvedValue({ count: 0 })
    constructEvent.mockReturnValue({ type: "checkout.session.expired", data: { object: { id: "cs_exp" } } })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  })

  it("ignores a Payment Link session", async () => {
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {})
    constructEvent.mockReturnValue({ type: "checkout.session.expired", data: { object: { id: "cs_l", payment_link: "plink_1" } } })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.updateMany).not.toHaveBeenCalled()
    infoSpy.mockRestore()
  })
})

describe("charge.dispute.closed", () => {
  it("won: alerts ops, does not reinstate or touch the registration, no refund", async () => {
    constructEvent.mockReturnValue({ type: "charge.dispute.closed", data: { object: { id: "dp_1", status: "won", payment_intent: "pi_1" } } })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalledWith("dispute won — manual review", expect.stringContaining("pi_1"))
    expect(prisma.registration.update).not.toHaveBeenCalled()
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(refundsCreate).not.toHaveBeenCalled()
  })

  it.each(["lost", "warning_closed", "needs_response"])("%s: acks with no side effects", async (status) => {
    constructEvent.mockReturnValue({ type: "charge.dispute.closed", data: { object: { id: "dp_2", status, payment_intent: "pi_2" } } })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).not.toHaveBeenCalled()
    expect(prisma.registration.update).not.toHaveBeenCalled()
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(refundsCreate).not.toHaveBeenCalled()
  })

  it("won: logs a durable ops line before the best-effort email", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue({ type: "charge.dispute.closed", data: { object: { id: "dp_3", status: "won", payment_intent: "pi_3" } } })
    await handleStripeWebhook("{}", "sig")
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("dp_3"))
    errSpy.mockRestore()
  })
})

it("cancels the registration on a FULL charge.refunded", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue({ type: "charge.refunded",
    data: { object: { id: "ch_1", payment_intent: "pi_1", amount: 2000, amount_refunded: 2000 } } })
  prisma.registration.findFirst.mockResolvedValue({ id: 11, eventId: 7, paymentStatus: "PAID" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.registration.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: { paymentRef: "pi_1" } }))
  expect(prisma.registration.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 11 }, data: { paymentStatus: "CANCELLED" } }))
  // AUD-4-25: the Stripe-driven cancel leaves a System audit row.
  expect(require("@/lib/audit").logAuditTx).toHaveBeenCalledWith(
    expect.anything(), null, "REGISTRATION_CANCELLED_STRIPE", "Registration", 11, expect.objectContaining({ eventId: 7 }))
  errSpy.mockRestore()
})

it("does NOT cancel on a PARTIAL charge.refunded", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  constructEvent.mockReturnValue({ type: "charge.refunded",
    data: { object: { id: "ch_2", payment_intent: "pi_2", amount: 2000, amount_refunded: 500 } } })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.registration.findFirst).not.toHaveBeenCalled()
  expect(prisma.registration.update).not.toHaveBeenCalled()
  expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("partial refund"), expect.any(String))
  errSpy.mockRestore()
})

it("cancels the registration on charge.dispute.created", async () => {
  constructEvent.mockReturnValue({ type: "charge.dispute.created",
    data: { object: { id: "dp_1", payment_intent: "pi_3" } } })
  prisma.registration.findFirst.mockResolvedValue({ id: 12, eventId: 7, paymentStatus: "PAID" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.registration.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 12 }, data: { paymentStatus: "CANCELLED" } }))
})

it("no-ops a charge.refunded for an unknown PaymentIntent", async () => {
  constructEvent.mockReturnValue({ type: "charge.refunded",
    data: { object: { id: "ch_3", payment_intent: "pi_unknown", amount: 2000, amount_refunded: 2000 } } })
  prisma.registration.findFirst.mockResolvedValue(null)
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.registration.update).not.toHaveBeenCalled()
})

// /: Stripe doesn't order deliveries. A reversal that lands before
// checkout.session.completed has been processed finds no registration by
// paymentRef yet — acknowledging it would let the later completion activate a
// refunded/disputed booking. Defer (500) while the checkout is still in flight
// so Stripe redelivers the reversal after completion.
describe("reversal delivered before its checkout completion", () => {
  function refundEvent(pi = "pi_early") {
    return { type: "charge.refunded",
      data: { object: { id: "ch_e", payment_intent: pi, amount: 2000, amount_refunded: 2000 } } }
  }
  beforeEach(() => {
    prisma.registration.findFirst.mockResolvedValue(null)
    sessionsList.mockResolvedValue({ data: [{ id: "cs_early" }] })
  })

  it("defers with 500 while the staging row is still OPEN", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "OPEN", publicToken: null })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(sessionsList).toHaveBeenCalledWith({ payment_intent: "pi_early", limit: 1 })
    expect(prisma.checkoutSession.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripeSessionId: "cs_early" } }))
    expect(prisma.registration.update).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("defers a dispute while completion is mid-persist (COMPLETED, no token yet)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue({ type: "charge.dispute.created",
      data: { object: { id: "dp_e", payment_intent: "pi_early" } } })
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: null, completedAt: new Date() })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    errSpy.mockRestore()
  })

  // AUD-4-24: a COMPLETED row that never got its registration must not 500 on every Stripe retry for 3 days.
  it("keeps deferring a COMPLETED, tokenless row claimed under 10 minutes ago", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: null, completedAt: new Date(Date.now() - 5 * 60_000) })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    errSpy.mockRestore()
  })

  it("keeps deferring an old COMPLETED, tokenless row that still holds a recoverable payload (AUD-4-17 reopen)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: null, completedAt: new Date(Date.now() - 11 * 60_000) })
    prisma.checkoutSession.count.mockResolvedValue(1)
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    errSpy.mockRestore()
  })

  it("treats a COMPLETED, tokenless row claimed over 10 minutes ago as settled (AUD-4-24)", async () => {
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.count.mockResolvedValue(0)
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: null, completedAt: new Date(Date.now() - 11 * 60_000) })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.registration.update).not.toHaveBeenCalled()
  })

  it("treats a COMPLETED, tokenless row with null completedAt as stale and acknowledges (#1109)", async () => {
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.count.mockResolvedValue(0)
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: null, completedAt: null })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.count).not.toHaveBeenCalled()
  })

  it("acknowledges when the checkout is settled but no registration carries this PI (e.g. second charge on a bank-paid booking)", async () => {
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: "tok" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.registration.update).not.toHaveBeenCalled()
  })

  it("cancels a registration that completion created while the session was being resolved", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.registration.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 21, eventId: 7, paymentStatus: "PAID" })
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "COMPLETED", publicToken: "tok" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.registration.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 21 }, data: { paymentStatus: "CANCELLED" } }))
    errSpy.mockRestore()
  })

  it("defers with 500 while an EXPIRED row still holds its payload — a late completion could still create the booking", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({
      status: "EXPIRED", publicToken: null,
    })
    prisma.checkoutSession.count.mockResolvedValue(1) // still matches LATE_CLAIMABLE_WHERE
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    errSpy.mockRestore()
  })

  it("bounds both branches of the deferral to the 72h grace (#3369)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "EXPIRED", publicToken: null })
    prisma.checkoutSession.count.mockResolvedValue(0)
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    const where = prisma.checkoutSession.count.mock.calls[0][0].where
    expect(where.stripeSessionId).toBe("cs_early")
    expect(where.OR[0]).toMatchObject({ status: "EXPIRED", registrationId: null, payload: { not: "" } })
    const ticketCutoff = where.OR[0].OR[0].expiredAt.gte.getTime()
    expect(Math.abs(ticketCutoff - (Date.now() - 72 * 60 * 60 * 1000))).toBeLessThan(5000)
    expect(where.OR[0].OR[1]).toEqual({ expiredAt: null, expiresAt: { gte: expect.any(Date) } })
    const cutoff = where.OR[1].OR[0].expiredAt.gte.getTime()
    expect(where.OR[1].registrationId).toEqual({ not: null })
    expect(Math.abs(cutoff - (Date.now() - 72 * 60 * 60 * 1000))).toBeLessThan(5000)
    errSpy.mockRestore()
  })

  it("defers a ticket row inside the grace window while its payload is held (late completion could build a refunded booking)", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "EXPIRED", publicToken: null })
    prisma.checkoutSession.count.mockResolvedValue(1) // ticket row, payload held, inside grace
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    errSpy.mockRestore()
  })

  it("acknowledges when the EXPIRED row's payload is already scrubbed", async () => {
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({
      status: "EXPIRED", publicToken: null,
    })
    prisma.checkoutSession.count.mockResolvedValue(0) // payload scrubbed
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  })

  it("acknowledges when the checkout terminated without a registration (UNFULFILLED)", async () => {
    constructEvent.mockReturnValue(refundEvent())
    prisma.checkoutSession.findUnique.mockResolvedValue({ status: "UNFULFILLED", publicToken: null })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  })
})

it("no-ops when the registration is already CANCELLED", async () => {
  constructEvent.mockReturnValue({ type: "charge.dispute.created",
    data: { object: { id: "dp_2", payment_intent: "pi_4" } } })
  prisma.registration.findFirst.mockResolvedValue({ id: 13, eventId: 7, paymentStatus: "CANCELLED" })
  expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
  expect(prisma.registration.update).not.toHaveBeenCalled()
})

describe("existing-registration pay-now (staging.registrationId set)", () => {
  beforeEach(() => {
    // findUnique of the staging row returns a registration-linked row.
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 7, status: "OPEN", registrationId: 42, surchargeCents: 0, eventId: 3,
    })
    prisma.registration.findUnique.mockResolvedValue({
      id: 42, publicToken: "tok-42", totalAmount: "20.00", eventId: 3, paymentStatus: "PENDING",
    })
    prisma.registration.updateMany.mockResolvedValue({ count: 1 })
  })

  it("marks the registration PAID and stamps paymentRef, and backfills the staging token", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_pay", "pi_9", 2000))
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.registration.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 42, paymentStatus: "PENDING" },
      data: expect.objectContaining({ paymentStatus: "PAID", paymentRef: "pi_9" }),
    }))
    expect(prisma.checkoutSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 }, data: { publicToken: "tok-42" },
    }))
    expect(persistRegistration).not.toHaveBeenCalled()
  })

  it("AUD-6-11: keeps the money and alerts, no 500 loop, when the PaymentIntent is already on another booking (unique paymentRef)", async () => {
    prisma.registration.updateMany.mockRejectedValue({ code: "P2002" })
    constructEvent.mockReturnValue(completedEvent("cs_pay", "pi_9", 2000))
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("already linked"), expect.any(String))
    expect(prisma.checkoutSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 }, data: { status: "UNFULFILLED" },
    }))
    errSpy.mockRestore()
  })

  it("keeps the money and alerts when the registration is already settled by a DIFFERENT/absent charge (genuine double pay)", async () => {
    // reg has no paymentRef (e.g. bank-reconciled PAID) → this card charge is a
    // genuine second payment for an already-settled seat.
    prisma.registration.findUnique.mockResolvedValue({
      id: 42, publicToken: "tok-42", totalAmount: "20.00", eventId: 3, paymentRef: null,
    })
    prisma.registration.updateMany.mockResolvedValue({ count: 0 }) // already PAID
    constructEvent.mockReturnValue(completedEvent("cs_pay", "pi_9", 2000))
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalled()
    // still resolves the success page to the paid registration
    expect(prisma.checkoutSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 }, data: { publicToken: "tok-42" },
    }))
    errSpy.mockRestore()
  })

  it("does NOT alert on a same-session redelivery (row already PAID by THIS PaymentIntent) — only backfills the token ( parity)", async () => {
    // A prior pass marked the reg PAID with this PI then died before the token
    // write; Stripe redelivers. updateMany affects 0 rows, but reg.paymentRef ===
    // this PI, so it's the same charge — must NOT fire a false double-pay alert.
    prisma.registration.findUnique.mockResolvedValue({
      id: 42, publicToken: "tok-42", totalAmount: "20.00", eventId: 3, paymentRef: "pi_9",
    })
    prisma.registration.updateMany.mockResolvedValue({ count: 0 })
    constructEvent.mockReturnValue(completedEvent("cs_pay", "pi_9", 2000))
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(notifyStripeAlert).not.toHaveBeenCalled()
    // still backfills the token so the success page resolves to the paid reg
    expect(prisma.checkoutSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 }, data: { publicToken: "tok-42" },
    }))
    errSpy.mockRestore()
  })

  it("does not mark PAID on an amount mismatch — UNFULFILLED + alert, money kept", async () => {
    constructEvent.mockReturnValue(completedEvent("cs_pay", "pi_9", 1999)) // expected 2000
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.registration.updateMany).not.toHaveBeenCalled()
    expect(prisma.checkoutSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 }, data: { status: "UNFULFILLED" },
    }))
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/Charged 1999 \S+,/))
    errSpy.mockRestore()
  })
})

describe("#68 replayed event ids", () => {
  const stagedOpen = () => prisma.checkoutSession.findUnique.mockResolvedValue({
    id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
    payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
  })

  it("acks and skips the handler when the event id was already completed", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_dup" })
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.findUnique.mockResolvedValue({ completedAt: new Date() })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.checkoutSession.findUnique).not.toHaveBeenCalled()
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
  })

  it("answers a retryable 503 (not 200) while another delivery holds an unfinished claim", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_busy" })
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.findUnique.mockResolvedValue({ completedAt: null })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 503 })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
  })

  it("answers 503 (not 200) when the claim state cannot be read", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_unread" })
    prisma.stripeEvent.create.mockRejectedValue({ code: "P2002" })
    prisma.stripeEvent.updateMany.mockRejectedValue(new Error("down"))
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 503 })
    expect(persistRegistration).not.toHaveBeenCalled()
  })

  it("claims the id before the handler runs and keeps it after a 2xx result", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_new" })
    stagedOpen()
    prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
    persistRegistration.mockResolvedValue({ ok: true, ref: "REG-XYZ" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.stripeEvent.create).toHaveBeenCalledWith({ data: { id: "evt_new", processedAt: expect.any(Date), claimToken: expect.any(String) } })
  })

  const claimedToken = () => (prisma.stripeEvent.create.mock.calls[0][0] as { data: { claimToken: string } }).data.claimToken

  it("releases the claim and rethrows when the handler throws, so Stripe's retry is processed", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_fail" })
    prisma.checkoutSession.findUnique.mockRejectedValue(new Error("db down"))
    await expect(handleStripeWebhook("{}", "sig")).rejects.toThrow("db down")
    expect(prisma.stripeEvent.create).toHaveBeenCalledWith({ data: { id: "evt_fail", processedAt: expect.any(Date), claimToken: expect.any(String) } })
    expect(prisma.stripeEvent.deleteMany).toHaveBeenCalledWith({ where: { id: "evt_fail", claimToken: claimedToken() } })
  })

  it("releases the claim when the handler returns a non-2xx result", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_500" })
    stagedOpen()
    prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
    persistRegistration.mockRejectedValue(new Error("db blip"))
    jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 500 })
    expect(prisma.stripeEvent.deleteMany).toHaveBeenCalledWith({ where: { id: "evt_500", claimToken: claimedToken() } })
  })

  it("keeps the claim after a 2xx result", async () => {
    constructEvent.mockReturnValue({ ...completedEvent(), id: "evt_ok" })
    stagedOpen()
    prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
    persistRegistration.mockResolvedValue({ ok: true, ref: "REG-XYZ" })
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(prisma.stripeEvent.deleteMany).not.toHaveBeenCalled()
    expect(prisma.stripeEvent.updateMany).toHaveBeenCalledWith({ where: { id: "evt_ok", claimToken: claimedToken() }, data: { completedAt: expect.any(Date) } })
  })
})

describe("#69 currency check", () => {
  it("does not mark PAID when the amount matches but the currency differs", async () => {
    const ev = completedEvent("cs_c", "pi_c", 2000)
    ;(ev.data.object as Record<string, unknown>).currency = "usd"
    constructEvent.mockReturnValue(ev)
    prisma.checkoutSession.findUnique.mockResolvedValue({
      id: 5, eventId: 7, status: "OPEN", surchargeCents: 0,
      payload: "enc:" + JSON.stringify({ firstName: "A", totalAmount: 20, items: [], capacityChecks: [] }),
    })
    prisma.event.findUnique.mockResolvedValue({ id: 7, ticketTypes: [] })
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(await handleStripeWebhook("{}", "sig")).toEqual({ status: 200 })
    expect(persistRegistration).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("usd"))
    errSpy.mockRestore()
  })
})
