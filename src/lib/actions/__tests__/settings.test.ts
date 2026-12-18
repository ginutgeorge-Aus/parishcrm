/** @jest-environment node */
jest.mock("@/lib/featureFlags")
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn() }))
import { upsertSetting, updateMembershipSettings, updateLetterSettings, updateChurchInfo, sendTestBirthdayEmail, sendTestAnniversaryEmail } from "@/lib/actions/settings"
import { updateTag } from "next/cache"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { featureGuard } from "@/lib/featureFlags"
import { rateLimit } from "@/lib/rateLimit"
import { sendEmail } from "@/lib/email"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn(async () => {}) }))
jest.mock("@/lib/actor", () => ({ actorId: jest.fn(() => 1) }))
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
  updateTag: jest.fn(),
  unstable_cache: (fn: (...a: unknown[]) => unknown) => fn,
}))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: { upsert: jest.fn(), findUnique: jest.fn(), deleteMany: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn((ops: unknown[]) => Promise.all(ops)),
  },
}))

const mockAuth = auth as jest.Mock
const mockUpsert = prisma.appSetting.upsert as jest.Mock

function fd(key: string, value: string): FormData {
  const f = new FormData()
  f.set("key", key)
  f.set("value", value)
  return f
}

// Actions write the mutation + audit row in one transaction; the mock tx is the client itself.
;(prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma))

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN", name: "Admin" } })
  mockUpsert.mockResolvedValue({})
  ;(prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mockResolvedValue([])
})

describe("upsertSetting — membershipSecretaryEmail (multi-recipient)", () => {
  it("accepts a single address", async () => {
    const res = await upsertSetting(undefined, fd("membershipSecretaryEmail", "secretary@example.org"))
    expect(res).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { value: "secretary@example.org" } }),
    )
  })

  it("accepts a comma-separated list and normalises spacing", async () => {
    const res = await upsertSetting(
      undefined,
      fd("membershipSecretaryEmail", "secretary@example.org ,  admin@example.org"),
    )
    expect(res).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { value: "secretary@example.org, admin@example.org" } }),
    )
  })

  it("rejects the list when any address is invalid", async () => {
    const res = await upsertSetting(undefined, fd("membershipSecretaryEmail", "secretary@example.org, not-an-email"))
    expect(res).toEqual({ error: "Invalid email address" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects more than 10 recipients", async () => {
    const list = Array.from({ length: 11 }, (_, i) => `p${i}@example.org`).join(", ")
    const res = await upsertSetting(undefined, fd("membershipSecretaryEmail", list))
    expect(res).toEqual({ error: "Invalid email address" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("allows blank to clear the setting", async () => {
    const res = await upsertSetting(undefined, fd("membershipSecretaryEmail", ""))
    expect(res).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "" } }))
  })

  it("still validates single-address keys strictly (no comma lists)", async () => {
    const res = await upsertSetting(undefined, fd("ownerNotificationEmail", "a@x.com, b@y.com"))
    expect(res).toEqual({ error: "Invalid email address" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("upsertSetting — feature-owned keys honour their feature", () => {
  const OFF = { error: "This feature is turned off in Settings → Features." }

  it.each([
    ["membershipSecretaryEmail", "secretary@example.org", "memberships"],
    ["cardFeePercent", "1.5", "events"],
    ["cardFeeFixed", "0.30", "events"],
  ])("blocks %s while its feature is off", async (key, value, feature) => {
    ;(featureGuard as jest.Mock).mockResolvedValueOnce(OFF)
    expect(await upsertSetting(undefined, fd(key, value))).toEqual(OFF)
    expect(featureGuard).toHaveBeenCalledWith(feature)
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("does not check a feature for a core key", async () => {
    await upsertSetting(undefined, fd("churchName", "Example Church"))
    expect(featureGuard).not.toHaveBeenCalled()
    expect(mockUpsert).toHaveBeenCalled()
  })
})

// AUD-5-41: keys with a dedicated action (own guards, bounds, cache refresh) are refused outright on the generic path.
describe("upsertSetting — refuses keys that have a dedicated action (AUD-5-41)", () => {
  it.each([
    ["autoBirthdayEmail", "true"],
    ["autoAnniversaryEmail", "true"],
    ["birthdayEmailSubject", "Happy birthday"],
    ["birthdayEmailBody", ""],
    ["anniversaryEmailSubject", "Congrats"],
    ["anniversaryEmailBody", "Congrats"],
    ["pettyCashDefaultCustodianId", "99999"],
    ["churchWebsite", "https://church.example"],
    ["letterIntro", "x"],
  ])("refuses %s", async (key, value) => {
    expect(await upsertSetting(undefined, fd(key, value))).toEqual({ error: "Invalid setting key" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("upsertSetting — church details refresh the cache (AUD-5-42)", () => {
  it.each([["churchName", "Example Church"], ["churchAddress", "1 Example St"], ["churchABN", "123"], ["churchEmail", "a@example.org"]])(
    "expires the church-settings tag after saving %s",
    async (key, value) => {
      expect(await upsertSetting(undefined, fd(key, value))).toEqual({ success: "Settings saved" })
      expect(updateTag).toHaveBeenCalledWith("church-settings")
    },
  )
  it("does not touch that tag for an unrelated key", async () => {
    await upsertSetting(undefined, fd("ownerNotificationEmail", "a@example.org"))
    expect(updateTag).not.toHaveBeenCalledWith("church-settings")
  })
})

describe("upsertSetting — card fee above Stripe cost needs confirmation (AUD-4-18)", () => {
  it.each([
    ["cardFeePercent", "1.7"],
    ["cardFeePercent", "1.5"],
    ["cardFeeFixed", "0.30"],
    ["cardFeeFixed", "0"],
  ])("saves %s=%s (at or under cost) without confirmation", async (key, value) => {
    const res = await upsertSetting(undefined, fd(key, value))
    expect(res).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalled()
  })

  it.each([
    ["cardFeePercent", "1.71"],
    ["cardFeePercent", "10"],
    ["cardFeeFixed", "0.31"],
    ["cardFeePercent", "1.704"],
    ["cardFeeFixed", "0.304"],
    ["cardFeeFixed", "5"],
  ])("rejects %s=%s over cost when unconfirmed", async (key, value) => {
    const res = await upsertSetting(undefined, fd(key, value))
    expect(res).toEqual({ error: expect.stringContaining("tick the confirmation box") })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each([
    ["cardFeePercent", "3.5"],
    ["cardFeeFixed", "1.00"],
  ])("saves %s=%s over cost when confirmed", async (key, value) => {
    const f = fd(key, value)
    f.set("confirmAboveCost", "true")
    const res = await upsertSetting(undefined, f)
    expect(res).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalled()
  })

  it("still enforces the hard max even when confirmed", async () => {
    const f = fd("cardFeePercent", "10.5")
    f.set("confirmAboveCost", "true")
    expect(await upsertSetting(undefined, f)).toEqual({ error: "Invalid value" })
  })
})

describe("upsertSetting — church-info keys enforce the same bounds as ChurchInfoSchema", () => {
  it("rejects a blank churchName", async () => {
    const res = await upsertSetting(undefined, fd("churchName", ""))
    expect(res).toEqual({ error: expect.stringContaining("required") })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects a churchName over 200 chars", async () => {
    const res = await upsertSetting(undefined, fd("churchName", "x".repeat(201)))
    expect(res).toEqual({ error: expect.any(String) })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("accepts a valid churchName", async () => {
    const res = await upsertSetting(undefined, fd("churchName", "Example Church's"))
    expect(res).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalled()
  })

  it.each(['Evil" <x@evil.test>', "Line\nBreak", "Tab\there"])("rejects a churchName with a quote or control character (%j) (AUD-5-44)", async (name) => {
    const res = await upsertSetting(undefined, fd("churchName", name))
    expect(res).toEqual({ error: expect.stringContaining("quotes or control") })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects a churchAddress over 500 chars", async () => {
    const res = await upsertSetting(undefined, fd("churchAddress", "x".repeat(501)))
    expect(res).toEqual({ error: expect.any(String) })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects a churchABN over 20 chars", async () => {
    const res = await upsertSetting(undefined, fd("churchABN", "1".repeat(21)))
    expect(res).toEqual({ error: expect.any(String) })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("updateChurchInfo — website must be http(s) (AUD-5-43) and name safe for the From line (AUD-5-44)", () => {
  const cfd = (o: Record<string, string>) => {
    const f = new FormData()
    for (const [k, v] of Object.entries({ churchName: "Example Church", churchAddress: "", churchABN: "", ...o })) f.set(k, v)
    return f
  }
  it.each(["javascript:alert(1)", "data:text/html,x", "mailto:a@b.test", "ftp://a.example"])("rejects website %s", async (url) => {
    expect(await updateChurchInfo(undefined, cfd({ churchWebsite: url }))).toEqual({ error: expect.any(String) })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
  it("accepts an https website and a blank one", async () => {
    expect(await updateChurchInfo(undefined, cfd({ churchWebsite: "https://church.example" }))).toEqual({ success: "Church information saved" })
    expect(await updateChurchInfo(undefined, cfd({ churchWebsite: "" }))).toEqual({ success: "Church information saved" })
  })
  it("rejects a church name with a double quote", async () => {
    expect(await updateChurchInfo(undefined, cfd({ churchName: 'St "Mark"' }))).toEqual({ error: expect.stringContaining("quotes") })
  })
})

describe("test emails are throttled (AUD-5-47)", () => {
  it.each([
    ["birthday", () => sendTestBirthdayEmail({ subject: "s", body: "b" })],
    ["anniversary", () => sendTestAnniversaryEmail({ subject: "s", body: "b" })],
  ])("%s test send is refused once the limit is hit, and sends nothing", async (_n, act) => {
    ;(rateLimit as jest.Mock).mockReturnValueOnce(false)
    expect(await act()).toEqual({ error: expect.stringContaining("Too many test emails") })
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe("updateMembershipSettings", () => {
  const mfd = (o: Record<string, string>) => {
    const f = new FormData()
    for (const [k, v] of Object.entries(o)) f.set(k, v)
    return f
  }

  it("rejects non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    await expect(updateMembershipSettings(undefined, mfd({}))).resolves.toEqual({ error: "Unauthorized" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("stores toggle true + min dues", async () => {
    const res = await updateMembershipSettings(undefined, mfd({ membershipParishFields: "on", membershipMinDues: "80" }))
    expect(res).toEqual({ success: "Membership settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "membershipParishFields" }, update: { value: "true" } }))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "membershipMinDues" }, update: { value: "80" } }))
    expect(updateTag).toHaveBeenCalledWith("membership-settings")
  })

  it("unchecked toggle stores false; blank min stores blank", async () => {
    await updateMembershipSettings(undefined, mfd({ membershipMinDues: "" }))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "membershipParishFields" }, update: { value: "false" } }))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "membershipMinDues" }, update: { value: "" } }))
  })

  it("stores trimmed overseas-field labels", async () => {
    await updateMembershipSettings(undefined, mfd({ membershipMinDues: "", membershipHomeAddressLabel: " Address in India ", membershipArrivalDateLabel: "" }))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "membershipHomeAddressLabel" }, update: { value: "Address in India" } }))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "membershipArrivalDateLabel" }, update: { value: "" } }))
  })

  it("rejects an over-long overseas-field label", async () => {
    const res = await updateMembershipSettings(undefined, mfd({ membershipMinDues: "", membershipHomeAddressLabel: "x".repeat(81) }))
    expect(res).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each(["-5", "abc", "100001", "1.234"])("rejects min dues %p", async (v) => {
    const res = await updateMembershipSettings(undefined, mfd({ membershipMinDues: v }))
    expect(res).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("updateLetterSettings — templates + fund labels", () => {
  const KEYS = [
    "bankGeneralBank", "bankGeneralBsb", "bankGeneralAccount", "bankGeneralAccountName",
    "bankBuildingBank", "bankBuildingBsb", "bankBuildingAccount", "bankBuildingAccountName",
    "letterSignerName", "letterSignerTitle",
    "letterIntro", "letterContributions", "letterClosing",
    "bankGeneralFundLabel", "bankBuildingFundLabel",
  ]
  const lfd = (over: Record<string, string> = {}) => {
    const f = new FormData()
    for (const k of KEYS) f.set(k, over[k] ?? "")
    return f
  }

  it("saves the letter templates", async () => {
    const res = await updateLetterSettings(undefined, lfd({ letterIntro: "Welcome to {churchName}." }))
    expect(res).toEqual({ success: "Welcome letter settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "letterIntro" }, update: { value: "Welcome to {churchName}." } }))
    expect(updateTag).toHaveBeenCalledWith("letter-settings")
  })

  it("rejects an oversized template", async () => {
    const res = await updateLetterSettings(undefined, lfd({ letterIntro: "x".repeat(4001) }))
    expect(res).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("upsertSetting — letter keys have a dedicated action", () => {
  it.each(["letterIntro", "bankBuildingFundLabel", "bankGeneralBsb"])("rejects %s (must go through updateLetterSettings)", async (key) => {
    const res = await upsertSetting(undefined, fd(key, "x".repeat(5000)))
    expect(res).toEqual({ error: "Invalid setting key" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("upsertSetting — venueUsage.enabled needs a contact email (AUD-4-34)", () => {
  const mockFind = prisma.appSetting.findUnique as jest.Mock
  it("refuses enabling when no contact email is stored", async () => {
    mockFind.mockResolvedValue(null)
    expect(await upsertSetting(undefined, fd("venueUsage.enabled", "true"))).toEqual({ error: "Enter the venue contact email to enable venue usage" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
  it("allows enabling with a contact email, and disabling without one", async () => {
    mockFind.mockResolvedValue({ value: "venue@example.com" })
    expect(await upsertSetting(undefined, fd("venueUsage.enabled", "true"))).toEqual({ success: "Settings saved" })
    mockFind.mockResolvedValue(null)
    expect(await upsertSetting(undefined, fd("venueUsage.enabled", "false"))).toEqual({ success: "Settings saved" })
  })
})

describe("upsertSetting — venueUsage.enabled off clears the calendar token (#78)", () => {
  const mockDelete = prisma.appSetting.deleteMany as jest.Mock
  const mockRaw = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw
  beforeEach(() => {
    mockDelete.mockClear()
    mockRaw.mockReset().mockResolvedValue([])
    ;(prisma.appSetting.findUnique as jest.Mock).mockResolvedValue({ value: "venue@example.com" }) // contact email present
  })
  it("deletes the stored token when switched off", async () => {
    expect(await upsertSetting(undefined, fd("venueUsage.enabled", "false"))).toEqual({ success: "Settings saved" })
    expect(mockDelete).toHaveBeenCalledWith({ where: { key: "venueUsage.calendarToken" } })
  })
  it("keeps it when saved as on while already on", async () => {
    mockRaw.mockResolvedValue([{ value: "true" }])
    expect(await upsertSetting(undefined, fd("venueUsage.enabled", "true"))).toEqual({ success: "Settings saved" })
    expect(mockDelete).not.toHaveBeenCalled()
  })
  it("clears a legacy token on the off-to-on flip", async () => {
    mockRaw.mockResolvedValue([{ value: "false" }])
    expect(await upsertSetting(undefined, fd("venueUsage.enabled", "true"))).toEqual({ success: "Settings saved" })
    expect(mockDelete).toHaveBeenCalledWith({ where: { key: "venueUsage.calendarToken" } })
  })
  it("reads the prior enabled row FOR UPDATE before writing it (#1226)", async () => {
    mockRaw.mockResolvedValue([{ value: "true" }])
    await upsertSetting(undefined, fd("venueUsage.enabled", "true"))
    const sql = (mockRaw.mock.calls[0][0] as TemplateStringsArray).join("?")
    expect(sql).toContain("venueUsage.enabled")
    expect(sql).toContain("FOR UPDATE")
    expect(mockRaw.mock.invocationCallOrder[0]).toBeLessThan(mockUpsert.mock.invocationCallOrder[0])
  })
})

describe("upsertSetting — blanking venueUsage.contactEmail while enabled", () => {
  const mockFind = prisma.appSetting.findUnique as jest.Mock
  it("refuses when venue usage is enabled, allows when it is off", async () => {
    mockFind.mockResolvedValue({ value: "true" })
    expect(await upsertSetting(undefined, fd("venueUsage.contactEmail", ""))).toEqual({ error: "Venue usage is enabled: keep a contact email or disable it first" })
    expect(mockUpsert).not.toHaveBeenCalled()
    mockFind.mockResolvedValue({ value: "false" })
    expect(await upsertSetting(undefined, fd("venueUsage.contactEmail", ""))).toEqual({ success: "Settings saved" })
  })
})

describe("upsertSetting — venueUsage keys", () => {
  it("validates venueUsage.bookingCcEmails as a list and allows it past 254 chars", async () => {
    const ok = Array.from({ length: 8 }, (_, i) => `person${i}.with.a.long.name@example.com`).join(", ")
    expect(ok.length).toBeGreaterThan(254)
    expect(await upsertSetting(undefined, fd("venueUsage.bookingCcEmails", ok))).toEqual({ success: "Settings saved" })
    expect(await upsertSetting(undefined, fd("venueUsage.bookingCcEmails", "a@example.com, nope")))
      .toEqual({ error: '"nope" is not a valid email address' })
  })
  it("validates venueUsage.ccEmail as a list and stores it normalised", async () => {
    expect(await upsertSetting(undefined, fd("venueUsage.ccEmail", "a@example.com; b@example.com"))).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ update: { value: "a@example.com, b@example.com" } }))
    expect(await upsertSetting(undefined, fd("venueUsage.ccEmail", "a@example.com, nope")))
      .toEqual({ error: '"nope" is not a valid email address' })
  })
  it("does not allow the calendar token through the generic setting action", async () => {
    const r = await upsertSetting(undefined, fd("venueUsage.calendarToken", "weak"))
    expect(r).toEqual({ error: expect.any(String) })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})
