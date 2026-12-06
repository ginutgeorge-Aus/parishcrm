/** @jest-environment node */
jest.mock("@/lib/featureFlags")
import { submitMembershipApplication } from "@/lib/actions/membership"
import { prisma } from "@/lib/prisma"
import { featureGuard } from "@/lib/featureFlags"
import { PUBLIC_FEATURE_OFF_MESSAGE } from "@/lib/features"
import { rateLimit } from "@/lib/rateLimit"

jest.mock("@/lib/prisma", () => ({ prisma: { membershipApplication: { create: jest.fn().mockResolvedValue({ id: 1 }) } } }))
jest.mock("@/lib/turnstile", () => ({ verifyTurnstile: jest.fn().mockResolvedValue(true) }))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn().mockResolvedValue(true) }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn().mockReturnValue(true) }))
jest.mock("@/lib/email", () => ({ sendMembershipNotificationEmail: jest.fn().mockResolvedValue(undefined) }))
// pdfkit is heavy and irrelevant to the action's validation logic; stub the
// renderer so the fire-and-forget PDF build doesn't run real pdfkit in tests.
jest.mock("@/lib/pdf/MembershipPdf", () => ({ renderMembershipPdf: jest.fn().mockResolvedValue(Buffer.from("%PDF")) }))
// membership.ts imports @/auth (for approve/reject); mock it so next-auth ESM
// isn't require()'d when this suite loads the module.
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/membershipSettings", () => ({ getMembershipSettings: jest.fn().mockResolvedValue({ parishFields: false, minDues: null }) }))
jest.mock("@/lib/letterSettings", () => ({ getLetterSettings: jest.fn().mockResolvedValue({ signerTitle: "" }) }))
jest.mock("next/headers", () => ({ headers: () => Promise.resolve(new Map([["x-forwarded-for", "203.0.113.9"]])) }))

const validPayload = {
  personal: { name: "John Miller", gender: "MALE", dateOfBirth: "1980-01-02", email: "john@example.com",
    mobile: "0400111222", address: "1 Example St", suburb: "Sampletown", state: "NSW", postcode: "2000",
    qualificationProfession: "Engineer", motherParish: "Grace", addressInIndia: "Chennai",
    dateOfArrivalNsw: "2015-03-01", maritalStatus: "MARRIED", transferCertFurnished: true },
  spouse: { name: "Mary Miller", dateOfBirth: "1982-05-06", dateOfMarriage: "2005-06-07", parish: "Grace", working: true, email: "mary@example.com" },
  children: [{ name: "Anna Miller", sex: "F", dateOfBirth: "2010-01-01", occupation: null, phoneEmail: null }],
  dependents: [],
  relativesInAustralia: [{ name: "Sam", place: "Sydney", relationship: "Brother", phoneEmail: "sam@x.com" }],
  subscription: { monthlyAmount: 80 },
  declaration: { place: "Springfield", date: "2026-07-09" },
}
const sig = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="

beforeEach(() => jest.clearAllMocks())

it("rejects when honeypot filled", async () => {
  const r = await submitMembershipApplication({ payload: validPayload, signature: sig, website: "bot" })
  expect(r).toEqual({ error: "Submission failed" })
  expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
})
it("rejects invalid payload", async () => {
  const r = await submitMembershipApplication({ payload: { personal: {} }, signature: sig })
  expect(r && "error" in r).toBe(true)
  expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
})
it("rejects missing signature", async () => {
  const r = await submitMembershipApplication({ payload: validPayload, signature: "" })
  expect(r).toEqual({ error: "Signature is required" })
})
it("rejects non-PNG/JPEG or magic-mismatched signatures", async () => {
  for (const bad of ["data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "data:image/png;base64,AAAAAAAAAAAAAAAA", "data:image/gif;base64,R0lGODlhAQABAA=="]) {
    const r = await submitMembershipApplication({ payload: validPayload, signature: bad })
    expect(r && "error" in r).toBe(true)
  }
  expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
})
it("rejects oversized signature", async () => {
  const r = await submitMembershipApplication({ payload: validPayload, signature: "data:image/png;base64," + "A".repeat(400_000) })
  expect(r && "error" in r).toBe(true)
})
it("fails Turnstile", async () => {
  const { verifyTurnstile } = await import("@/lib/turnstile")
  ;(verifyTurnstile as jest.Mock).mockResolvedValueOnce(false)
  const r = await submitMembershipApplication({ payload: validPayload, signature: sig, turnstileToken: "x" })
  expect(r).toEqual({ error: "Verification failed. Please try again." })
})
it("rate-limited", async () => {
  const { dbRateLimit } = await import("@/lib/dbRateLimit")
  ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
  const r = await submitMembershipApplication({ payload: validPayload, signature: sig })
  expect(r).toEqual({ error: "Too many submissions. Please try again later." })
})
it("rate-limit key holds the email blind index, not the address (AUD-2-06)", async () => {
  const { dbRateLimit } = await import("@/lib/dbRateLimit")
  await submitMembershipApplication({ payload: validPayload, signature: sig })
  const keys = (dbRateLimit as jest.Mock).mock.calls.map((c) => String(c[0]))
  expect(keys.some((k) => k.startsWith("membership:email:"))).toBe(true)
  expect(keys.join("|")).not.toContain("john@example.com")
})
it("creates encrypted application on success", async () => {
  const r = await submitMembershipApplication({ payload: validPayload, signature: sig })
  expect(r).toEqual({ success: expect.any(String) })
  const arg = (prisma.membershipApplication.create as jest.Mock).mock.calls[0][0].data
  expect(arg.payload).not.toContain("John Miller")
  expect(arg.email).not.toBe("john@example.com")
  expect(arg.emailHash).toBeTruthy()
  expect(arg.applicantName).toBe("John Miller")
  expect(arg.mobile).not.toBe("0400111222")
  expect(arg.mobileHash).toBeTruthy()
})
it("sets mobile/mobileHash null when no mobile is provided", async () => {
  const r = await submitMembershipApplication({ payload: { ...validPayload, personal: { ...validPayload.personal, mobile: null } }, signature: sig })
  expect(r).toEqual({ success: expect.any(String) })
  const arg = (prisma.membershipApplication.create as jest.Mock).mock.calls[0][0].data
  expect(arg.mobile).toBeNull()
  expect(arg.mobileHash).toBeNull()
})
it("emails the secretary the rendered application PDF", async () => {
  const { renderMembershipPdf } = await import("@/lib/pdf/MembershipPdf")
  const { sendMembershipNotificationEmail } = await import("@/lib/email")
  await submitMembershipApplication({ payload: validPayload, signature: sig })
  // Email is fire-and-forget — let the queued microtasks/IIFE settle.
  await new Promise((r) => setImmediate(r))
  expect(renderMembershipPdf).toHaveBeenCalledWith(
    expect.objectContaining({ signature: sig, payload: expect.objectContaining({ subscription: { monthlyAmount: 80 } }) })
  )
  expect(sendMembershipNotificationEmail).toHaveBeenCalledWith("John Miller", expect.any(Buffer))
})

describe("configurable dues minimum", () => {
  it("rejects dues below the configured minimum", async () => {
    const { getMembershipSettings } = await import("@/lib/membershipSettings")
    ;(getMembershipSettings as jest.Mock).mockResolvedValueOnce({ parishFields: true, minDues: 80 })
    const r = await submitMembershipApplication({ payload: { ...validPayload, subscription: { monthlyAmount: 50 } }, signature: sig })
    expect(r).toEqual({ error: "Monthly subscription must be at least $80." })
    expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
  })
  it("accepts zero dues when no minimum is configured", async () => {
    const r = await submitMembershipApplication({ payload: { ...validPayload, subscription: { monthlyAmount: 0 } }, signature: sig })
    expect(r).toEqual({ success: expect.any(String) })
  })
})

describe("overseas-field labels", () => {
  it("stamps the labels shown at submission onto the payload, ignoring client-sent ones", async () => {
    const { getMembershipSettings } = await import("@/lib/membershipSettings")
    const { renderMembershipPdf } = await import("@/lib/pdf/MembershipPdf")
    ;(getMembershipSettings as jest.Mock).mockResolvedValueOnce({ parishFields: false, minDues: null, homeAddressLabel: "Address in India", arrivalDateLabel: "" })
    const spoofed = { ...validPayload, fieldLabels: { homeAddress: "Spoofed", arrivalDate: "Spoofed" } }
    const r = await submitMembershipApplication({ payload: spoofed, signature: sig })
    expect(r).toEqual({ success: expect.any(String) })
    await new Promise((res) => setImmediate(res))
    expect(renderMembershipPdf).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ fieldLabels: { homeAddress: "Address in India", arrivalDate: null } }) })
    )
  })
})

describe("stale overseas-field labels", () => {
  const settings = { parishFields: false, minDues: null, homeAddressLabel: "Address in India", arrivalDateLabel: "Date of arrival in NSW" }
  it("rejects non-destructively with the current labels when the rendered labels are stale", async () => {
    const { getMembershipSettings } = await import("@/lib/membershipSettings")
    const { verifyTurnstile } = await import("@/lib/turnstile")
    ;(getMembershipSettings as jest.Mock).mockResolvedValueOnce(settings)
    const r = await submitMembershipApplication({
      payload: validPayload, signature: sig, turnstileToken: "t",
      renderedLabels: { homeAddress: "Old label", arrivalDate: "Date of arrival in NSW" },
    })
    expect(r).toEqual({
      error: expect.stringContaining("updated"),
      updatedLabels: { homeAddress: "Address in India", arrivalDate: "Date of arrival in NSW" },
    })
    expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
    // Single-use Turnstile token must not be burned on this soft rejection.
    expect(verifyTurnstile).not.toHaveBeenCalled()
  })
  it("treats a label hidden since render (now blank) as stale", async () => {
    const { getMembershipSettings } = await import("@/lib/membershipSettings")
    ;(getMembershipSettings as jest.Mock).mockResolvedValueOnce({ ...settings, arrivalDateLabel: "" })
    const r = await submitMembershipApplication({
      payload: validPayload, signature: sig,
      renderedLabels: { homeAddress: "Address in India", arrivalDate: "Date of arrival in NSW" },
    })
    expect(r).toEqual(expect.objectContaining({ updatedLabels: { homeAddress: "Address in India", arrivalDate: "" } }))
  })
  it("accepts when the rendered labels match", async () => {
    const { getMembershipSettings } = await import("@/lib/membershipSettings")
    ;(getMembershipSettings as jest.Mock).mockResolvedValueOnce(settings)
    const r = await submitMembershipApplication({
      payload: validPayload, signature: sig,
      renderedLabels: { homeAddress: "Address in India", arrivalDate: "Date of arrival in NSW" },
    })
    expect(r).toEqual({ success: expect.any(String) })
  })
})

it("checks the honeypot before the feature (a bot never triggers the feature read)", async () => {
  await submitMembershipApplication({ payload: validPayload, signature: sig, website: "bot" })
  expect(featureGuard).not.toHaveBeenCalled()
})

it("returns a generic public message (not the admin wording) while Membership forms is off", async () => {
  ;(featureGuard as jest.Mock).mockResolvedValueOnce({ error: "This feature is turned off. An admin can enable it in Settings → Features." })
  const r = await submitMembershipApplication({ payload: validPayload, signature: sig })
  expect(r).toEqual({ error: PUBLIC_FEATURE_OFF_MESSAGE })
  expect(JSON.stringify(r)).not.toMatch(/Settings/)
  expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
})

it("throttles per IP in memory before the feature check (an over-limit host never triggers the feature read)", async () => {
  ;(rateLimit as jest.Mock).mockReturnValueOnce(false)
  const result = await submitMembershipApplication({ payload: validPayload, signature: sig })
  expect(result).toEqual({ error: "Too many submissions. Please try again later." })
  expect(rateLimit).toHaveBeenCalledWith("membership:pre:203.0.113.9", 30, 60_000)
  expect(featureGuard).not.toHaveBeenCalled()
  const { dbRateLimit } = await import("@/lib/dbRateLimit")
  expect(dbRateLimit).not.toHaveBeenCalled()
})

it("spends the per-IP DB quota only after validation and Turnstile", async () => {
  const { dbRateLimit } = await import("@/lib/dbRateLimit")
  const result = await submitMembershipApplication({ payload: validPayload, signature: "" })
  expect(result).toEqual({ error: "Signature is required" })
  expect(dbRateLimit).not.toHaveBeenCalled()
})

describe("field-level validation errors", () => {
  const withPersonal = (patch: object) => ({ ...validPayload, personal: { ...validPayload.personal, ...patch } })
  const withSpouse = (patch: object) => ({ ...validPayload, spouse: { ...validPayload.spouse, ...patch } })

  it("names the email field for an address like mary@bad", async () => {
    const r = await submitMembershipApplication({ payload: withPersonal({ email: "mary@bad" }), signature: sig })
    expect(r).toEqual({ error: "Email: Enter a valid email address", field: "personal.email" })
    expect(JSON.stringify(r)).not.toContain("mary@bad")
    expect(prisma.membershipApplication.create).not.toHaveBeenCalled()
  })
  it("names the spouse date for a bad spouse date", async () => {
    const r = await submitMembershipApplication({ payload: withSpouse({ dateOfBirth: "1982-02-31" }), signature: sig })
    expect(r).toEqual({ error: "Spouse date of birth: Enter a valid date", field: "spouse.dateOfBirth" })
    expect(JSON.stringify(r)).not.toContain("1982-02-31")
  })
  it("names the spouse email", async () => {
    const r = await submitMembershipApplication({ payload: withSpouse({ email: "x@y" }), signature: sig })
    expect(r).toEqual({ error: "Spouse email: Enter a valid email address", field: "spouse.email" })
  })
  it("uses a 1-based row number for child rows", async () => {
    const payload = { ...validPayload, children: [validPayload.children[0], { ...validPayload.children[0], name: "" }] }
    const r = await submitMembershipApplication({ payload, signature: sig })
    expect(r).toEqual({ error: "Child 2 name: This field is required", field: "children.1.name" })
  })
})
