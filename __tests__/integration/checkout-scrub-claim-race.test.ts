/** @jest-environment node */
// Real-Postgres race test for the late-claim vs payload-scrub race (StMarkCRM#3369 item 3).
// An EXPIRED checkout row keeps its staged payload for PAYLOAD_GRACE_MS so a late paid
// confirmation can still build the booking; sweepExpiredCheckouts then scrubs the payload.
// The mocked suites only assert the arguments of those two conditional UPDATEs; this fires
// the real signed webhook and the real sweep at the same instant and checks the row ends
// in one consistent state (claimed with exactly one registration, or unclaimed and
// never half-booked). Opt-in: runs only with INTEGRATION_DB=1 against a migrated,
// disposable database (see docs/integration-tests.md); skipped in the normal `npm test` run.

// Module scope: keeps this file's top-level names out of the shared global script scope.
export {}

jest.mock("server-only", () => ({}))
jest.mock("@/lib/email", () => ({ sendRegistrationConfirmationEmail: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/notifications", () => ({
  notifyStripeAlert: jest.fn().mockResolvedValue(undefined),
  notifyFailedLogin: jest.fn().mockResolvedValue(undefined),
}))

// The paid-session check compares against the configured app currency, so derive it rather than hardcode.
const { STRIPE_CURRENCY } = require("@/lib/stripeAmount") as typeof import("@/lib/stripeAmount")
const RUN = process.env.INTEGRATION_DB === "1"
jest.setTimeout(120_000)

;(RUN ? describe : describe.skip)("late claim vs payload scrub (real Postgres)", () => {
  let prisma: typeof import("@/lib/prisma").prisma
  let handleStripeWebhook: typeof import("@/lib/stripeCheckout").handleStripeWebhook
  let sweepExpiredCheckouts: typeof import("@/lib/checkoutSweep").sweepExpiredCheckouts
  let PAYLOAD_GRACE_MS: number
  let encrypt: typeof import("@/lib/crypto").encrypt
  let getStripe: typeof import("@/lib/stripe").getStripe
  let apiVersion: string
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const secret = "whsec_scrub_race_secret"
  const eventIds: number[] = []
  let seq = 0
  const saved = { key: process.env.STRIPE_SECRET_KEY, secret: process.env.STRIPE_WEBHOOK_SECRET }

  /**
   * Stages an event, ticket type and an EXPIRED checkout row still holding its payload,
   * and returns a signed paid delivery for it.
   * @param expiredAt - when the sweep marked the row EXPIRED (the grace window runs from here)
   */
  async function stageExpired(expiredAt: Date) {
    const n = seq++
    const event = await prisma.event.create({
      data: { title: `Scrub race ${tag}-${n}`, ticketTypes: { create: [{ name: "General", price: "10.00", capacity: 5 }] } },
      include: { ticketTypes: true },
    })
    eventIds.push(event.id)
    const ticket = event.ticketTypes[0]
    const priced = {
      firstName: "Pat",
      lastName: "Payer",
      email: `scrub-${tag}-${n}@example.com`,
      emailHash: `scrub-race-${tag}-${n}`,
      items: [{ ticketTypeId: ticket.id, quantity: 1, unitPrice: 10, attendeeNames: ["Pat Payer"], perAttendeeAnswers: [undefined] }],
      totalAmount: 10,
      waivedCount: 0,
      capacityChecks: [{ ticketTypeId: ticket.id, quantity: 1, name: ticket.name }],
    }
    const sessionId = `cs_test_scrub_${tag}_${n}`
    await prisma.checkoutSession.create({
      data: {
        stripeSessionId: sessionId,
        eventId: event.id,
        payload: encrypt(JSON.stringify(priced)),
        totalAmount: "10.00",
        status: "EXPIRED",
        expiresAt: new Date(expiredAt.getTime() - 3_600_000),
        expiredAt,
      },
    })
    const payload = JSON.stringify({
      id: `evt_test_scrub_${tag}_${n}`,
      object: "event",
      api_version: apiVersion,
      type: "checkout.session.completed",
      data: { object: { id: sessionId, object: "checkout.session", payment_status: "paid", payment_intent: `pi_test_scrub_${tag}_${n}`, currency: STRIPE_CURRENCY, amount_total: 1000, payment_link: null, metadata: {} } },
    })
    const header = getStripe().webhooks.generateTestHeaderString({ payload, secret })
    return { eventId: event.id, sessionId, payload, header }
  }

  /**
   * Reads the row and its registrations after the race settles.
   * @param staged - the staged delivery from stageExpired
   */
  async function outcome(staged: { eventId: number; sessionId: string }) {
    const row = await prisma.checkoutSession.findUniqueOrThrow({ where: { stripeSessionId: staged.sessionId } })
    const regs = await prisma.registration.findMany({ where: { eventId: staged.eventId } })
    return { row, regs }
  }

  beforeAll(async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_race_fake"
    process.env.STRIPE_WEBHOOK_SECRET = secret
    ;({ prisma } = await import("@/lib/prisma"))
    ;({ handleStripeWebhook } = await import("@/lib/stripeCheckout"))
    ;({ sweepExpiredCheckouts, PAYLOAD_GRACE_MS } = await import("@/lib/checkoutSweep"))
    ;({ encrypt } = await import("@/lib/crypto"))
    ;({ getStripe } = await import("@/lib/stripe"))
    apiVersion = (await import("@/lib/stripe")).STRIPE_API_VERSION
  })

  afterAll(async () => {
    process.env.STRIPE_SECRET_KEY = saved.key
    process.env.STRIPE_WEBHOOK_SECRET = saved.secret
    if (!prisma) return
    // CheckoutSession.eventId is Restrict, so remove those rows first.
    await prisma.checkoutSession.deleteMany({ where: { eventId: { in: eventIds } } })
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } })
    await prisma.$disconnect()
  })

  it("inside the grace window the late claim wins and the sweep leaves the payload alone", async () => {
    const staged = await stageExpired(new Date(Date.now() - 3_600_000))
    const [res] = await Promise.all([handleStripeWebhook(staged.payload, staged.header), sweepExpiredCheckouts()])
    expect(res.status).toBe(200)
    const { row, regs } = await outcome(staged)
    expect(regs).toHaveLength(1)
    expect(regs[0].paymentStatus).toBe("PAID")
    expect(row.status).toBe("COMPLETED")
  })

  it("past the grace window the sweep scrubs and the late claim books nothing", async () => {
    const staged = await stageExpired(new Date(Date.now() - PAYLOAD_GRACE_MS - 3_600_000))
    const [res] = await Promise.all([handleStripeWebhook(staged.payload, staged.header), sweepExpiredCheckouts()])
    expect(res.status).toBe(200) // acked with an ops alert, never a 5xx redelivery loop
    const { row, regs } = await outcome(staged)
    expect(regs).toHaveLength(0)
    expect(row.status).toBe("EXPIRED")
    expect(row.payload).toBe("")
  })

  it("at the window edge the row always ends consistent, never half-booked", async () => {
    // The window closes a few ms after staging, so claim and scrub genuinely contend.
    for (const offsetMs of [0, 15, 30, 60, 120]) {
      const staged = await stageExpired(new Date(Date.now() - PAYLOAD_GRACE_MS + offsetMs))
      const [res] = await Promise.all([handleStripeWebhook(staged.payload, staged.header), sweepExpiredCheckouts()])
      expect(res.status).toBe(200)
      const { row, regs } = await outcome(staged)
      expect(regs.length).toBeLessThanOrEqual(1)
      if (regs.length === 1) {
        // Claimed: the booking exists exactly when the row is COMPLETED.
        expect(row.status).toBe("COMPLETED")
        expect(regs[0].paymentStatus).toBe("PAID")
      } else {
        // Unclaimed: no registration and the row was not flipped to COMPLETED.
        expect(row.status).toBe("EXPIRED")
      }
    }
  })
})
