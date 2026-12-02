/** @jest-environment node */
// Real-Postgres test for the AUD-6-13 CHECK constraints and the AUD-6-11 unique paymentRef
// (migrations 20261205000000 / 000100 / 000200). Prisma does not model CHECKs, so only a real
// database proves them: each bad write must be refused, and the boundary value the app allows
// must still be accepted. Opt-in: runs only with INTEGRATION_DB=1 against a migrated, disposable
// database (see docs/integration-tests.md); skipped in the normal `npm test` run.

// Module scope: keeps this file's top-level names out of the shared global script scope.
export {}

jest.mock("server-only", () => ({}))

const RUN = process.env.INTEGRATION_DB === "1"
jest.setTimeout(60_000)

;(RUN ? describe : describe.skip)("DB CHECK constraints + unique paymentRef (real Postgres)", () => {
  let prisma: typeof import("@/lib/prisma").prisma
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  // Far-future year: cannot collide with real classes in a reused local database.
  const YEAR = 2090 + Math.floor(Math.random() * 9)
  let seq = 0
  let eventId: number
  let ticketTypeId: number
  let registrationId: number
  let serviceTypeId: number
  let classId: number
  let examId: number
  let personId: number
  let familyId: number
  let fundraiserId: number

  /**
   * Creates a registration for the test event.
   * @param paymentRef - Stripe PaymentIntent id, or null for a non-card booking
   */
  async function newRegistration(paymentRef: string | null) {
    const n = seq++
    return prisma.registration.create({
      data: {
        eventId, publicToken: `chk-${tag}-${n}`, firstName: "Check", lastName: `Guest${n}`,
        email: `chk-${tag}-${n}@example.com`, totalAmount: 0, paymentRef,
      },
      select: { id: true },
    })
  }

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    const event = await prisma.event.create({
      data: { title: `Check event ${tag}`, ticketTypes: { create: [{ name: "General", price: 0 }] } },
      select: { id: true, ticketTypes: { select: { id: true } } },
    })
    eventId = event.id
    ticketTypeId = event.ticketTypes[0].id
    registrationId = (await newRegistration(null)).id
    serviceTypeId = (await prisma.serviceType.create({ data: { name: `Check service ${tag}` } })).id
    classId = (await prisma.sundaySchoolClass.create({ data: { year: YEAR, name: `Check class ${tag}`, level: 1 } })).id
    examId = (await prisma.sundaySchoolExam.create({
      data: { classId, year: YEAR, name: "Check exam", date: new Date(Date.UTC(YEAR, 2, 1)), totalMarks: "10" },
    })).id
    familyId = (await prisma.family.create({ data: { name: `Check family ${tag}` } })).id
    personId = (await prisma.person.create({ data: { familyId, firstName: "Check", lastName: "Child" } })).id
    fundraiserId = (await prisma.fundraiser.create({ data: { eventId, name: "Check fundraiser", unitPrice: "5.00" } })).id
  })

  afterAll(async () => {
    if (!prisma) return
    // Event cascade removes ticket types, registrations, items and the fundraiser + entries.
    await prisma.event.deleteMany({ where: { id: eventId } })
    await prisma.sundaySchoolClass.deleteMany({ where: { id: classId } })
    await prisma.serviceHeadcount.deleteMany({ where: { serviceTypeId } })
    await prisma.serviceType.deleteMany({ where: { id: serviceTypeId } })
    await prisma.person.deleteMany({ where: { id: personId } })
    await prisma.family.deleteMany({ where: { id: familyId } })
    await prisma.$disconnect()
  })

  /**
   * Creates a fundraiser entry for an outside buyer.
   * @param quantity - units bought
   * @param unitPrice - price snapshot
   */
  function fundraiserEntry(quantity: number, unitPrice: string) {
    const n = seq++
    return prisma.fundraiserEntry.create({
      data: { fundraiserId, outsideName: `Buyer ${n}`, quantity, unitPrice, publicToken: `chk-f-${tag}-${n}`, bankRef: `CHK${tag}${n}` },
      select: { id: true },
    })
  }

  /**
   * Creates a registration item on the shared registration.
   * @param quantity - tickets
   * @param unitPrice - price snapshot
   */
  function registrationItem(quantity: number, unitPrice: string) {
    return prisma.registrationItem.create({ data: { registrationId, ticketTypeId, quantity, unitPrice }, select: { id: true } })
  }

  it("RegistrationItem: rejects quantity 0 and a negative price, accepts quantity 1 at price 0", async () => {
    await expect(registrationItem(0, "0")).rejects.toThrow(/RegistrationItem_quantity_check/)
    await expect(registrationItem(1, "-0.01")).rejects.toThrow(/RegistrationItem_unitPrice_check/)
    await expect(registrationItem(1, "0")).resolves.toEqual({ id: expect.any(Number) })
  })

  it("ServiceHeadcount: rejects negative adults or children, accepts zeros", async () => {
    const day = (d: number) => new Date(Date.UTC(YEAR, 0, d))
    await expect(prisma.serviceHeadcount.create({ data: { serviceDate: day(1), serviceTypeId, adults: -1, children: 0 } }))
      .rejects.toThrow(/ServiceHeadcount_counts_check/)
    await expect(prisma.serviceHeadcount.create({ data: { serviceDate: day(2), serviceTypeId, adults: 0, children: -1 } }))
      .rejects.toThrow(/ServiceHeadcount_counts_check/)
    await expect(prisma.serviceHeadcount.create({ data: { serviceDate: day(3), serviceTypeId, adults: 0, children: 0 }, select: { id: true } }))
      .resolves.toEqual({ id: expect.any(Number) })
  })

  it("SundaySchoolExam: rejects totalMarks 0 on update", async () => {
    await expect(prisma.sundaySchoolExam.update({ where: { id: examId }, data: { totalMarks: "0" } }))
      .rejects.toThrow(/SundaySchoolExam_totalMarks_check/)
  })

  it("SundaySchoolExamResult: rejects a negative score, accepts 0", async () => {
    await expect(prisma.sundaySchoolExamResult.create({ data: { examId, personId, score: "-1" } }))
      .rejects.toThrow(/SundaySchoolExamResult_score_check/)
    await expect(prisma.sundaySchoolExamResult.create({ data: { examId, personId, score: "0" }, select: { id: true } }))
      .resolves.toEqual({ id: expect.any(Number) })
  })

  it("FundraiserEntry: rejects quantity 0 and a negative price, accepts quantity 1 at price 0", async () => {
    await expect(fundraiserEntry(0, "5.00")).rejects.toThrow(/FundraiserEntry_quantity_check/)
    await expect(fundraiserEntry(1, "-5.00")).rejects.toThrow(/FundraiserEntry_unitPrice_check/)
    await expect(fundraiserEntry(1, "0")).resolves.toEqual({ id: expect.any(Number) })
  })

  it("Registration.paymentRef: one PaymentIntent backs one booking; NULL repeats freely", async () => {
    const pi = `pi_chk_${tag}`
    await newRegistration(pi)
    await expect(newRegistration(pi)).rejects.toMatchObject({ code: "P2002" })
    await expect(newRegistration(null)).resolves.toEqual({ id: expect.any(Number) })
    await expect(newRegistration(null)).resolves.toEqual({ id: expect.any(Number) })
  })
})
