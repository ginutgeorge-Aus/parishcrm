/** @jest-environment node */
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { sendPasswordResetEmail, sendEmail } from "@/lib/email"
import { logAuditTx } from "@/lib/audit"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([]),
    user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    trustedDevice: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    passkey: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  },
}))
jest.mock("@/lib/email", () => ({ sendPasswordResetEmail: jest.fn(), sendEmail: jest.fn() }))
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn() }))
jest.mock("@/lib/emailTemplateStore", () => ({ getChurchName: jest.fn().mockResolvedValue("Test Church") }))
jest.mock("next/headers", () => ({ headers: jest.fn() }))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn() }))

import { headers } from "next/headers"
import { dbRateLimit } from "@/lib/dbRateLimit"

const mockFindUnique = prisma.user.findUnique as jest.Mock
const mockQueryRaw = prisma.$queryRaw as jest.Mock
const mockUpdate = prisma.user.update as jest.Mock
const mockUpdateMany = prisma.user.updateMany as jest.Mock
const mockSendEmail = sendPasswordResetEmail as jest.Mock
const mockHeaders = headers as jest.Mock
const mockDbRateLimit = dbRateLimit as jest.Mock

// Each test gets a unique IP by default; rate-limit tests pin their own. The
// shared limiter is mocked to allow by default — keying tests override it.
let ipCounter = 0
beforeEach(() => {
  mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": `10.0.0.${++ipCounter}` }))
  mockDbRateLimit.mockResolvedValue(true)
})

import { requestPasswordReset, resetPassword } from "@/lib/actions/auth"

// Distinct from the root client: a call that used `prisma` instead of the tx client would fail the assertions.
const txClient = { ...prisma }
const expectAuditTx = (...rest: unknown[]) => {
  const call = (logAuditTx as jest.Mock).mock.calls.find((c) => c[0] === txClient) // identity, not structural equality
  expect(call).toBeDefined()
  expect(call!.slice(1)).toEqual(rest)
}

describe("requestPasswordReset", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // clearAllMocks keeps implementations. Default the lower(email) id query to a
    // hit so each test's findUnique (fetch-by-id) mock decides hit vs miss.
    mockQueryRaw.mockResolvedValue([{ id: 1 }])
    process.env.AUTH_URL = "http://localhost:3000"
  })

  it("returns success when email not found (no reveal)", async () => {
    mockFindUnique.mockResolvedValue(null)
    expect(await requestPasswordReset("nobody@example.com")).toEqual({ success: true })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it("miss: one lower(email) id query, no row fetch", async () => {
    mockQueryRaw.mockResolvedValue([])
    expect(await requestPasswordReset("  U@E.com ")).toEqual({ success: true })
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("resets a legacy mixed-case user, loading only id/email/passwordResetExpires", async () => {
    mockQueryRaw.mockResolvedValue([{ id: 4 }])
    mockFindUnique.mockResolvedValueOnce({ id: 4, email: "U@E.com", passwordResetExpires: null })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    mockSendEmail.mockResolvedValue(undefined)
    expect(await requestPasswordReset("u@e.com")).toEqual({ success: true })
    expect(mockFindUnique).toHaveBeenCalledWith({ where: { id: 4 }, select: { id: true, email: true, passwordResetExpires: true } })
    expect(mockUpdateMany.mock.calls[0][0].where.id).toBe(4)
    expect(mockSendEmail).toHaveBeenCalledWith("U@E.com", expect.any(String))
  })

  it("returns success silently when token still active (no user enumeration)", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "u@e.com", passwordResetExpires: new Date(Date.now() + 3600000) })
    expect(await requestPasswordReset("u@e.com")).toEqual({ success: true })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it("stores token hash in DB and sends raw token in email", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "u@e.com", passwordResetExpires: null })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    mockSendEmail.mockResolvedValue(undefined)
    expect(await requestPasswordReset("u@e.com")).toEqual({ success: true })
    const updateCall = mockUpdateMany.mock.calls[0][0]
    const storedHash: string = updateCall.data.passwordResetToken
    // DB must store SHA-256 hex (64 chars), not the raw 64-char hex token
    expect(storedHash).toMatch(/^[0-9a-f]{64}$/)
    const emailUrl: string = mockSendEmail.mock.calls[0][1]
    const rawToken = new URL(emailUrl).searchParams.get("token")!
    // Raw token in email must NOT equal the stored hash
    expect(rawToken).not.toBe(storedHash)
    // Hash of raw token must equal what was stored
    const { createHash } = await import("crypto")
    expect(createHash("sha256").update(rawToken).digest("hex")).toBe(storedHash)
  })

  it("claims the token slot atomically before sending — only when no unexpired token exists", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "u@e.com", passwordResetExpires: null })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    mockSendEmail.mockResolvedValue(undefined)
    await requestPasswordReset("u@e.com")
    const where = mockUpdateMany.mock.calls[0][0].where
    expect(where.id).toBe(1)
    expect(where.OR).toEqual([
      { passwordResetExpires: null },
      { passwordResetExpires: { lte: expect.any(Date) } },
    ])
    // Claim happens before the email goes out
    expect(mockUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mockSendEmail.mock.invocationCallOrder[0])
  })

  it("sends nothing when a concurrent request already claimed the slot", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "u@e.com", passwordResetExpires: null })
    mockUpdateMany.mockResolvedValue({ count: 0 })
    expect(await requestPasswordReset("u@e.com")).toEqual({ success: true })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it("returns the same silent success when the claim write throws (no enumeration oracle)", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "u@e.com", passwordResetExpires: null })
    mockUpdateMany.mockRejectedValue(new Error("db down"))
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    await expect(requestPasswordReset("u@e.com")).resolves.toEqual({ success: true })
    expect(mockSendEmail).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it("clears only its own token when the send fails, so a retry is possible", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "u@e.com", passwordResetExpires: null })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    mockSendEmail.mockRejectedValue(new Error("smtp down"))
    expect(await requestPasswordReset("u@e.com")).toEqual({ success: true })
    const storedHash = mockUpdateMany.mock.calls[0][0].data.passwordResetToken
    expect(mockUpdateMany).toHaveBeenLastCalledWith({
      where: { id: 1, passwordResetToken: storedHash },
      data: { passwordResetToken: null, passwordResetExpires: null },
    })
  })
})

describe("resetPassword", () => {
  beforeEach(() => {
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(txClient))
  })

  beforeEach(() => jest.clearAllMocks())

  // Real reset tokens are 32-byte hex (randomBytes(32).toString("hex")).
  const VALID_TOKEN = "a".repeat(64)

  it("returns error for invalid token", async () => {
    mockFindUnique.mockResolvedValue(null)
    expect(await resetPassword(VALID_TOKEN, "ValidPass1!")).toEqual({ error: "Invalid or expired reset link." })
  })

  it("returns error for expired token", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() - 1000) })
    expect(await resetPassword(VALID_TOKEN, "ValidPass1!")).toEqual({ error: "Invalid or expired reset link." })
  })

  it("returns validation error for weak password", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() + 60000) })
    expect((await resetPassword(VALID_TOKEN, "weak"))?.error).toContain("Password must be")
  })

  it.each([
    ["shorter than 10 characters", "Strong1!x", "Password must be"],
    ["longer than 128 characters", `Aa1!${"x".repeat(125)}`, "Password must be"],
    ["a common password", "P@ssw0rd2026", "too common"],
  ])("rejects a new password that is %s, before any DB lookup (AUD-1-10)", async (_label, password, msg) => {
    expect((await resetPassword(VALID_TOKEN, password))?.error).toContain(msg)
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("hashes password, clears token, resets lockout on success", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    expect(await resetPassword(VALID_TOKEN, "StrongPass1!")).toEqual({ success: true })
    expect(mockUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      // Predicate must scope the consume to the still-present token hash + an
      // unexpired timestamp so a concurrent submit can't double-apply.
      where: expect.objectContaining({ id: 1, passwordResetExpires: { gte: expect.any(Date) } }),
      data: expect.objectContaining({ passwordResetToken: null, passwordResetExpires: null, failedLoginAttempts: 0, lockedUntil: null }),
    }))
  })

  it("throws (reset rolled back, owner not emailed) when the audit write fails", async () => {
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": "9.9.9.9" }))
    mockFindUnique.mockResolvedValue({ id: 1, email: "owner@example.com", passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    await expect(resetPassword(VALID_TOKEN, "StrongPass1!")).rejects.toThrow("audit down")
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // AUD-1-07: completed reset is audited with the client IP and the owner is told.
  it("logs PASSWORD_RESET_COMPLETED with the client IP and emails the owner", async () => {
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": "9.9.9.9" }))
    mockFindUnique.mockResolvedValue({ id: 1, email: "owner@example.com", passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    expect(await resetPassword(VALID_TOKEN, "StrongPass1!")).toEqual({ success: true })
    expectAuditTx(1, "PASSWORD_RESET_COMPLETED", "User", 1, undefined, "9.9.9.9")
    expect((logAuditTx as jest.Mock).mock.calls.at(-1)?.[0]).toBe(txClient) // identity, not structural equality
    expect(sendEmail).toHaveBeenCalledWith("owner@example.com", expect.stringContaining("password"), expect.any(String), expect.any(String))
  })

  it("still succeeds when the password-changed notice fails to send", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, email: "owner@example.com", passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp down"))
    expect(await resetPassword(VALID_TOKEN, "StrongPass1!")).toEqual({ success: true })
  })

  it("invalidates existing sessions on success", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    expect(await resetPassword(VALID_TOKEN, "StrongPass1!")).toEqual({ success: true })
    const data = mockUpdateMany.mock.calls[0][0].data
    expect(data.sessionsValidFrom).toBeInstanceOf(Date)
  })
  it("removes every passkey on success (a planted passkey must not outlive recovery)", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    expect(await resetPassword(VALID_TOKEN, "StrongPass1!")).toEqual({ success: true })
    expect(prisma.passkey.deleteMany).toHaveBeenCalledWith({ where: { userId: 1 } })
    // Same transaction as the password write: a failed delete must roll the reset back.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
  })


  it("returns invalid when the token was already consumed by a concurrent reset", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() + 60000) })
    // The conditional consume matches 0 rows — another submit cleared the token first.
    mockUpdateMany.mockResolvedValue({ count: 0 })
    expect(await resetPassword(VALID_TOKEN, "StrongPass1!")).toEqual({ error: "Invalid or expired reset link." })
    expect(prisma.trustedDevice.deleteMany).not.toHaveBeenCalled()
    expect(prisma.passkey.deleteMany).not.toHaveBeenCalled()
  })

  it("clears active OTP and OTP lockout on success", async () => {
    mockFindUnique.mockResolvedValue({ id: 1, passwordResetExpires: new Date(Date.now() + 60000) })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    expect(await resetPassword("a".repeat(64), "StrongPass1!")).toEqual({ success: true })
    expect(mockUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        otpCode: null,
        otpExpiresAt: null,
        failedOtpAttempts: 0,
        otpLockedUntil: null,
      }),
    }))
  })
})

describe("requestPasswordReset — rate limit", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDbRateLimit.mockResolvedValue(true)
    mockQueryRaw.mockResolvedValue([{ id: 1 }])
    mockUpdateMany.mockResolvedValue({ count: 1 })
    process.env.AUTH_URL = "http://localhost:3000"
  })
  const ACTIVE_USER = { id: 1, email: "victim@example.com", passwordResetExpires: null }

  // AUD-1-09: the per-email bucket counts only requests that actually send mail, so a stranger's
  // requests for unknown / throttled addresses can't burn a victim's allowance.
  it("does not touch the per-email bucket on the no-user path", async () => {
    mockFindUnique.mockResolvedValue(null)
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": "9.9.9.9" }))
    await requestPasswordReset("u@e.com")
    expect(mockDbRateLimit).toHaveBeenCalledTimes(1)
    expect(mockDbRateLimit.mock.calls[0][0]).toBe("pwreset:ip:9.9.9.9")
  })

  it("returns silent success and sends no mail when the email bucket is exhausted", async () => {
    mockFindUnique.mockResolvedValue(ACTIVE_USER)
    mockDbRateLimit.mockResolvedValueOnce(true).mockResolvedValueOnce(false) // ip ok, email exhausted
    expect(await requestPasswordReset("victim@example.com")).toEqual({ success: true })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it("releases the claimed token slot when the email bucket is exhausted", async () => {
    mockFindUnique.mockResolvedValue(ACTIVE_USER)
    mockDbRateLimit.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await requestPasswordReset("victim@example.com")
    expect(mockUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { passwordResetToken: null, passwordResetExpires: null },
    }))
  })

  it("releases the claim and returns silent success when the email limiter throws", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    mockFindUnique.mockResolvedValue(ACTIVE_USER)
    mockDbRateLimit.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("db down"))
    expect(await requestPasswordReset("victim@example.com")).toEqual({ success: true })
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { passwordResetToken: null, passwordResetExpires: null },
    }))
    errSpy.mockRestore()
  })

  it("limits per-email with a sha256 key, independent of IP, when sending", async () => {
    mockFindUnique.mockResolvedValue(ACTIVE_USER)
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": "9.9.9.9" }))
    await requestPasswordReset("victim@example.com")
    expect(mockDbRateLimit.mock.calls[1][0]).toMatch(/^pwreset:email:[0-9a-f]{64}$/)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it("applies the shared 'unknown' per-IP bucket when no XFF header is present", async () => {
    mockFindUnique.mockResolvedValue(null)
    mockHeaders.mockResolvedValue(new Headers()) // no x-forwarded-for
    await requestPasswordReset("u@e.com")
    expect(mockDbRateLimit.mock.calls[0][0]).toBe("pwreset:ip:unknown")
  })

  it.each(["999.1.1.1", "unknown"])("uses the 'unknown' per-IP bucket when the rightmost XFF entry (%s) is not a valid IP", async (xff) => {
    mockFindUnique.mockResolvedValue(null)
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": xff }))
    await requestPasswordReset("u@e.com")
    expect(mockDbRateLimit.mock.calls[0][0]).toBe("pwreset:ip:unknown")
  })

  it("blocks when the IP limiter denies, before any lookup", async () => {
    mockDbRateLimit.mockResolvedValueOnce(false)
    mockHeaders.mockResolvedValue(new Headers({ "x-forwarded-for": "9.9.9.9" }))
    expect(await requestPasswordReset("u@e.com")).toEqual({
      error: "Too many requests. Please try again later.",
    })
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("delays the no-user path to mask user existence", async () => {
    mockFindUnique.mockResolvedValue(null)
    const start = Date.now()
    await requestPasswordReset("nobody@example.com")
    expect(Date.now() - start).toBeGreaterThanOrEqual(150)
  })
})

describe("input bounds", () => {
  beforeEach(() => jest.clearAllMocks())

  it("requestPasswordReset rejects an over-long email without querying the DB", async () => {
    const result = await requestPasswordReset("a".repeat(250) + "@example.com")
    expect(result).toEqual({ success: true }) // silent — no enumeration reveal
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("resetPassword rejects a malformed token without querying the DB", async () => {
    const result = await resetPassword("not-a-valid-token", "ValidPass1!")
    expect(result).toEqual({ error: "Invalid or expired reset link." })
    expect(mockFindUnique).not.toHaveBeenCalled()
  })
})
