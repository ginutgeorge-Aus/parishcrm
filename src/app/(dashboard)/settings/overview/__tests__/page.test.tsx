/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

jest.mock("next/navigation", () => ({ redirect: jest.fn((to: string) => { throw new Error(`NEXT_REDIRECT ${to}`) }) }))
jest.mock("@/auth", () => ({ getSession: jest.fn() }))
jest.mock("@/lib/featureFlags", () => ({ getEnabledFeatures: jest.fn().mockResolvedValue(new Set(["memberships", "events"])) }))

import { getSession } from "@/auth"
import { FEATURES } from "@/lib/features"
import OverviewPage from "@/app/(dashboard)/settings/overview/page"

const mockAuth = getSession as unknown as jest.Mock

it("redirects non-admins", async () => {
  mockAuth.mockResolvedValue({ user: { role: "PASTOR" } })
  await expect(OverviewPage()).rejects.toThrow(/^NEXT_REDIRECT \/$/)
})

it("shows a described card per visible area, skipping itself, with the features count", async () => {
  mockAuth.mockResolvedValue({ user: { role: "ADMIN" } })
  render(await OverviewPage())
  expect(screen.getByRole("link", { name: /Branding/ })).toHaveAttribute("href", "/settings/branding")
  expect(screen.getByText("Logo, favicon and the look of emails and receipts.")).toBeInTheDocument()
  expect(screen.getByRole("link", { name: /Members/ })).toBeInTheDocument()
  expect(screen.queryByRole("link", { name: /Receipts/ })).toBeNull()
  expect(screen.queryByRole("link", { name: /Overview/ })).toBeNull()
  expect(screen.getByText(`2 of ${FEATURES.length} on`)).toBeInTheDocument()
})
