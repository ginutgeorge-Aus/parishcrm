// Single-use form nonce behavior of createEventRegistration (#3312). Kept apart
// from eventRegistration.characterization.test.ts, which pins only the
// pre-#3312 pipeline.

jest.mock("@/lib/prisma", () => ({
  prisma: {
    event: { findUnique: jest.fn() },
    formNonce: { deleteMany: jest.fn(() => Promise.resolve({ count: 0 })) },
    $transaction: jest.fn(),
  },
}))
// Deterministic stand-ins for the real AES-256-GCM crypto — see
// the repo's canonical crypto mock pattern.
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  hmacEmail: jest.fn((v: string) => `hash:${v.trim().toLowerCase()}`),
}))
jest.mock("@/lib/formToken", () => ({
  verifyFormToken: jest.fn(() => "ok"),
  formTokenNonce: jest.fn(() => null),
  FORM_TOKEN_MAX_AGE_MS: 7_200_000,
}))
jest.mock("@/lib/turnstile", () => ({
  verifyTurnstile: jest.fn(() => Promise.resolve(true)),
}))
jest.mock("@/lib/rateLimit", () => ({
  rateLimit: jest.fn(() => true),
  rateLimitRefund: jest.fn(),
}))
jest.mock("@/lib/dbRateLimit", () => ({
  dbRateLimit: jest.fn(() => Promise.resolve(true)),
  dbRateLimitCharge: jest.fn(async () => ({ allowed: true, windowResetAt: null })),
}))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn(async () => ({ name: "Test Church", address: "", abn: "", email: "", website: "" })),
}))
jest.mock("@/lib/email", () => ({
  sendRegistrationConfirmationEmail: jest.fn(() => Promise.resolve()),
}))
jest.mock("@/lib/ics", () => ({
  buildIcs: jest.fn(() => "BEGIN:VCALENDAR..."),
  googleCalendarUrl: jest.fn(() => "https://calendar.google.com/render"),
}))
// The real generated client's module-level init (cuid2 salt via
// @noble/hashes) needs a WebCrypto TextEncoder that jsdom's test env doesn't
// provide — importing it for real crashes the suite before a single test
// runs. Same mock shape as __tests__/actions/reconciliation.test.ts.
jest.mock("@/lib/generated/prisma/client", () => ({
  Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } },
}))

import { createEventRegistration } from "@/lib/eventRegistration"
import { prisma } from "@/lib/prisma"
import { Prisma } from "@/lib/generated/prisma/client"
import { verifyFormToken, formTokenNonce } from "@/lib/formToken"
import { verifyTurnstile } from "@/lib/turnstile"
import { rateLimit } from "@/lib/rateLimit"
import { sendRegistrationConfirmationEmail } from "@/lib/email"

const findUnique = prisma.event.findUnique as jest.Mock
const $transaction = prisma.$transaction as jest.Mock
const verifyFormTokenMock = verifyFormToken as jest.Mock
const verifyTurnstileMock = verifyTurnstile as jest.Mock
const rateLimitMock = rateLimit as jest.Mock
const sendConfirmationMock = sendRegistrationConfirmationEmail as jest.Mock

// Mock transaction client passed into the `$transaction(async (tx) => {...})`
// callback — matches exactly the delegates the real callback body calls:
// tx.registration.findFirst/create, tx.registrationItem.aggregate/create.
let tx: {
  registration: { findFirst: jest.Mock; create: jest.Mock; count: jest.Mock }
  registrationItem: { aggregate: jest.Mock; create: jest.Mock }
  ticketType: { findUnique: jest.Mock }
  formNonce: { createMany: jest.Mock }
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    slug: "fete",
    title: "Spring Fete",
    isPublished: true,
    date: null,
    endDate: null,
    description: null,
    location: null,
    bankBsb: "062-000",
    bankAccount: "12345678",
    customQuestions: [],
    ticketTypes: [
      { id: 1, name: "Adult", price: 10, capacity: null, registrationItems: [] },
      { id: 2, name: "Child", price: 5, capacity: null, registrationItems: [] },
    ],
    ...overrides,
  }
}

function makeBody(overrides: Record<string, unknown> = {}) {
  return {
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    tickets: { "1": 2 },
    attendeeNames: { "1": ["Jane Doe", "John Doe"] },
    website: "",
    formToken: "irrelevant-because-mocked",
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  tx = {
    registration: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 1, publicToken: "REG-DEFAULT" }),
      count: jest.fn().mockResolvedValue(0),
    },
    registrationItem: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      create: jest.fn().mockResolvedValue({}),
    },
    // In-txn capacity re-read: every selected ticket type is
    // re-read now, including capacity-null (unlimited) ones — default
    // to unlimited so the fixtures' capacity-null ticket types (the common
    // case) don't spuriously sold-out; tests exercising a finite capacity
    // override this per-test.
    ticketType: { findUnique: jest.fn().mockResolvedValue({ capacity: null }) },
    formNonce: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  }
  $transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(tx))
  verifyFormTokenMock.mockReturnValue("ok")
  verifyTurnstileMock.mockResolvedValue(true)
  rateLimitMock.mockReturnValue(true)
  sendConfirmationMock.mockResolvedValue(undefined)
})

describe("createEventRegistration — single-use form nonce (#3312)", () => {
  const nonceMock = formTokenNonce as jest.Mock
  afterEach(() => nonceMock.mockReturnValue(null))

  it("first use spends the nonce and creates the registration", async () => {
    findUnique.mockResolvedValue(makeEvent())
    nonceMock.mockReturnValue("nonce-1")
    const result = await createEventRegistration("fete", makeBody(), "1.2.3.4")
    expect(result.ok).toBe(true)
    expect(tx.formNonce.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ nonce: "nonce-1" })] }))
    expect(tx.registration.create).toHaveBeenCalledTimes(1)
  })

  it("replayed nonce (already spent) is rejected and no registration is written", async () => {
    findUnique.mockResolvedValue(makeEvent())
    nonceMock.mockReturnValue("nonce-1")
    tx.formNonce.createMany.mockResolvedValue({ count: 0 })
    const result = await createEventRegistration("fete", makeBody({ email: "other@example.com" }), "1.2.3.4")
    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "This form was already submitted. Please refresh the page and try again.",
    })
    expect(tx.registration.create).not.toHaveBeenCalled()
  })

  it("a deduped submit still spends the nonce, so the token cannot be replayed with another email", async () => {
    findUnique.mockResolvedValue(makeEvent())
    nonceMock.mockReturnValue("nonce-1")
    tx.registration.findFirst.mockResolvedValue({ publicToken: "REG-OLD" })
    const result = await createEventRegistration("fete", makeBody(), "1.2.3.4")
    expect(result).toEqual({ ok: true, ref: "REG-OLD", duplicate: true })
    expect(tx.formNonce.createMany).toHaveBeenCalledTimes(1)
    expect(tx.registration.create).not.toHaveBeenCalled()
  })

  it("sold-out rejection happens before the nonce is spent, so the form stays retryable", async () => {
    findUnique.mockResolvedValue(makeEvent({ ticketTypes: [{ id: 1, name: "Adult", price: 10, capacity: 1, registrationItems: [] }] }))
    nonceMock.mockReturnValue("nonce-1")
    tx.ticketType.findUnique.mockResolvedValue({ capacity: 1 })
    tx.registrationItem.aggregate.mockResolvedValue({ _sum: { quantity: 1 } })
    const result = await createEventRegistration("fete", makeBody({ tickets: { "1": 1 }, attendeeNames: { "1": ["Jane Doe"] } }), "1.2.3.4")
    expect(result).toEqual({ ok: false, status: 400, error: "Adult tickets sold out" })
    expect(tx.formNonce.createMany).not.toHaveBeenCalled()
  })
})

