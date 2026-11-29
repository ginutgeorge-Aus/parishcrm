/** @jest-environment node */
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }))
jest.mock("@/lib/clientIp", () => ({ resolveClientIp: jest.fn(() => ({ ip: "1.1.1.1", key: "1.1.1.1" })) }))
jest.mock("@/lib/rosterConfirm", () => ({ applyRosterResponse: jest.fn() }))
const redirect = jest.fn((url: string) => { throw new Error(`REDIRECT:${url}`) })
jest.mock("next/navigation", () => ({ redirect: (u: string) => redirect(u) }))

import { applyRosterResponse } from "@/lib/rosterConfirm"
import { respondToRoster } from "@/lib/actions/rosterRespond"

const apply = applyRosterResponse as jest.Mock
const VALID = "a".repeat(10) + "." + "b".repeat(10)

beforeEach(() => jest.clearAllMocks())

it("applies a well-formed token then redirects back to the page", async () => {
  await expect(respondToRoster(VALID)).rejects.toThrow(`REDIRECT:/roster/respond/${encodeURIComponent(VALID)}`)
  expect(apply).toHaveBeenCalledWith(VALID, { ip: "1.1.1.1", key: "1.1.1.1" })
})

it("does not apply a malformed token but still redirects", async () => {
  await expect(respondToRoster("bad token")).rejects.toThrow("REDIRECT:/roster/respond/bad%20token")
  expect(apply).not.toHaveBeenCalled()
})

it("a non-string token is refused as a no-op (no apply, no redirect)", async () => {
  await expect(respondToRoster({ $ne: null } as unknown as string)).resolves.toBeUndefined()
  expect(apply).not.toHaveBeenCalled()
  expect(redirect).not.toHaveBeenCalled()
})
