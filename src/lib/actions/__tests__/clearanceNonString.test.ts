/** @jest-environment node */
jest.mock("@/lib/featureFlags")
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/crypto", () => ({ encrypt: jest.fn((v: string) => v), safeDecrypt: jest.fn((v: string) => v) }))
jest.mock("@/lib/demoMode", () => ({ assertNotDemo: jest.fn(() => null), isDemoMode: jest.fn(() => false) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    // A malformed id must never reach the DB: a lookup would throw.
    personClearance: { findUnique: jest.fn(() => { throw new Error("DB reached with bad id") }) },
    $transaction: jest.fn(),
  },
}))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { verifyClearance, unverifyClearance } from "@/lib/actions/clearance"

const T = "2026-09-30T01:02:03.000Z"

describe("clearance id with non-string input", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(auth as jest.Mock).mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })

  it.each([undefined, null, 5, {}, ["abc"]])("verifyClearance and unverifyClearance return Not found for %j", async (v) => {
    await expect(verifyClearance(v as unknown as string, T)).resolves.toEqual({ error: "Not found" })
    await expect(unverifyClearance(v as unknown as string, T)).resolves.toEqual({ error: "Not found" })
    expect(prisma.personClearance.findUnique).not.toHaveBeenCalled()
  })
})
