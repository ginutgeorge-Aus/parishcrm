import { render, screen } from "@testing-library/react"

jest.mock("@/lib/appConfig", () => ({ APP_LOCALE: "en-AU", APP_CURRENCY: "AUD" }))
jest.mock("@/lib/sundaySchoolPaymentSettings", () => ({ readSundaySchoolPaymentSettings: jest.fn() }))

import { readSundaySchoolPaymentSettings } from "@/lib/sundaySchoolPaymentSettings"
import SundaySchoolFormSuccessPage from "../page"

const read = readSundaySchoolPaymentSettings as jest.Mock
const renderPage = async (q: Record<string, string>) => render(await SundaySchoolFormSuccessPage({ searchParams: Promise.resolve(q) }))

beforeEach(() => read.mockResolvedValue({ bankBsb: "000-000", bankAccount: "12345678" }))

it("shows the plain thank-you with no payment details by default", async () => {
  await renderPage({})
  expect(screen.getByText(/nothing further you need to do/)).toBeInTheDocument()
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
  expect(read).not.toHaveBeenCalled()
})

it("shows the bank details from settings with the reference and amount for a bank transfer", async () => {
  await renderPage({ method: "bank", ref: "SS-41", amt: "5000" })
  const box = screen.getByTestId("bank-details")
  expect(box).toHaveTextContent("000-000")
  expect(box).toHaveTextContent("12345678")
  expect(box).toHaveTextContent("$50.00")
  expect(box).toHaveTextContent("SS-41")
})

it("says the office will send details when no bank account is set", async () => {
  read.mockResolvedValue({ bankBsb: "", bankAccount: "" })
  await renderPage({ method: "bank", ref: "SS-41", amt: "5000" })
  expect(screen.getByTestId("bank-details")).toHaveTextContent("office will send you payment details")
})

it("ignores a malformed reference or amount instead of printing it", async () => {
  await renderPage({ method: "bank", ref: "<script>", amt: "abc" })
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
})

it("tells a parent who backed out of card payment the fee is unpaid, without offering a bank transfer staff cannot reconcile", async () => {
  await renderPage({ paid: "0", ref: "SS-7", amt: "5000" })
  expect(screen.getByRole("status")).toHaveTextContent("not completed")
  expect(screen.queryByTestId("bank-details")).not.toBeInTheDocument()
})

it("says the card payment is being confirmed after a paid return", async () => {
  await renderPage({ paid: "1" })
  expect(screen.getByText(/being confirmed/)).toBeInTheDocument()
})
