/** @jest-environment node */
const authMock = jest.fn()
jest.mock("@/auth", () => ({ auth: () => authMock() }))

import { sessionUserId } from "@/lib/sessionUserId"

describe("sessionUserId", () => {
  it("returns the numeric id of a valid session", async () => {
    authMock.mockResolvedValue({ user: { id: "7" } })
    await expect(sessionUserId()).resolves.toBe(7)
  })

  it.each([null, { user: {} }, { user: { id: "7abc" } }])("returns null for %j", async (s) => {
    authMock.mockResolvedValue(s)
    await expect(sessionUserId()).resolves.toBeNull()
  })
})
