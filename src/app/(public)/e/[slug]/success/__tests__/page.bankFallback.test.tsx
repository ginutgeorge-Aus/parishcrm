import { render } from "@testing-library/react"

jest.mock("@/lib/prisma", () => ({
  prisma: { event: { findUnique: jest.fn() }, registration: { findFirst: jest.fn() } },
}))
jest.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND") } }))
jest.mock("next/headers", () => ({ headers: jest.fn().mockResolvedValue(new Map()) }))
jest.mock("@/lib/clientIp", () => ({ rateKeyFromHeaders: () => "ip" }))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn(() => Promise.resolve(true)) }))
jest.mock("@/lib/stripe", () => ({ stripeConfigured: jest.fn(() => false) }))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn().mockResolvedValue({ name: "Test Church", email: "office@example.com" }),
}))
jest.mock("@/components/QrCode", () => ({ QrCode: () => null }))
jest.mock("../PayNowButton", () => ({ PayNowButton: ({ feeLabel }: { feeLabel?: string | null }) => <div>PAY_NOW_MARKER fee={feeLabel ?? "none"}</div> }))
jest.mock("@/lib/fundraiserCheckout", () => ({ fundraiserSurchargeCents: jest.fn().mockResolvedValue(0) }))

import { prisma } from "@/lib/prisma"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { stripeConfigured } from "@/lib/stripe"
import { fundraiserSurchargeCents } from "@/lib/fundraiserCheckout"
import SuccessPage from "../page"

const event = (bank: { bankBsb: string | null; bankAccount: string | null }) => ({
  id: 1, title: "Feast", isPublished: true, ...bank,
  date: null, endDate: null, description: null, location: null,
  familyWaiverEnabled: false, familyWaiverThreshold: 4, organizers: [],
  onlinePaymentEnabled: false, passCardFee: false,
})
const registration = {
  paymentStatus: "PENDING", paymentRef: null, publicToken: "tok1", totalAmount: "25.00",
  firstName: "A", lastName: "B", items: [],
}

const renderPage = async (extra: { dup?: string; mail?: string } = {}) => {
  const ui = await SuccessPage({
    params: Promise.resolve({ slug: "feast" }),
    searchParams: Promise.resolve({ ref: "REG-0123456789AB", ...extra }),
  })
  return render(ui).container.textContent ?? ""
}

beforeEach(() => {
  ;(prisma.registration.findFirst as jest.Mock).mockResolvedValue(registration)
})

it("blank BSB and account: shows the office-will-send sentence, no bank block", async () => {
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(event({ bankBsb: null, bankAccount: "  " }))
  const text = await renderPage()
  expect(text).toContain("The church office will send you payment details.")
  expect(text).not.toContain("Bank transfer details")
  expect(text).not.toContain("Account number")
  // Amount sits right after its label in the notice, so the summary's own $25.00 can't satisfy this.
  expect(text).toMatch(/Amount owed:?\s*\$25\.00/)
})

it("blank bank, card unavailable: shows the amount owed alongside the office-will-send sentence", async () => {
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(event({ bankBsb: null, bankAccount: null }))
  const text = await renderPage()
  expect(text).toContain("Amount owed")
  expect(text).toContain("$25.00")
})

it("bank details set: shows the bank block", async () => {
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(event({ bankBsb: "012-345", bankAccount: "99887766" }))
  const text = await renderPage()
  expect(text).toContain("Bank transfer details")
  expect(text).toContain("012-345")
  expect(text).toContain("99887766")
  expect(text).not.toContain("The church office will send you payment details.")
})

it("blank bank but card works: Pay Now shown, no office-will-send sentence", async () => {
  ;(stripeConfigured as jest.Mock).mockReturnValue(true)
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({ ...event({ bankBsb: null, bankAccount: null }), onlinePaymentEnabled: true })
  const text = await renderPage()
  expect(text).toContain("PAY_NOW_MARKER")
  expect(text).not.toContain("The church office will send you payment details.")
  ;(stripeConfigured as jest.Mock).mockReturnValue(false)
})

it("?mail=0 shows the confirmation-not-sent notice; absent or duplicate does not", async () => {
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(event({ bankBsb: "012-345", bankAccount: "99887766" }))
  expect(await renderPage({ mail: "0" })).toContain("A confirmation email may not have been sent.")
  expect(await renderPage()).not.toContain("A confirmation email may not have been sent.")
  expect(await renderPage({ mail: "0", dup: "1" })).not.toContain("A confirmation email may not have been sent.")
})

it("blank church email: no dangling 'Contact us at' and no empty footer paragraph (AUD-8-60)", async () => {
  const { getChurchSettings } = jest.requireMock("@/lib/churchSettings") as { getChurchSettings: jest.Mock }
  getChurchSettings.mockResolvedValueOnce({ name: "Test Church", email: "" })
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(event({ bankBsb: "012-345", bankAccount: "99887766" }))
  const text = await renderPage({ mail: "0" })
  expect(text).not.toMatch(/contact us at\s*(\.|$)/i)
  expect(text).not.toContain("Questions? Contact us at")
  expect(text).toContain("A confirmation email may not have been sent.")
})

it("malformed ref: not-found notice before the throttle or any registration lookup", async () => {
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue(event({ bankBsb: "123-456", bankAccount: "999" }))
  ;(prisma.registration.findFirst as jest.Mock).mockClear()
  ;(dbRateLimit as jest.Mock).mockClear()
  for (const ref of ["tok1", "REG-0123456789AB\n", "REG-1"]) {
    const ui = await SuccessPage({ params: Promise.resolve({ slug: "feast" }), searchParams: Promise.resolve({ ref }) })
    expect(render(ui).container.textContent).not.toContain("Your reference")
  }
  expect(dbRateLimit).not.toHaveBeenCalled()
  expect(prisma.registration.findFirst).not.toHaveBeenCalled()
})

it("passes the exact card fee on the registration total to the pay-now button", async () => {
  ;(stripeConfigured as jest.Mock).mockReturnValue(true)
  ;(fundraiserSurchargeCents as jest.Mock).mockResolvedValue(123)
  ;(prisma.event.findUnique as jest.Mock).mockResolvedValue({
    ...event({ bankBsb: "012-345", bankAccount: "99887766" }), onlinePaymentEnabled: true, passCardFee: true,
  })
  const text = await renderPage()
  expect(fundraiserSurchargeCents).toHaveBeenCalledWith(2500, true)
  expect(text).toContain("fee=$1.23")
})
