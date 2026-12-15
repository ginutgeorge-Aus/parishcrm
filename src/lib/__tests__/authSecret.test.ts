/** @jest-environment node */
import { getAuthSecret } from "@/lib/authSecret"

describe("getAuthSecret", () => {
  const saved = { a: process.env.AUTH_SECRET, n: process.env.NEXTAUTH_SECRET }
  afterEach(() => {
    for (const [k, v] of [["AUTH_SECRET", saved.a], ["NEXTAUTH_SECRET", saved.n]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it("prefers AUTH_SECRET", () => {
    process.env.AUTH_SECRET = "primary"
    process.env.NEXTAUTH_SECRET = "legacy"
    expect(getAuthSecret()).toBe("primary")
  })

  it("falls back to NEXTAUTH_SECRET", () => {
    delete process.env.AUTH_SECRET
    process.env.NEXTAUTH_SECRET = "legacy"
    expect(getAuthSecret()).toBe("legacy")
  })

  it("returns undefined when neither is set", () => {
    delete process.env.AUTH_SECRET
    delete process.env.NEXTAUTH_SECRET
    expect(getAuthSecret()).toBeUndefined()
  })
})
