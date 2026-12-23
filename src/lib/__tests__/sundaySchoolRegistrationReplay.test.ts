/** @jest-environment node */
// Replay and retry paths of the Sunday School card payment: a rejected registration must never reopen payment.
jest.mock("next/cache", () => ({ revalidatePath: jest.fn(), unstable_cache: (fn: () => unknown) => fn }))
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }))
jest.mock("@/lib/prisma", () => ({ prisma: { sundaySchoolRegistration: { findUnique: jest.fn(), update: jest.fn() } } }))
jest.mock("@/lib/guardedAction", () => ({
  pgIdArg: jest.requireActual("zod").z.number(),
  guardedAction: jest.fn(async (_cfg: unknown, args: unknown[], fn: (ctx: unknown, a: unknown[]) => unknown) => fn({}, args)),
}))
jest.mock("@/lib/featureFlags", () => ({ featureGuard: jest.fn(async () => null) }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/clientIp", () => ({ resolveClientIp: jest.fn(() => ({ ip: "1.1.1.1", key: "k" })) }))
jest.mock("@/lib/crypto", () => ({ hmacEmail: (e: string) => `h:${e}`, hmacMobile: jest.fn(), encrypt: jest.fn(), decrypt: jest.fn() }))
jest.mock("@/lib/sundaySchoolRegistrationSchema", () => ({
  MAX_REGISTRATION_CHILDREN: 8,
  personNameKey: jest.fn(),
  submittedParentsSchema: { safeParse: () => ({ success: true }) },
  sundaySchoolRegistrationSchema: { safeParse: () => ({ success: true, data: { parents: [{ email: "dad@example.com" }] } }) },
}))
const retrieve = jest.fn()
const stripeCreate = jest.fn()
jest.mock("@/lib/stripe", () => ({ stripeConfigured: () => true, getStripe: () => ({ checkout: { sessions: { retrieve, create: stripeCreate } } }) }))
jest.mock("@/lib/trustedBaseUrl", () => ({ trustedBaseUrl: () => "https://crm.example.com" }))
jest.mock("@/lib/cardFeeSettings", () => ({ getCardFeeConfig: jest.fn(async () => ({ pct: 1.7, fixedCents: 30 })) }))

import { roundCentsForCurrency } from "@/lib/stripeAmount"
import { prisma } from "@/lib/prisma"
import { issuePayToken, verifyPayToken } from "@/lib/sundaySchoolPayToken"
import { retrySundaySchoolCardPayment, submitSundaySchoolRegistration } from "@/lib/actions/sundaySchoolRegistration"

const reg = prisma.sundaySchoolRegistration as unknown as Record<string, jest.Mock>
const stored = (over: Record<string, unknown> = {}) => ({
  id: 41, emailHash: "h:dad@example.com", childCount: 2, paymentMethod: "CARD", paymentStatus: "UNPAID", feeCents: 5000,
  stripeSessionId: "cs_old", status: "PENDING", createdAt: new Date("2026-12-01T00:00:00Z"), ...over,
})
const submit = () => submitSundaySchoolRegistration({ payload: {}, idempotencyKey: "abcdefabcdefabcdef" })

beforeEach(() => jest.clearAllMocks())

describe("idempotent replay of a submit", () => {
  it.each([["CARD"], ["BANK_TRANSFER"]])("refuses a rejected unpaid %s registration without touching Stripe or reopening bank details", async (paymentMethod) => {
    reg.findUnique.mockResolvedValue(stored({ status: "REJECTED", paymentMethod }))
    const res = await submit()
    expect(res).toEqual({ error: expect.stringContaining("no longer open for payment") })
    expect(retrieve).not.toHaveBeenCalled()
    expect(stripeCreate).not.toHaveBeenCalled()
  })

  it("still replays a pending unpaid card registration to its open checkout", async () => {
    reg.findUnique.mockResolvedValue(stored())
    retrieve.mockResolvedValue({ status: "open", url: "https://checkout.stripe.com/c/pay/cs_old" })
    expect(await submit()).toMatchObject({ next: "https://checkout.stripe.com/c/pay/cs_old" })
  })
})

describe("retrySundaySchoolCardPayment", () => {
  it("refuses a rejected registration", async () => {
    reg.findUnique.mockResolvedValue(stored({ status: "REJECTED" }))
    const res = await retrySundaySchoolCardPayment(issuePayToken(41))
    expect(res).toEqual({ error: expect.stringContaining("not valid") })
    expect(stripeCreate).not.toHaveBeenCalled()
  })

  it("replaces an expired session with a cancel link that is usable now, not anchored on the old expiry", async () => {
    reg.findUnique.mockResolvedValue(stored())
    // Expired more than 30 days ago: a token anchored on that expiry would already be dead.
    retrieve.mockResolvedValue({ status: "expired", expires_at: Math.floor(new Date("2026-01-01T00:00:00Z").getTime() / 1000) })
    stripeCreate.mockResolvedValue({ id: "cs_new", url: "https://checkout.stripe.com/c/pay/cs_new" })
    const res = await retrySundaySchoolCardPayment(issuePayToken(41))
    expect(res).toMatchObject({ next: "https://checkout.stripe.com/c/pay/cs_new" })
    expect(stripeCreate.mock.calls[0][1]).toEqual({ idempotencyKey: ["ss-reg", 41, "after", "cs_old"].join("-") + `-fee${roundCentsForCurrency(117)}` })
    const t = new URL(stripeCreate.mock.calls[0][0].cancel_url).searchParams.get("t")
    expect(verifyPayToken(t)).toBe(41)
  })
})
