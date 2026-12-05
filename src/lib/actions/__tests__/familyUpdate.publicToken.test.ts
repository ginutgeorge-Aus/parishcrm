/** @jest-environment node */
import { submitFamilyUpdate } from "../familyUpdate"
import { prisma } from "@/lib/prisma"
import { rateLimit } from "@/lib/rateLimit"

jest.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: () => new Proxy({}, { get: () => jest.fn() }) }),
}))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "9.9.9.9" }) }))
jest.mock("@/auth", () => ({ auth: jest.fn() }))

const payload = {} as never

describe("submitFamilyUpdate token shape", () => {
  it.each([
    ["wrong length", "t"],
    ["bad alphabet", "!".repeat(43)],
    ["object", { not: "" }],
    ["array", ["I".repeat(43)]],
    ["empty", ""],
    ["oversized", "I".repeat(5000)],
  ])("rejects a %s token before the rate limiter or any DB access", async (_label, token) => {
    const res = await submitFamilyUpdate({ token: token as string, payload } as never)
    expect(res).toEqual({ error: "This link is no longer valid." })
    expect(rateLimit).not.toHaveBeenCalled()
    expect((prisma as unknown as Record<string, Record<string, jest.Mock>>).familyUpdateInvite.findUnique).not.toHaveBeenCalled()
  })
})
