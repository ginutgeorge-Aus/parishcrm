import { render, screen } from "@testing-library/react"
import MembershipDetailPage from "../page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: jest.fn(() => {
    throw new Error("REDIRECT")
  }),
  notFound: jest.fn(() => {
    throw new Error("NOT_FOUND")
  }),
}))
jest.mock("@/lib/crypto", () => ({
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  safeDecrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
  encrypt: jest.fn((v: string) => `enc:${v}`),
}))
jest.mock("@/lib/prisma", () => ({ prisma: { membershipApplication: { findUnique: jest.fn() } } }))
jest.mock("@/lib/membershipSettings", () => ({ getMembershipSettings: jest.fn() }))
jest.mock("@/lib/actions/membership", () => ({ findMembershipMatches: jest.fn() }))
jest.mock("../ReviewPanel", () => ({ ReviewPanel: () => null }))

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
})

it("anonymised application still renders the retained review outcome", async () => {
  ;(prisma.membershipApplication.findUnique as jest.Mock).mockResolvedValue({
    id: 3,
    status: "REJECTED",
    anonymizedAt: new Date("2026-11-01T00:00:00Z"),
    reviewedAt: new Date("2026-10-01T00:00:00Z"),
    reviewedBy: { name: "Admin User" },
    reviewNote: "enc:Duplicate application",
    linkedFamily: null,
    payload: "",
    signature: "",
  })
  render(await MembershipDetailPage({ params: Promise.resolve({ id: "3" }) }))
  expect(screen.getByRole("heading", { level: 1, name: "Application redacted" })).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Back to applications" })).toHaveAttribute("href", "/memberships")
  const outcome = screen.getByLabelText("Review outcome")
  expect(outcome).toHaveTextContent("Rejected by Admin User")
  expect(outcome).toHaveTextContent("Note: Duplicate application")
})
