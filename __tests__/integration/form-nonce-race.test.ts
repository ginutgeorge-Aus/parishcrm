/** @jest-environment node */
// Real-Postgres race test for single-use form nonces (#1193, follow-up to #1175). Every other
// nonce test mocks Prisma; this fires parallel spends of one nonce through the real
// spendFormNonce and through persistRegistration, and checks Postgres lets exactly one win.
// Opt-in: runs only with INTEGRATION_DB=1 against a migrated, disposable database (see
// docs/integration-tests.md); skipped in the normal `npm test` run.

// Module scope: keeps this file's top-level names out of the shared global script scope.
export {}

jest.mock("server-only", () => ({}))
jest.mock("@/lib/email", () => ({ sendRegistrationConfirmationEmail: jest.fn().mockResolvedValue(undefined) }))

const RUN = process.env.INTEGRATION_DB === "1"
jest.setTimeout(60_000)

;(RUN ? describe : describe.skip)("form nonce races (real Postgres)", () => {
  let prisma: typeof import("@/lib/prisma").prisma
  let nonces: typeof import("@/lib/formNonce")
  let persist: typeof import("@/lib/eventRegistrationPersist")
  let include: typeof import("@/lib/eventCapacityInclude")
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const eventIds: number[] = []
  const nonceIds: string[] = []
  let seq = 0

  /**
   * A fresh unique nonce, tracked for cleanup.
   */
  function newNonce(): string {
    const n = `race-${tag}-${seq++}`
    nonceIds.push(n)
    return n
  }

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    nonces = await import("@/lib/formNonce")
    persist = await import("@/lib/eventRegistrationPersist")
    include = await import("@/lib/eventCapacityInclude")
  })

  afterAll(async () => {
    if (!prisma) return
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } })
    await prisma.formNonce.deleteMany({ where: { nonce: { in: nonceIds } } })
    await prisma.$disconnect()
  })

  it("10 parallel spends of one nonce: exactly one wins", async () => {
    const nonce = newNonce()
    const results = await Promise.all(Array.from({ length: 10 }, () => nonces.spendFormNonce(prisma, nonce)))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await prisma.formNonce.count({ where: { nonce } })).toBe(1)
  })

  it("a released nonce can be spent once more, again by exactly one racer", async () => {
    const nonce = newNonce()
    expect(await nonces.spendFormNonce(prisma, nonce)).toBe(true)
    await nonces.releaseFormNonce(nonce)
    const results = await Promise.all(Array.from({ length: 6 }, () => nonces.spendFormNonce(prisma, nonce)))
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it("8 parallel registrations carrying one nonce (distinct emails): exactly one registration", async () => {
    const event = await prisma.event.create({
      data: { title: `Nonce race ${tag}`, ticketTypes: { create: [{ name: "General", price: 0, capacity: 50 }] } },
    })
    eventIds.push(event.id)
    const full = await prisma.event.findUniqueOrThrow({ where: { id: event.id }, include: include.EVENT_CAPACITY_INCLUDE })
    const ticket = full.ticketTypes[0]
    const nonce = newNonce()
    const priced = (who: number): import("@/lib/eventRegistrationPricing").PricedRegistration => ({
      firstName: "Race",
      lastName: `Guest${who}`,
      email: `nonce-${tag}-${who}@example.com`,
      emailHash: `nonce-${tag}-${who}`,
      items: [{ ticketTypeId: ticket.id, quantity: 1, unitPrice: 0, attendeeNames: [`Guest ${who}`], perAttendeeAnswers: [undefined] }],
      totalAmount: 0,
      waivedCount: 0,
      capacityChecks: [{ ticketTypeId: ticket.id, quantity: 1, name: ticket.name }],
      formNonce: nonce,
    })
    // Tolerate losers that throw (e.g. a leaked serialization conflict) as well as ones that return { ok: false }.
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, who) =>
        persist.persistRegistration(full as never, priced(who), { paymentStatus: "PENDING" }).catch(() => ({ ok: false }))),
    )
    expect(results.filter((r: { ok: boolean }) => r.ok)).toHaveLength(1)
    expect(await prisma.registration.count({ where: { eventId: event.id } })).toBe(1)
  })
})
