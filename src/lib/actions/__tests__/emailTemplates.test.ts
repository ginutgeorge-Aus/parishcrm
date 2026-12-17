/** @jest-environment node */

import { rateLimit } from "@/lib/rateLimit"
import { getEmailTemplate } from "@/lib/emailTemplateStore"
import {
  updateEmailTemplate,
  resetEmailTemplate,
  previewEmailTemplate,
  sendTestEmail,
} from "@/lib/actions/emailTemplates"
import { featureGuard } from "@/lib/featureFlags"
import { DEFAULT_EMAIL_TEMPLATES } from "@/lib/emailTemplates"
import { prisma } from "@/lib/prisma"
import { auth } from "@/auth"
import { sendEmail } from "@/lib/email"
import { isVenueUsageEnabled } from "@/lib/venueUsageSettings"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/featureFlags")
jest.mock("@/lib/venueUsageSettings", () => ({ isVenueUsageEnabled: jest.fn(async () => true) }))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn() }))
jest.mock("@/lib/rateLimit", () => ({ rateLimit: jest.fn(() => true) }))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn(), logAuditTx: jest.fn(async () => {}) }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    emailTemplate: { findUnique: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
    user: { findUnique: jest.fn(async () => ({ email: "admin@example.com" })) },
  },
}))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/churchSettings", () => ({
  getChurchSettings: jest.fn(async () => ({ name: "Test Church", address: "", abn: "", email: "", website: "" })),
}))
jest.mock("@/lib/receiptSettings", () => ({
  getReceiptSettings: jest.fn(async () => ({
    numberPrefix: "DGR",
    documentTitle: "CUSTOM RECEIPT HEADING",
    totalLabel: "CUSTOM DONATION TOTAL",
    coveredPeriodTemplate: "Gifts from {from} to {to}",
    legalText: "Legal text",
  })),
}))

const mockAuth = auth as jest.Mock
const mockFind = prisma.emailTemplate.findUnique as jest.Mock
const mockUpsert = prisma.emailTemplate.upsert as jest.Mock
const mockDeleteMany = prisma.emailTemplate.deleteMany as jest.Mock

// Actions write the mutation + audit row in one transaction; the mock tx is the client itself.
;(prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma))

describe("getEmailTemplate", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })

  it("returns code default when row missing", async () => {
    mockFind.mockResolvedValue(null)
    expect(await getEmailTemplate("welcome")).toEqual(DEFAULT_EMAIL_TEMPLATES.welcome)
  })
  // AUD-5-46: blank is how an admin removes a paragraph; only a missing row falls back to the code default.
  it("keeps a stored blank field blank", async () => {
    mockFind.mockResolvedValue({ key: "welcome", subject: "Custom", intro: "", body: "", signoff: "" })
    const t = await getEmailTemplate("welcome")
    expect(t).toEqual({ subject: "Custom", intro: "", body: "", signoff: "" })
  })
  it("returns default on DB error", async () => {
    mockFind.mockRejectedValue(new Error("db down"))
    expect(await getEmailTemplate("receipt")).toEqual(DEFAULT_EMAIL_TEMPLATES.receipt)
  })
})

describe("updateEmailTemplate", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })

  it("rejects non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "2", role: "VIEWER" } })
    const fd = new FormData()
    fd.set("key", "welcome"); fd.set("subject", "x"); fd.set("intro", ""); fd.set("body", ""); fd.set("signoff", "")
    expect(await updateEmailTemplate(undefined, fd)).toEqual({ error: "Unauthorized" })
  })
  it("rejects bad key", async () => {
    const fd = new FormData()
    fd.set("key", "bogus"); fd.set("subject", "x"); fd.set("intro", ""); fd.set("body", ""); fd.set("signoff", "")
    expect(await updateEmailTemplate(undefined, fd)).toEqual({ error: "Invalid template" })
  })
  it("rejects empty subject", async () => {
    const fd = new FormData()
    fd.set("key", "welcome"); fd.set("subject", ""); fd.set("intro", ""); fd.set("body", ""); fd.set("signoff", "")
    const res = await updateEmailTemplate(undefined, fd)
    expect(res && "error" in res).toBe(true)
  })
  it("upserts on valid admin update", async () => {
    const fd = new FormData()
    fd.set("key", "welcome"); fd.set("subject", "Hi"); fd.set("intro", "i"); fd.set("body", "b"); fd.set("signoff", "s")
    expect(await updateEmailTemplate(undefined, fd)).toEqual({ success: "Template saved" })
    expect(mockUpsert).toHaveBeenCalled()
  })
})

describe("resetEmailTemplate", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })

  it("rejects non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "2", role: "VIEWER" } })
    expect(await resetEmailTemplate("welcome")).toEqual({ error: "Unauthorized" })
  })
  // AUD-5-46: a copy of today's defaults would freeze them; deleting the row lets later default changes through.
  it("deletes the saved row (no copy of the defaults) for admin", async () => {
    expect(await resetEmailTemplate("receipt")).toEqual({ success: "Template reset to default" })
    expect(mockDeleteMany).toHaveBeenCalledWith({ where: { key: "receipt" } })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})

describe("previewEmailTemplate", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })

  it("renders the configured DGR receipt captions", async () => {
    const result = await previewEmailTemplate("dgrReceipt", DEFAULT_EMAIL_TEMPLATES.dgrReceipt)

    expect(result).toEqual({ html: expect.stringContaining("CUSTOM RECEIPT HEADING") })
    expect("html" in result && result.html).toContain("CUSTOM DONATION TOTAL")
  })
})

describe("feature-owned templates are blocked while their feature is off", () => {
  const OFF = { error: "This feature is turned off." }
  const fields = { subject: "s", intro: "i", body: "b", signoff: "x" }
  const form = (key: string) => {
    const f = new FormData()
    for (const [k, v] of Object.entries({ key, ...fields })) f.set(k, v)
    return f
  }
  const calls = {
    updateEmailTemplate: (key: string) => updateEmailTemplate(undefined, form(key)),
    resetEmailTemplate: (key: string) => resetEmailTemplate(key as never),
    previewEmailTemplate: (key: string) => previewEmailTemplate(key as never, fields),
    sendTestEmail: (key: string) => sendTestEmail(key as never, fields),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    delete process.env.DEMO_MODE
  })

  it.each(Object.entries(calls).flatMap(([name, call]) =>
    ([["familyUpdate", "familyUpdates"], ["receipt", "receipts"], ["dgrReceipt", "dgrReceipts"]] as const)
      .map(([key, feature]) => [name, key, feature, call] as const)))(
    "%s(%s) returns the off message while %s is off, after auth and before DB",
    async (_name, key, feature, call) => {
      ;(featureGuard as jest.Mock).mockResolvedValueOnce(OFF)
      expect(await call(key)).toEqual(OFF)
      expect(featureGuard).toHaveBeenCalledWith(feature)
      expect(mockAuth).toHaveBeenCalled()
      expect(mockUpsert).not.toHaveBeenCalled()
    })

  it.each(Object.keys(calls))("%s rejects a non-admin before checking the feature", async (name) => {
    mockAuth.mockResolvedValue({ user: { id: "2", role: "VIEWER" } })
    expect(await calls[name as keyof typeof calls]("receipt")).toEqual({ error: "Unauthorized" })
    expect(featureGuard).not.toHaveBeenCalled()
  })

  it("the core welcome template never checks a feature", async () => {
    mockUpsert.mockResolvedValue({})
    expect(await resetEmailTemplate("welcome")).toEqual({ success: "Template reset to default" })
    expect(featureGuard).not.toHaveBeenCalled()
  })

  it("demo mode is checked before the feature", async () => {
    process.env.DEMO_MODE = "true"
    const res = await resetEmailTemplate("receipt")
    expect(res).toMatchObject({ error: expect.any(String) })
    expect(featureGuard).not.toHaveBeenCalled()
    delete process.env.DEMO_MODE
  })
})

describe("sendTestEmail", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.DEMO_MODE
  })

  it("is throttled per admin and sends nothing once the limit is hit (AUD-5-47)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(rateLimit as jest.Mock).mockReturnValueOnce(false)
    const res = await sendTestEmail("welcome", { subject: "s", intro: "i", body: "b", signoff: "x" })
    expect(res).toEqual({ error: expect.stringContaining("Too many test emails") })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it("skips the per-send owner alert: the admin sees the failure directly (AUD-5-47)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    await sendTestEmail("welcome", { subject: "s", intro: "i", body: "b", signoff: "x" })
    expect((sendEmail as jest.Mock).mock.calls[0][5]).toEqual({ alertOwner: false })
  })

  // Real sessions carry no email: the jwt callback strips it (#369).
  it("sends to the DB email of the session's user", async () => {
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    const res = await sendTestEmail("welcome", { subject: "s", intro: "i", body: "b", signoff: "x" })
    expect(res).toEqual({ success: "Test email sent to admin@example.com" })
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: 1, archivedAt: null }, select: { email: true } })
    expect((sendEmail as jest.Mock).mock.calls[0][0]).toBe("admin@example.com")
  })

  it("returns the no-email error, not a throw, for a session without a user id", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN" } })
    const res = await sendTestEmail("welcome", { subject: "s", intro: "i", body: "b", signoff: "x" })
    expect(res).toEqual({ error: "Your account has no email address" })
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })
  it("returns a lookup error when the recipient lookup fails", async () => {
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    ;(prisma.user.findUnique as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    const res = await sendTestEmail("welcome", { subject: "s", intro: "i", body: "b", signoff: "x" })
    expect(res).toEqual({ error: "Couldn't look up your email address — try again" })
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe("venue templates", () => {
  const mockVenue = isVenueUsageEnabled as jest.Mock
  const draft = { subject: "S {month}", intro: "Hi {contactName}", body: "{venueName}\n\n{dates}", signoff: "" }
  const fd = () => {
    const f = new FormData()
    f.set("key", "venueInvoiceRequest")
    for (const [k, v] of Object.entries(draft)) f.set(k, v)
    return f
  }
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })
  it("refuses to save while venue usage is off", async () => {
    mockVenue.mockResolvedValueOnce(false)
    expect(await updateEmailTemplate(undefined, fd())).toEqual({ error: "Venue usage is not enabled" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })
  it("saves when venue usage is on", async () => {
    mockVenue.mockResolvedValueOnce(true)
    expect(await updateEmailTemplate(undefined, fd())).toEqual({ success: "Template saved" })
    expect(mockUpsert).toHaveBeenCalled()
  })
  it("previews a venue key with its own render, not another template's branch", async () => {
    const r = await previewEmailTemplate("venueBookingRequest", draft)
    expect(r).toEqual({ html: expect.stringContaining("Example Hall") })
    expect("html" in r && r.html).toContain("Sunday, 6 September")
  })
})

describe("audit failure inside the write transaction", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })
  const save = () => {
    const fd = new FormData()
    fd.set("key", "welcome"); fd.set("subject", "Hi"); fd.set("intro", "i"); fd.set("body", "b"); fd.set("signoff", "s")
    return updateEmailTemplate(undefined, fd)
  }
  it.each([["save", save], ["reset", () => resetEmailTemplate("welcome")]] as const)("%s returns the audit error when the audit write fails", async (_n, act) => {
    const { logAuditTx } = jest.requireMock("@/lib/audit") as { logAuditTx: jest.Mock }
    logAuditTx.mockRejectedValueOnce(new Error("db"))
    expect(await act()).toEqual({ error: expect.stringContaining("audit log") })
  })
})
