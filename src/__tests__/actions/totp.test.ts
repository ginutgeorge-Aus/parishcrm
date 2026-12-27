/** @jest-environment node */
import { Secret, TOTP } from "otpauth"

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    user: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    backupCode: { count: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  },
}))
jest.mock("@/lib/crypto", () => ({
  encrypt: jest.fn((v: string) => `enc:${v}`),
  decrypt: jest.fn((v: string) => v.replace(/^enc:/, "")),
}))
jest.mock("@/lib/totpVerify", () => ({ verifySecondFactor: jest.fn() }))
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn().mockResolvedValue(true) }))
jest.mock("@/lib/audit", () => ({ logAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/churchSettings", () => ({ getChurchSettings: jest.fn().mockResolvedValue({ name: "Demo Church" }) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("bcryptjs", () => ({
  hash: jest.fn(async (v: string) => `bcrypt:${v}`),
  compare: jest.fn(async (v: string) => v === "demo-password-1"),
}))
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/emailTemplateStore", () => ({ getChurchName: jest.fn().mockResolvedValue("Demo Church") }))
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }))

import { auth } from "@/auth"
import { decrypt } from "@/lib/crypto"
import { prisma } from "@/lib/prisma"
import { verifySecondFactor } from "@/lib/totpVerify"
import { dbRateLimit } from "@/lib/dbRateLimit"
import { logAuditTx } from "@/lib/audit"
import { sendEmail } from "@/lib/email"
import { logger } from "@/lib/logger"
import {
  getTotpStatus, startTotpEnrolment, confirmTotpEnrolment, cancelTotpEnrolment, regenerateBackupCodes, disableTotp,
} from "@/lib/actions/totp"

// Distinct from the root client: a call that used `prisma` instead of the tx client would fail the assertions.
const txClient = { ...prisma }
const expectAuditTx = (...rest: unknown[]) => {
  const call = (logAuditTx as jest.Mock).mock.calls.find((c) => c[0] === txClient) // identity, not structural equality
  expect(call).toBeDefined()
  expect(call!.slice(1)).toEqual(rest)
}

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
const liveCode = () => new TOTP({ secret: Secret.fromBase32(SECRET), algorithm: "SHA1", digits: 6, period: 30 }).generate()
const session = { user: { id: "7", role: "VIEWER" } }

beforeEach(() => {
  jest.clearAllMocks()
  ;(auth as jest.Mock).mockResolvedValue(session)
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: typeof prisma) => unknown) => fn(txClient))
})

describe("auth guard", () => {
  it.each([
    ["startTotpEnrolment", () => startTotpEnrolment()],
    ["confirmTotpEnrolment", () => confirmTotpEnrolment("123456", "demo-password-1")],
    ["cancelTotpEnrolment", () => cancelTotpEnrolment()],
    ["regenerateBackupCodes", () => regenerateBackupCodes("123456")],
    ["disableTotp", () => disableTotp("123456")],
  ])("%s rejects no session", async (_n, call) => {
    ;(auth as jest.Mock).mockResolvedValue(null)
    await expect(call()).resolves.toEqual({ error: "Unauthorized" })
  })
})

describe("getTotpStatus", () => {
  it("reports enabled + remaining codes", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ totpEnabledAt: new Date(), _count: { backupCodes: 8 } })
    await expect(getTotpStatus()).resolves.toEqual({ enabled: true, backupCodesRemaining: 8 })
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ _count: { select: { backupCodes: { where: { usedAt: null } } } } }),
    }))
  })
})

describe("startTotpEnrolment", () => {
  it("stores an encrypted pending secret and returns QR + key", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ email: "admin@example.com", totpEnabledAt: null, archivedAt: null })
    const res = await startTotpEnrolment()
    expect(res).toMatchObject({ success: true, qrDataUrl: expect.stringMatching(/^data:image\/png;base64,/) })
    const key = (res as { manualKey: string }).manualKey
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { totpPendingSecret: `enc:${key}` } })
  })

  it("refuses when already enabled", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ email: "a@example.com", totpEnabledAt: new Date(), archivedAt: null })
    await expect(startTotpEnrolment()).resolves.toEqual({ error: "Authenticator is already enabled" })
  })
})

describe("confirmTotpEnrolment", () => {
  const pendingUser = { email: "admin@example.com", passwordHash: "hash", totpEnabledAt: null, totpPendingSecret: `enc:${SECRET}` }

  it("enables TOTP, stores hashed backup codes, returns plaintext once", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(pendingUser)
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const res = await confirmTotpEnrolment(liveCode(), "demo-password-1")
    expect(res).toMatchObject({ success: true })
    const codes = (res as { backupCodes: string[] }).backupCodes
    expect(codes).toHaveLength(10)
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 7, totpEnabledAt: null, totpPendingSecret: `enc:${SECRET}` },
      data: expect.objectContaining({ totpSecret: `enc:${SECRET}`, totpPendingSecret: null, totpEnabledAt: expect.any(Date) }),
    })
    expect(prisma.backupCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 7 } })
    const created = (prisma.backupCode.createMany as jest.Mock).mock.calls[0][0].data
    expect(created[0].codeHash).toBe(`bcrypt:${codes[0].replace("-", "")}`)
    expectAuditTx(7, "TOTP_ENABLED", "User", 7)
    expect((logAuditTx as jest.Mock).mock.calls.at(-1)?.[0]).toBe(txClient) // identity, not structural equality
    expect(sendEmail).toHaveBeenCalledWith(
      "admin@example.com", expect.stringContaining("turned on"), expect.any(String), expect.stringContaining("turned on"),
    )
  })

  it.each([["wrong", "nope"], ["missing", ""]])("rejects a %s password without changing state", async (_n, pw) => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(pendingUser)
    await expect(confirmTotpEnrolment(liveCode(), pw)).resolves.toEqual({ error: "Incorrect password" })
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(dbRateLimit).toHaveBeenCalledWith("totp:manage:7", 5, 15 * 60_000)
  })

  it("still succeeds when the security notice fails, logging the user id only", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(pendingUser)
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp down for admin@example.com"))
    await expect(confirmTotpEnrolment(liveCode(), "demo-password-1")).resolves.toMatchObject({ success: true })
    const logged = JSON.stringify((logger.error as jest.Mock).mock.calls)
    expect(logged).toContain('"userId":7')
    expect(logged).not.toContain("admin@example.com")
  })

  it("returns a restart error when the pending secret changed under us (confirm race)", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(pendingUser)
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    await expect(confirmTotpEnrolment(liveCode(), "demo-password-1")).resolves.toEqual({ error: "Setup expired — start again" })
    expect(prisma.backupCode.createMany).not.toHaveBeenCalled()
  })

  it("rejects a wrong code without enabling", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(pendingUser)
    await expect(confirmTotpEnrolment("000000", "demo-password-1")).resolves.toEqual({ error: "That code didn't match. Try the current code." })
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
  })

  it("asks to restart when no pending secret", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ passwordHash: "hash", totpEnabledAt: null, totpPendingSecret: null })
    await expect(confirmTotpEnrolment("123456", "demo-password-1")).resolves.toEqual({ error: "Setup expired — start again" })
  })

  it("asks to restart when the pending secret is corrupt (non-base32)", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(pendingUser)
    ;(decrypt as jest.Mock).mockReturnValueOnce("not-base32-!!!")
    await expect(confirmTotpEnrolment("123456", "demo-password-1")).resolves.toEqual({ error: "Setup expired — start again" })
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
  })

  it("is rate-limited", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    await expect(confirmTotpEnrolment("123456", "demo-password-1")).resolves.toEqual({ error: "Too many attempts. Try again in 15 minutes." })
    expect(dbRateLimit).toHaveBeenCalledWith("totp:manage:7", 5, 15 * 60_000)
  })
})

describe("cancelTotpEnrolment", () => {
  it("clears the pending secret", async () => {
    await expect(cancelTotpEnrolment()).resolves.toEqual({ success: true })
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { totpPendingSecret: null } })
  })
})

describe("regenerateBackupCodes", () => {
  const enrolled = { id: 7, email: "admin@example.com", totpSecret: `enc:${SECRET}`, totpEnabledAt: new Date() }

  it("requires an authenticator (not backup) code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    await expect(regenerateBackupCodes("AB3CD-EF4GH")).resolves.toEqual({ error: "Enter a code from your authenticator app" })
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("replaces codes on a valid TOTP", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const res = await regenerateBackupCodes("123456")
    expect((res as { backupCodes: string[] }).backupCodes).toHaveLength(10)
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 7, totpSecret: enrolled.totpSecret, totpEnabledAt: { not: null } },
      data: { totpEnabledAt: enrolled.totpEnabledAt },
    })
    expect(prisma.backupCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 7 } })
    expectAuditTx(7, "BACKUP_CODES_REGENERATED", "User", 7)
    expect((logAuditTx as jest.Mock).mock.calls.at(-1)?.[0]).toBe(txClient) // identity, not structural equality
  })

  it("writes nothing when TOTP was disabled or re-enrolled mid-request", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    await expect(regenerateBackupCodes("123456")).resolves.toEqual({ error: "Authenticator is not enabled" })
    expect(prisma.backupCode.createMany).not.toHaveBeenCalled()
    expect(prisma.backupCode.deleteMany).not.toHaveBeenCalled()
  })

  it("explains a replayed code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "totp_replay" })
    await expect(regenerateBackupCodes("123456")).resolves.toEqual({ error: "That code was already used — wait for the next code" })
  })

  it("is rate-limited", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    const res = await regenerateBackupCodes("123456")
    expect(res).toHaveProperty("error")
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("rejects an invalid code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "totp_invalid" })
    await expect(regenerateBackupCodes("123456")).resolves.toEqual({ error: "Invalid code" })
    expect(prisma.backupCode.deleteMany).not.toHaveBeenCalled()
  })
})

describe("disableTotp", () => {
  const enrolled = { id: 7, email: "admin@example.com", totpSecret: `enc:${SECRET}`, totpEnabledAt: new Date() }

  it.each([["totp"], ["backup"]])("disables with a valid %s code", async (via) => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via, remaining: 3 })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await expect(disableTotp("123456")).resolves.toEqual({ success: true })
    expect(verifySecondFactor).toHaveBeenCalledWith(enrolled, "123456", { tx: txClient })
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 7, totpSecret: enrolled.totpSecret, totpEnabledAt: { not: null } },
      data: { totpSecret: null, totpPendingSecret: null, totpEnabledAt: null, totpLastStep: null },
    })
    expect(prisma.backupCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 7 } })
    expectAuditTx(7, "TOTP_DISABLED", "User", 7, { via })
    expect((logAuditTx as jest.Mock).mock.calls.at(-1)?.[0]).toBe(txClient) // identity, not structural equality
    expect(sendEmail).toHaveBeenCalledWith(
      "admin@example.com", expect.stringContaining("turned off"), expect.any(String), expect.stringContaining("turned off"),
    )
  })

  it("throws (tx rolls back, no email) when the audit write fails", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp", remaining: 3 })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    await expect(disableTotp("123456")).rejects.toThrow("audit down")
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it("rolls back the backup-code consumption when the audit write fails", async () => {
    // Stateful fake: $transaction snapshots and restores on throw, like Postgres.
    const db = { backupCodeUsed: false }
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (fn: (tx: typeof prisma) => unknown) => {
      const snapshot = { ...db }
      try {
        return await fn(txClient)
      } catch (err) {
        Object.assign(db, snapshot)
        throw err
      }
    })
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    // Consumption only happens through the tx handed in by disableTotp.
    ;(verifySecondFactor as jest.Mock).mockImplementation(async (_u, _c, opts?: { tx?: unknown }) => {
      if (opts?.tx !== txClient) throw new Error("consumed outside the disable transaction")
      db.backupCodeUsed = true
      return { ok: true, via: "backup", remaining: 3 }
    })
    ;(logAuditTx as jest.Mock).mockRejectedValueOnce(new Error("audit down"))
    await expect(disableTotp("abcd-efgh")).rejects.toThrow("audit down")
    expect(db.backupCodeUsed).toBe(false)
  })

  it("does not wipe an enrolment that changed mid-request", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    await expect(disableTotp("123456")).resolves.toEqual({ error: "Authenticator is not enabled" })
    expect(verifySecondFactor).not.toHaveBeenCalled()
    expect(prisma.backupCode.deleteMany).not.toHaveBeenCalled()
    expect(logAuditTx).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it("still succeeds when the security notice fails", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp down"))
    await expect(disableTotp("123456")).resolves.toEqual({ success: true })
  })

  it("explains a replayed code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "totp_replay" })
    await expect(disableTotp("123456")).resolves.toEqual({ error: "That code was already used — wait for the next code" })
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1) // lock only, no clear
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("rejects an invalid code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(enrolled)
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "backup_invalid" })
    await expect(disableTotp("123456")).resolves.toEqual({ error: "Invalid code" })
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1) // lock only, no clear
    expect(logAuditTx).not.toHaveBeenCalled()
  })

  it("is rate-limited", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    const res = await disableTotp("123456")
    expect(res).toHaveProperty("error")
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("errors when not enabled", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...enrolled, totpEnabledAt: null })
    await expect(disableTotp("123456")).resolves.toEqual({ error: "Authenticator is not enabled" })
  })
})
