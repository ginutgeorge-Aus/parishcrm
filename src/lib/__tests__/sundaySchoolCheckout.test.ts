/** @jest-environment node */
jest.mock("@/lib/prisma", () => {
  const sundaySchoolRegistration = { findUnique: jest.fn(), updateMany: jest.fn() }
  // A DISTINCT delegate inside the transaction, so a write that escapes it is detectable.
  const txRegistration = { updateMany: jest.fn() }
  return { prisma: { sundaySchoolRegistration, txRegistration, $transaction: jest.fn((fn: (t: unknown) => unknown) => fn({ sundaySchoolRegistration: txRegistration })) } }
})
jest.mock("@/lib/notifications", () => ({ notifyStripeAlert: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))
const mockCardFee = jest.fn(async () => ({ pct: 1.7, fixedCents: 30 }))
jest.mock("@/lib/cardFeeSettings", () => ({ getCardFeeConfig: () => mockCardFee() }))
const create = jest.fn()
jest.mock("@/lib/stripe", () => ({ getStripe: () => ({ checkout: { sessions: { create } } }), stripeConfigured: () => true }))

import { prisma } from "@/lib/prisma"
import { notifyStripeAlert } from "@/lib/notifications"
import { logAuditTx } from "@/lib/audit"
import { STRIPE_CURRENCY, roundCentsForCurrency, toStripeAmount } from "@/lib/stripeAmount"
import { verifyPayToken } from "@/lib/sundaySchoolPayToken"
import { checkoutIdempotencyKey, completeSundaySchoolPayment, failSundaySchoolPayment, createSundaySchoolCheckoutSession, isSundaySchoolSession, replacementTokenAnchor } from "@/lib/sundaySchoolCheckout"

const reg = prisma.sundaySchoolRegistration as unknown as Record<string, jest.Mock>
const txReg = (prisma as unknown as { txRegistration: Record<string, jest.Mock> }).txRegistration

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(console, "error").mockImplementation(() => {})
})

const session = (over: Record<string, unknown> = {}) => ({
  id: "cs_1", amount_total: 5000, currency: STRIPE_CURRENCY, payment_intent: "pi_1",
  metadata: { sundaySchoolRegistrationId: "41" }, ...over,
}) as never

describe("isSundaySchoolSession", () => {
  it("is true only with the registration metadata", () => {
    expect(isSundaySchoolSession({ metadata: { sundaySchoolRegistrationId: "1" } })).toBe(true)
    expect(isSundaySchoolSession({ metadata: { eventId: "1" } })).toBe(false)
    expect(isSundaySchoolSession({ metadata: null })).toBe(false)
  })
})

describe("checkoutIdempotencyKey", () => {
  it("is shared by the first session and its retries, and keyed on the expired session for a replacement", () => {
    expect(checkoutIdempotencyKey(41)).toBe(checkoutIdempotencyKey(41))
    expect(checkoutIdempotencyKey(41, "cs_old")).toBe(checkoutIdempotencyKey(41, "cs_old"))
    expect(checkoutIdempotencyKey(41, "cs_old")).not.toBe(checkoutIdempotencyKey(41))
    expect(checkoutIdempotencyKey(41, "cs_old")).not.toBe(checkoutIdempotencyKey(41, "cs_other"))
  })
})

describe("createSundaySchoolCheckoutSession", () => {
  it("charges per-child price x child count with return URLs on the given origin and the metadata on both objects", async () => {
    create.mockResolvedValue({ id: "cs_9", url: "https://checkout.stripe.com/c/pay/cs_9" })
    const out = await createSundaySchoolCheckoutSession({ id: 41, perChildCents: 2500, childCount: 2 }, "https://crm.example.com", "key-1")
    expect(out).toEqual({ id: "cs_9", url: "https://checkout.stripe.com/c/pay/cs_9" })
    const args = create.mock.calls[0][0]
    expect(args.line_items[0]).toMatchObject({ quantity: 2, price_data: { unit_amount: 2500 } })
    // Net 5000c grossed up at 1.7% + 30c: total round(5030/0.983)=5117, fee 117c (rounded to what the currency can charge), as a separate line.
    const fee = roundCentsForCurrency(117)
    expect(args.line_items[1]).toMatchObject({ quantity: 1, price_data: { unit_amount: toStripeAmount(fee), product_data: { name: "Card processing fee" } } })
    expect(args.metadata.sundaySchoolSurchargeCents).toBe(String(fee))
    expect(args.success_url).toBe("https://crm.example.com/sundayschoolform/success?paid=1")
    // The cancel URL carries only a signed token naming the registration: no amount or reference a client could edit.
    const cancel = new URL(args.cancel_url)
    expect(cancel.origin + cancel.pathname).toBe("https://crm.example.com/sundayschoolform/success")
    expect([...cancel.searchParams.keys()].sort()).toEqual(["paid", "t"])
    expect(cancel.searchParams.get("paid")).toBe("0")
    expect(verifyPayToken(cancel.searchParams.get("t"))).toBe(41)
    expect(args.allowed_payment_method_types).toEqual(["card"])
    expect(args.expires_at).toBeUndefined()
    expect(create.mock.calls[0][1]).toEqual({ idempotencyKey: `key-1-fee${fee}` }) // surcharge is part of the key
    expect(args.metadata).toEqual({ sundaySchoolRegistrationId: "41", sundaySchoolSurchargeCents: String(fee) })
    expect(args.payment_intent_data.metadata).toEqual(args.metadata)
  })

  it("refuses to open card checkout when the fee is below the card minimum", async () => {
    await expect(createSundaySchoolCheckoutSession({ id: 41, perChildCents: 49, childCount: 3 }, "https://crm.example.com", "k")).rejects.toThrow("below the card minimum")
    expect(create).not.toHaveBeenCalled()
  })

  it("keeps the cancel_url identical on a later call for a registration created a day ago", async () => {
    create.mockResolvedValue({ id: "cs_9", url: "https://checkout.stripe.com/c/pay/cs_9" })
    const reg = { id: 41, perChildCents: 2500, childCount: 2, createdAt: new Date("2026-12-01T00:00:00Z") }
    await createSundaySchoolCheckoutSession(reg, "https://crm.example.com", "k")
    jest.useFakeTimers().setSystemTime(Date.now() + 3_600_000)
    try { await createSundaySchoolCheckoutSession(reg, "https://crm.example.com", "k") } finally { jest.useRealTimers() }
    expect(create.mock.calls[1][0].cancel_url).toBe(create.mock.calls[0][0].cancel_url)
  })

  it("builds an identical cancel_url on every call for one registration, so a retry under the same idempotency key matches", async () => {
    create.mockResolvedValue({ id: "cs_9", url: "https://checkout.stripe.com/c/pay/cs_9" })
    const reg = { id: 41, perChildCents: 2500, childCount: 2, createdAt: new Date(Date.now() - 86_400_000) }
    await createSundaySchoolCheckoutSession(reg, "https://crm.example.com", "k")
    jest.useFakeTimers().setSystemTime(Date.now() + 3_600_000)
    try { await createSundaySchoolCheckoutSession(reg, "https://crm.example.com", "k") } finally { jest.useRealTimers() }
    expect(create.mock.calls[1][0].cancel_url).toBe(create.mock.calls[0][0].cancel_url)
  })

  it("uses a different idempotency key when the card-fee rate changes, so Stripe never sees one key with two param sets", async () => {
    create.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" })
    const reg = { id: 41, perChildCents: 2500, childCount: 2 }
    await createSundaySchoolCheckoutSession(reg, "https://crm.example.com", "key-1")
    // 5% moves the rounded surcharge even for whole-unit currencies (295c -> 300c vs 117c -> 100c).
    mockCardFee.mockResolvedValueOnce({ pct: 5, fixedCents: 30 })
    await createSundaySchoolCheckoutSession(reg, "https://crm.example.com", "key-1")
    const [a, b] = create.mock.calls.map((c) => c[1].idempotencyKey)
    expect(a).toBe(`key-1-fee${roundCentsForCurrency(117)}`)
    expect(b).toBe(`key-1-fee${roundCentsForCurrency(295)}`)
    expect(b).not.toBe(a)
  })

  it("leaves the key untouched when there is no surcharge", async () => {
    create.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" })
    mockCardFee.mockResolvedValueOnce({ pct: 0, fixedCents: 0 })
    await createSundaySchoolCheckoutSession({ id: 41, perChildCents: 2500, childCount: 2 }, "https://crm.example.com", "key-1")
    expect(create.mock.calls[0][1]).toEqual({ idempotencyKey: "key-1" })
  })

  it("throws when Stripe returns no URL", async () => {
    create.mockResolvedValue({ id: "cs_9", url: null })
    await expect(createSundaySchoolCheckoutSession({ id: 1, perChildCents: 100, childCount: 1 }, "https://x.example", "key-2")).rejects.toThrow("no checkout URL")
  })
})

describe("completeSundaySchoolPayment with card fee", () => {
  it("marks paid when the charge is the stored fee plus the metadata surcharge, and rejects the bare fee", async () => {
    reg.findUnique.mockResolvedValue({ id: 41, status: "PENDING", paymentStatus: "UNPAID", feeCents: 5000, stripeSessionId: "cs_1" })
    txReg.updateMany.mockResolvedValue({ count: 1 })
    const surcharge = roundCentsForCurrency(117)
    const meta = { sundaySchoolRegistrationId: "41", sundaySchoolSurchargeCents: String(surcharge) }
    await completeSundaySchoolPayment(session({ amount_total: toStripeAmount(5000 + surcharge), metadata: meta }))
    expect(txReg.updateMany).toHaveBeenCalledTimes(1)
    txReg.updateMany.mockClear()
    await completeSundaySchoolPayment(session({ amount_total: toStripeAmount(5000), metadata: meta }))
    expect(txReg.updateMany).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalled()
  })
})

describe("completeSundaySchoolPayment", () => {
  const row = { id: 41, status: "PENDING", paymentStatus: "UNPAID", feeCents: 5000, stripeSessionId: "cs_1" }

  it("marks the registration PAID once with the PaymentIntent and an audit row", async () => {
    reg.findUnique.mockResolvedValue(row)
    txReg.updateMany.mockResolvedValue({ count: 1 })
    expect(await completeSundaySchoolPayment(session())).toEqual({ status: 200 })
    expect(txReg.updateMany).toHaveBeenCalledWith({
      where: { id: 41, paymentStatus: "UNPAID", status: { not: "REJECTED" } }, data: { paymentStatus: "PAID", paymentMethod: "CARD", paymentRef: "pi_1" },
    })
    expect(reg.updateMany).not.toHaveBeenCalled() // the write went through the transaction client, not the root one
    expect(logAuditTx).toHaveBeenCalledWith({ sundaySchoolRegistration: txReg }, null, "SS_REGISTRATION_PAID_CARD", "SundaySchoolRegistration", 41, { feeCents: 5000, surchargeCents: 0 })
  })

  it("rolls the PAID flip back with its audit row when the audit write fails, so a retry re-runs both", async () => {
    reg.findUnique.mockResolvedValue(row)
    txReg.updateMany.mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit fail"))
    await expect(completeSundaySchoolPayment(session())).rejects.toThrow("audit fail")
  })

  it("is a no-op for an already-paid registration", async () => {
    reg.findUnique.mockResolvedValue({ ...row, paymentStatus: "PAID" })
    expect(await completeSundaySchoolPayment(session())).toEqual({ status: 200 })
    expect(txReg.updateMany).not.toHaveBeenCalled()
  })

  it("writes no second audit row when a concurrent delivery already won", async () => {
    reg.findUnique.mockResolvedValueOnce(row).mockResolvedValueOnce({ paymentStatus: "PAID" })
    txReg.updateMany.mockResolvedValue({ count: 0 })
    await completeSundaySchoolPayment(session())
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(notifyStripeAlert).not.toHaveBeenCalled()
  })

  it("alerts ops when the guarded write matches nothing and the row is not PAID (rejected between read and write)", async () => {
    reg.findUnique.mockResolvedValueOnce(row).mockResolvedValueOnce({ paymentStatus: "UNPAID" })
    txReg.updateMany.mockResolvedValue({ count: 0 })
    expect(await completeSundaySchoolPayment(session())).toEqual({ status: 200 })
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("could not mark paid"), expect.stringContaining("41"))
  })

  it("alerts ops and does not mark a REJECTED registration paid", async () => {
    reg.findUnique.mockResolvedValue({ ...row, status: "REJECTED" })
    expect(await completeSundaySchoolPayment(session())).toEqual({ status: 200 })
    expect(txReg.updateMany).not.toHaveBeenCalled()
    expect(reg.updateMany).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("rejected registration"), expect.stringContaining("41"))
  })

  it("still marks an APPROVED registration paid", async () => {
    reg.findUnique.mockResolvedValue({ ...row, status: "APPROVED" })
    txReg.updateMany.mockResolvedValue({ count: 1 })
    await completeSundaySchoolPayment(session())
    expect(txReg.updateMany).toHaveBeenCalled()
  })

  it("alerts and does not mark paid when the amount differs", async () => {
    reg.findUnique.mockResolvedValue(row)
    expect(await completeSundaySchoolPayment(session({ amount_total: 100 }))).toEqual({ status: 200 })
    expect(txReg.updateMany).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("amount mismatch"), expect.any(String))
  })

  it("alerts and does not mark paid when the currency differs", async () => {
    reg.findUnique.mockResolvedValue(row)
    await completeSundaySchoolPayment(session({ currency: "xxx" }))
    expect(txReg.updateMany).not.toHaveBeenCalled()
  })

  it("alerts when the session id is not the one stored on the registration", async () => {
    reg.findUnique.mockResolvedValue({ ...row, stripeSessionId: "cs_other" })
    await completeSundaySchoolPayment(session())
    expect(txReg.updateMany).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("no matching registration"), expect.any(String))
  })

  it("alerts when the registration is gone or the id is not a number", async () => {
    reg.findUnique.mockResolvedValue(null)
    await completeSundaySchoolPayment(session())
    await completeSundaySchoolPayment(session({ metadata: { sundaySchoolRegistrationId: "abc" } }))
    expect(notifyStripeAlert).toHaveBeenCalledTimes(2)
    expect(txReg.updateMany).not.toHaveBeenCalled()
  })
})

describe("failSundaySchoolPayment", () => {
  const row = { id: 41, paymentStatus: "UNPAID", stripeSessionId: "cs_1" }

  it("writes an audit row in a transaction and alerts ops, leaving the registration unpaid", async () => {
    reg.findUnique.mockResolvedValue(row)
    expect(await failSundaySchoolPayment(session())).toEqual({ status: 200 })
    expect(logAuditTx).toHaveBeenCalledWith({ sundaySchoolRegistration: txReg }, null, "SS_REGISTRATION_PAYMENT_FAILED", "SundaySchoolRegistration", 41, { sessionId: "cs_1" })
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("failed"), expect.stringContaining("41"))
    expect(txReg.updateMany).not.toHaveBeenCalled()
  })

  it("does nothing for a registration that is already paid", async () => {
    reg.findUnique.mockResolvedValue({ ...row, paymentStatus: "PAID" })
    await failSundaySchoolPayment(session())
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(notifyStripeAlert).not.toHaveBeenCalled()
  })

  it("alerts when no registration matches the session", async () => {
    reg.findUnique.mockResolvedValue({ ...row, stripeSessionId: "cs_other" })
    await failSundaySchoolPayment(session())
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(notifyStripeAlert).toHaveBeenCalledWith(expect.stringContaining("no matching registration"), expect.any(String))
  })
})

describe("replacementTokenAnchor", () => {
  const now = new Date("2026-12-18T10:30:00Z")
  it("lifts a long-expired session to the start of today so the cancel link stays usable", () => {
    expect(replacementTokenAnchor(new Date("2026-11-02T00:00:00Z"), now).toISOString()).toBe("2026-12-18T00:00:00.000Z")
  })
  it("keeps a later expiry as is", () => {
    const later = new Date("2026-12-18T20:00:00Z")
    expect(replacementTokenAnchor(later, now)).toEqual(later)
  })
})
