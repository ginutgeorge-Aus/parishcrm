/** @jest-environment node */
jest.mock("@/lib/prisma", () => ({ prisma: { appSetting: { findMany: jest.fn() } } }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))
jest.mock("@/lib/stripe", () => ({ stripeConfigured: jest.fn() }))

import { prisma } from "@/lib/prisma"
import { stripeConfigured } from "@/lib/stripe"
import { parseFeePerChildCents, readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { registrationFeeCents, paymentReference } from "@/lib/sundaySchoolPayment"

const findMany = prisma.appSetting.findMany as jest.Mock
const rows = (o: Record<string, string>) => Object.entries(o).map(([key, value]) => ({ key, value }))

describe("parseFeePerChildCents", () => {
  it.each([["25.00", 2500], ["25", 2500], ["0.50", 50], ["", 0], [undefined, 0], ["abc", 0], ["-1", 0], ["1000.01", 0], ["1000", 100000]])("%p -> %p", (raw, cents) => {
    expect(parseFeePerChildCents(raw as string | undefined)).toBe(cents)
  })
})

describe("readSundaySchoolPaymentSettings", () => {
  beforeEach(() => { jest.clearAllMocks(); (stripeConfigured as jest.Mock).mockReturnValue(true) })

  it("requires payment only when a fee is set and some way to pay exists", async () => {
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "25" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ feePerChildCents: 2500, cardAvailable: true, bankAvailable: false, paymentRequired: true })
  })

  it("does not offer card for a legacy per-child fee below Stripe's minimum (bank stays available)", async () => {
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "0.30", sundaySchoolBankBsb: "000-000", sundaySchoolBankAccount: "12345678" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ feePerChildCents: 30, cardAvailable: false, bankAvailable: true, paymentRequired: true })
  })

  it("keeps payment required (blocking the form) with Stripe on for a legacy low fee with no bank details, never a free registration", async () => {
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "0.30" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ cardAvailable: false, bankAvailable: false, paymentRequired: true })
  })

  it("offers bank transfer only with both BSB and account number", async () => {
    ;(stripeConfigured as jest.Mock).mockReturnValue(false)
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "25", sundaySchoolBankBsb: "000-000" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ bankAvailable: false, paymentRequired: false })
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "25", sundaySchoolBankBsb: "000-000", sundaySchoolBankAccount: "123" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ bankAvailable: true, paymentRequired: true })
  })

  it("reads the optional bank account name, trimmed, defaulting to empty", async () => {
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "25", sundaySchoolBankBsb: "000-000", sundaySchoolBankAccount: "123", sundaySchoolBankAccountName: "  St Mark Church  " }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ bankAccountName: "St Mark Church", bankAvailable: true })
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "25", sundaySchoolBankBsb: "000-000", sundaySchoolBankAccount: "123" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ bankAccountName: "", bankAvailable: true })
  })

  it("requires both BSB and account number for bank transfer to be offered (name alone is not enough)", async () => {
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "25", sundaySchoolBankAccountName: "Only a name" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ bankAvailable: false })
  })

  it("asks for no payment when the fee is blank or zero", async () => {
    findMany.mockResolvedValue(rows({ sundaySchoolFeePerChild: "0", sundaySchoolBankBsb: "000-000", sundaySchoolBankAccount: "123" }))
    expect(await readSundaySchoolPaymentSettings()).toMatchObject({ paymentRequired: false })
  })

  it("throws when the DB read fails, so a caller can never mistake it for \"no fee\"", async () => {
    findMany.mockRejectedValue(new Error("db down"))
    await expect(readSundaySchoolPaymentSettings()).rejects.toThrow("db down")
  })
})

describe("sundaySchoolPayment helpers", () => {
  it("computes the total fee per child and a bank reference", () => {
    expect(registrationFeeCents(2500, 3)).toBe(7500)
    expect(paymentReference(42)).toBe("SS-42")
  })
})
