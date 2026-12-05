import { randomBytes } from "node:crypto"
import { isPublicToken, PUBLIC_TOKEN_RES, type PublicTokenKind } from "@/lib/publicToken"
import { mintRegistrationToken } from "@/lib/registrationLink"
import { mintRosterFeedToken } from "@/lib/rosterFeed"

const b64 = (n: number) => randomBytes(n).toString("base64url")

// Generators are mirrored here (not imported) where the real one is server-only or needs the DB.
const minted: Record<PublicTokenKind, () => string> = {
  registration: mintRegistrationToken,
  fundraiser: () => b64(18),
  volunteer: () => b64(18),
  venueCalendar: () => b64(24),
  familyInvite: () => b64(32),
  rosterFeed: mintRosterFeedToken,
  rosterRespond: () => `${b64(20)}.${b64(32)}`,
}

describe("isPublicToken", () => {
  it.each(Object.keys(minted) as PublicTokenKind[])("accepts what the %s generator mints", (kind) => {
    for (let i = 0; i < 50; i++) expect(isPublicToken(kind, minted[kind]())).toBe(true)
  })

  it.each(Object.keys(PUBLIC_TOKEN_RES) as PublicTokenKind[])("rejects non-strings and junk for %s", (kind) => {
    for (const v of [undefined, null, 1, {}, [], { not: "" }, ["a"], "", " ", "a/b", "a b", "a\n", "../x", "%00", "x".repeat(600)]) {
      expect(isPublicToken(kind, v)).toBe(false)
    }
  })

  it("rejects a valid token with a trailing line terminator", () => {
    for (const kind of Object.keys(minted) as PublicTokenKind[]) {
      const t = minted[kind]()
      for (const tail of ["\n", "\r", "\u2028", "\r\n"]) expect(isPublicToken(kind, t + tail)).toBe(false)
    }
  })

  it("accepts only canonical family-invite last chars (2 unused bits)", () => {
    for (const c of "048AEIMQUYcgkosw") expect(isPublicToken("familyInvite", "a".repeat(42) + c)).toBe(true)
    for (const c of "BCDFZaz1359_-") expect(isPublicToken("familyInvite", "a".repeat(42) + c)).toBe(false)
  })

  it("enforces each kind's own length and alphabet", () => {
    expect(isPublicToken("volunteer", "a".repeat(23))).toBe(false)
    expect(isPublicToken("volunteer", "a".repeat(25))).toBe(false)
    expect(isPublicToken("venueCalendar", "a".repeat(31))).toBe(false)
    expect(isPublicToken("venueCalendar", "a".repeat(33))).toBe(false)
    expect(isPublicToken("familyInvite", "a".repeat(42))).toBe(false)
    expect(isPublicToken("familyInvite", "a".repeat(44))).toBe(false)
    expect(isPublicToken("rosterFeed", "a".repeat(31) + "+")).toBe(false)
    expect(isPublicToken("registration", "REG-abcdef012345")).toBe(false)
    expect(isPublicToken("registration", "REG-ABC")).toBe(false)
    expect(isPublicToken("fundraiser", "a".repeat(65))).toBe(false)
    expect(isPublicToken("rosterRespond", "nodot")).toBe(false)
  })
})
