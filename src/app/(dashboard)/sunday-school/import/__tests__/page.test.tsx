import { render, screen } from "@testing-library/react"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn((to: string) => { throw new Error(`redirect:${to}`) }) }))
jest.mock("@/lib/sundaySchoolYearLock", () => ({ lockedYears: jest.fn() }))
jest.mock("@/components/sunday-school/EnrolImportClient", () => ({
  EnrolImportClient: ({ year }: { year: number }) => <div>client-{year}</div>,
}))

import { auth } from "@/auth"
import { lockedYears } from "@/lib/sundaySchoolYearLock"
import Page from "../page"

const props = (year?: string) => ({ searchParams: Promise.resolve({ year }) })

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  ;(lockedYears as jest.Mock).mockResolvedValue(new Set())
})

describe("ImportEnrolmentsPage", () => {
  it("redirects users who cannot manage Sunday School", async () => {
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "2", role: "VIEWER" } })
    await expect(Page(props("2026"))).rejects.toThrow("redirect:/sunday-school")
    expect(lockedYears).not.toHaveBeenCalled()
  })
  it("redirects to the class list when the year is locked", async () => {
    ;(lockedYears as jest.Mock).mockResolvedValue(new Set([2026]))
    await expect(Page(props("2026"))).rejects.toThrow("redirect:/sunday-school?year=2026")
  })
  it("renders the import client for the requested year", async () => {
    render(await Page(props("2026")))
    expect(screen.getByRole("heading", { name: "Import enrolments for 2026" })).toBeInTheDocument()
    expect(screen.getByText("client-2026")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Sunday School" })).toHaveAttribute("href", "/sunday-school?year=2026")
  })
})
