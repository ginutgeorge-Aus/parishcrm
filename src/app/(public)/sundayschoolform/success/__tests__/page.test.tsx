import { render, screen } from "@testing-library/react"

jest.mock("@/lib/appConfig", () => ({ APP_LOCALE: "en-AU", APP_CURRENCY: "AUD" }))
jest.mock("@/lib/sundaySchoolPaymentSettings", () => ({ readSundaySchoolPaymentSettings: jest.fn() }))
jest.mock("@/lib/prisma", () => ({ prisma: { sundaySchoolRegistration: { findUnique: jest.fn() } } }))
jest.mock("@/lib/actions/sundaySchoolRegistration", () => ({ retrySundaySchoolCardPayment: jest.fn() }))
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }))

import { prisma } from "@/lib/prisma"
import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import { issuePayToken } from "@/lib/sundaySchoolPayToken"
import SundaySchoolFormSuccessPage from "../page"

const read = readSundaySchoolPaymentSettings as jest.Mock
const findReg = prisma.sundaySchoolRegistration.findUnique as jest.Mock
const renderPage = async (q: Record<string, string>) => render(await SundaySchoolFormSuccessPage({ searchParams: Promise.resolve(q) }))
const bankRow = { id: 41, paymentMethod: "BANK_TRANSFER", paymentStatus: "UNPAID", feeCents: 5000 }
const cardRow = { id: 41, paymentMethod: "CARD", paymentStatus: "UNPAID", feeCents: 5000 }

beforeEach(() => {
  jest.clearAllMocks()
  read.mockResolvedValue({ bankBsb: "000-000", bankAccount: "12345678" })
  findReg.mockResolvedValue(bankRow)
})

it("shows the plain thank-you with no payment details by default, reading nothing", async () => {
  await renderPage({})
  expect(screen.getByText(/nothing further you need to do/)).toBeInTheDocument()
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
  expect(read).not.toHaveBeenCalled()
  expect(findReg).not.toHaveBeenCalled()
})

it("takes the reference and amount from the stored row the token names, not from the URL", async () => {
  // A hostile URL: the token names registration 41 (fee 5000); the injected ref/amt are ignored.
  await renderPage({ method: "bank", t: issuePayToken(41), ref: "SS-999", amt: "1" })
  expect(findReg).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 41 } }))
  const box = screen.getByTestId("bank-details")
  expect(box).toHaveTextContent("000-000")
  expect(box).toHaveTextContent("12345678")
  expect(box).toHaveTextContent("$50.00")
  expect(box).toHaveTextContent("SS-41")
  expect(box).not.toHaveTextContent("SS-999")
})

it("says the office will send details when no bank account is set", async () => {
  read.mockResolvedValue({ bankBsb: "", bankAccount: "" })
  await renderPage({ method: "bank", t: issuePayToken(41) })
  expect(screen.getByTestId("bank-details")).toHaveTextContent("office will send you payment details")
})

it.each([["a forged token", "x.y"], ["a bare reference", "SS-41"], ["nothing", ""]])("shows no bank details for %s", async (_n, t) => {
  await renderPage({ method: "bank", t })
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
  expect(findReg).not.toHaveBeenCalled()
})

it("shows no bank details when the stored registration is a card one", async () => {
  findReg.mockResolvedValue(cardRow)
  await renderPage({ method: "bank", t: issuePayToken(41) })
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
})

it("offers only a card retry, never bank details, to a parent who backed out of card payment", async () => {
  findReg.mockResolvedValue(cardRow)
  await renderPage({ paid: "0", t: issuePayToken(41) })
  expect(screen.getByRole("status")).toHaveTextContent("not completed")
  expect(screen.getByRole("button", { name: "Try card payment again" })).toBeInTheDocument()
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
  expect(read).not.toHaveBeenCalled()
})

it("offers no retry when the cancelled registration was already paid or the token is bad", async () => {
  findReg.mockResolvedValue({ ...cardRow, paymentStatus: "PAID" })
  const { unmount } = await renderPage({ paid: "0", t: issuePayToken(41) })
  expect(screen.queryByRole("button", { name: "Try card payment again" })).not.toBeInTheDocument()
  unmount()
  await renderPage({ paid: "0", t: "forged" })
  expect(screen.queryByRole("button", { name: "Try card payment again" })).not.toBeInTheDocument()
})

it("offers no card retry and no bank details for a rejected registration", async () => {
  findReg.mockResolvedValue({ ...cardRow, status: "REJECTED" })
  const { unmount } = await renderPage({ paid: "0", t: issuePayToken(41) })
  expect(screen.queryByRole("button", { name: "Try card payment again" })).not.toBeInTheDocument()
  expect(screen.queryByText(/will contact you about paying/)).not.toBeInTheDocument()
  unmount()
  findReg.mockResolvedValue({ ...bankRow, status: "REJECTED" })
  await renderPage({ method: "bank", t: issuePayToken(41) })
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
})

it("tells the parent a supplied but invalid or expired payment link is not valid, instead of 'nothing further to do'", async () => {
  await renderPage({ method: "bank", t: "forged.token" })
  expect(screen.getByText(/not valid or has expired/)).toBeInTheDocument()
  expect(screen.queryByText(/nothing further/)).not.toBeInTheDocument()
})

it("treats an empty ?t= as an invalid link", async () => {
  await renderPage({ method: "bank", t: "" })
  expect(screen.getByText(/not valid or has expired/)).toBeInTheDocument()
  expect(screen.queryByText(/nothing further/)).not.toBeInTheDocument()
})

it("says the card payment is being confirmed after a paid return", async () => {
  await renderPage({ paid: "1" })
  expect(screen.getByText(/being confirmed/)).toBeInTheDocument()
})
