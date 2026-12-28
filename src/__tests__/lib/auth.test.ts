/** @jest-environment node */
import { compare, hash, hashSync } from "bcryptjs"
import NextAuth from "next-auth"
import { dbRateLimit } from "@/lib/dbRateLimit"

// spy on the real compare() so the timing-equalisation test can assert
// it was invoked, without disturbing the genuine bcrypt behaviour every other
// test in this file relies on (hash() above is real too).
jest.mock("bcryptjs", () => {
  const actual = jest.requireActual("bcryptjs")
  return { ...actual, compare: jest.fn(actual.compare) }
})

// default to "allowed" so every existing test (most pass no IP, so this
// is never even called) keeps working; the dedicated rate-limit tests below
// override it per-case.
jest.mock("@/lib/dbRateLimit", () => ({ dbRateLimit: jest.fn().mockResolvedValue(true) }))

// The email lookup resolves an id via one raw lower(email) query, then loads the
// row by id. Default the id query to a hit so each test's findUnique mock decides
// hit vs miss; the normalisation suite overrides it per case.
jest.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    appSetting: {
      findUnique: jest.fn(),
    },
    backupCode: { findFirst: jest.fn().mockResolvedValue(null) },
    passkey: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    trustedDevice: {
      create: jest.fn().mockResolvedValue({ id: "grant1" }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
  }
  // Interactive transactions run against the same mocks (claimAttempt uses tx.user.update).
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma))
  return { prisma }
})

// next-auth v5 is ESM-only; mock it so Jest (CJS) can load @/auth
jest.mock("next-auth", () => {
  class CredentialsSignin extends Error {
    code = ""
  }
  return {
    __esModule: true,
    default: jest.fn(() => ({ auth: jest.fn(), handlers: {}, signIn: jest.fn(), signOut: jest.fn() })),
    CredentialsSignin,
  }
})

jest.mock("next-auth/providers/credentials", () => ({
  __esModule: true,
  default: jest.fn((opts: unknown) => opts),
}))

jest.mock("@/auth.config", () => ({ authConfig: {} }))

jest.mock("@/lib/otp", () => ({
  generateOtp: jest.fn(() => "123456"),
  hashOtp: jest.fn((code: string) => `hashed:${code}`),
  sendOtpEmail: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/lib/notifications", () => ({
  notifyFailedLogin: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/lib/totpVerify", () => ({ verifySecondFactor: jest.fn() }))

jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined) }))

jest.mock("@simplewebauthn/server", () => ({ verifyAuthenticationResponse: jest.fn() }))

jest.mock("@/lib/webauthn", () => ({
  getRelyingParty: jest.fn(() => ({ rpID: "crm.example.org", origin: "https://crm.example.org" })),
  consumeChallenge: jest.fn(),
}))

jest.mock("@/lib/trustedDevice", () => ({
  DEVICE_TRUST_GRANT_PREFIX: "grant:",
  DEVICE_TRUST_GRANT_TTL_MS: 300000,
  generateDeviceToken: jest.fn(() => "random-proof"),
  parseTrustedDeviceCookie: jest.fn((cookieHeader: string | null | undefined) => {
    if (!cookieHeader) return null
    for (const part of cookieHeader.split(";")) {
      const eq = part.indexOf("=")
      if (eq === -1) continue
      const name = part.slice(0, eq).trim()
      if (name === "trusted_device") return part.slice(eq + 1).trim() || null
    }
    return null
  }),
  hashDeviceToken: jest.fn((token: string) => `hashed_device:${token}`),
}))

import { prisma } from "@/lib/prisma"
import { authorizeCredentials, authorizePasskey, AccountLocked, OtpSent, OtpDeliveryFailed, TotpRequired } from "@/auth"
import { jwtCallback } from "@/lib/sessionJwt"
import { verifySecondFactor } from "@/lib/totpVerify"
import { hashOtp, sendOtpEmail } from "@/lib/otp"
import { logAudit } from "@/lib/audit"
import { verifyAuthenticationResponse } from "@simplewebauthn/server"
import { consumeChallenge, getRelyingParty } from "@/lib/webauthn"

const nextAuthOptions = (NextAuth as jest.Mock).mock.calls[0][0]

// Minimal Request stub carrying x-forwarded-for (a trusted reverse proxy appends
// the real client IP as the rightmost entry).
const reqWithIp = (xff: string) =>
  ({ headers: { get: (k: string) => (k === "x-forwarded-for" ? xff : null) } }) as unknown as Request

const baseUser = {
  id: 1,
  name: "Admin User",
  email: "admin@example.com",
  role: "ADMIN",
  failedLoginAttempts: 0,
  lockedUntil: null,
  otpCode: null,
  otpExpiresAt: null,
  passwordHash: hashSync("correctpassword", 4),
}

describe("authorizeCredentials", () => {
  beforeEach(() => jest.clearAllMocks())

  it("returns null when credentials are missing", async () => {
    expect(await authorizeCredentials({})).toBeNull()
    expect(await authorizeCredentials({ email: "a@b.com" })).toBeNull()
    expect(await authorizeCredentials({ password: "pass" })).toBeNull()
  })

  it("returns null when user not found in database", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(null)
    const result = await authorizeCredentials({
      email: "nobody@example.com",
      password: "password123",
    })
    expect(result).toBeNull()
  })

  it("returns null for a soft-deleted (archived) user on a correct password", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, archivedAt: new Date() })
    const result = await authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    expect(result).toBeNull()
    expect(prisma.user.update).not.toHaveBeenCalled()
  })

  it("returns null when password is incorrect and increments counter", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    const result = await authorizeCredentials({
      email: "admin@example.com",
      password: "wrongpassword",
    })
    expect(result).toBeNull()
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ failedLoginAttempts: { increment: 1 } }) })
    )
  })

  it("records the source IP on a failed-login audit entry", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await authorizeCredentials(
      { email: "admin@example.com", password: "wrongpassword" },
      reqWithIp("203.0.113.9, 10.0.0.1"),
    )
    expect(logAudit).toHaveBeenCalledWith(
      baseUser.id, "USER_LOGIN_FAILED", "User", baseUser.id, { reason: "invalid_password" }, "10.0.0.1",
    )
  })

  it("locks account after 5 failed attempts", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash, failedLoginAttempts: 4,
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 5 })
    await authorizeCredentials({ email: "admin@example.com", password: "wrongpassword" })
    const updateCall = (prisma.user.update as jest.Mock).mock.calls[0][0]
    expect(updateCall.data.failedLoginAttempts).toEqual({ increment: 1 })
    // The lock is written in the same transaction as the 5th claim.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: baseUser.id },
      data: { lockedUntil: expect.any(Date), failedLoginAttempts: 0 },
    })
  })

  it("re-locks after a previous password lockout has expired", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash, failedLoginAttempts: 4,
      lockedUntil: new Date(Date.now() - 60 * 1000), // previous lock, now expired
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 5 })
    await authorizeCredentials({ email: "admin@example.com", password: "wrongpassword" })
    // The claim must match null OR an expired lock — not `lockedUntil: null` alone,
    // otherwise the where-clause never matches and the account never re-locks.
    expect((prisma.user.update as jest.Mock).mock.calls[0][0].where).toEqual({
      id: baseUser.id,
      failedLoginAttempts: { lt: 5 },
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: expect.any(Date) } }],
    })
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: baseUser.id },
      data: { lockedUntil: expect.any(Date), failedLoginAttempts: 0 },
    })
  })

  it("heals a counter stuck at >= 5 with no live lock before claiming", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, failedLoginAttempts: 5, lockedUntil: null })
    // The `lt: 5` claim misses the stuck row; after the heal the retry claims slot 1.
    ;(prisma.user.update as jest.Mock)
      .mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "P2025" }))
      .mockResolvedValueOnce({ failedLoginAttempts: 1 })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    process.env.DISABLE_OTP = "true"
    try {
      const result = await authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
      // Without the heal the account is locked forever, even for the correct password.
      expect(result).not.toBeNull()
    } finally {
      delete process.env.DISABLE_OTP
    }
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: baseUser.id, failedLoginAttempts: { gte: 5 }, OR: [{ lockedUntil: null }, { lockedUntil: { lte: expect.any(Date) } }] },
      data: { failedLoginAttempts: 0 },
    })
    expect(prisma.user.update).toHaveBeenCalledTimes(2)
  })

  it("stays locked when the claim misses and there is no stuck counter to heal", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, failedLoginAttempts: 4 })
    ;(prisma.user.update as jest.Mock).mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }))
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    await expect(authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })).rejects.toBeInstanceOf(AccountLocked)
    expect(prisma.user.update).toHaveBeenCalledTimes(1)
    ;(prisma.user.update as jest.Mock).mockReset()
  })

  it("resets the failed-login counter when it locks", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash, failedLoginAttempts: 4,
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 5 })
    await authorizeCredentials({ email: "admin@example.com", password: "wrongpassword" })
    const lockCall = (prisma.user.update as jest.Mock).mock.calls.find(
      (c) => c[0]?.data?.lockedUntil instanceof Date
    )
    expect(lockCall).toBeDefined()
    // Counter zeroed atomically with the lock — otherwise a single wrong attempt
    // after the 15-min window expires immediately re-locks (stale counter still ≥5).
    expect(lockCall[0].data.failedLoginAttempts).toBe(0)
  })

  it("claims the attempt before comparing: 10 concurrent wrong passwords get at most 5 compares", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, failedLoginAttempts: 0 })
    // DB stand-in: the `lt: 5` filter is evaluated atomically against the live counter.
    let counter = 0
    ;(prisma.user.update as jest.Mock).mockImplementation(async (args: { where: Record<string, unknown> }) => {
      if (!("failedLoginAttempts" in args.where)) return {} // the lock write of the 5th claim
      if (counter >= 5) throw Object.assign(new Error("not found"), { code: "P2025" })
      counter += 1
      return { failedLoginAttempts: counter }
    })
    ;(compare as jest.Mock).mockClear()
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => authorizeCredentials({ email: "admin@example.com", password: "wrongpassword" })),
    )
    const compared = results.filter((r) => r.status === "fulfilled").length
    const locked = results.filter((r) => r.status === "rejected" && r.reason instanceof AccountLocked).length
    expect(compared).toBe(5)
    expect(locked).toBe(5)
    // Fails if the claim ever runs after the compare: all 10 would compare.
    expect(compare).toHaveBeenCalledTimes(5)
  })

  it("claims the attempt before comparing: 10 concurrent wrong OTP codes get at most 5 compares", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash, otpCode: "hashed:123456", otpExpiresAt: new Date(Date.now() + 60_000),
    })
    let counter = 0
    ;(hashOtp as jest.Mock).mockClear()
    ;(prisma.user.update as jest.Mock).mockImplementation(async (args: { where: Record<string, unknown> }) => {
      if (!("failedOtpAttempts" in args.where)) return { failedLoginAttempts: 1 }
      if (counter >= 5) throw Object.assign(new Error("not found"), { code: "P2025" })
      counter += 1
      return { failedOtpAttempts: counter }
    })
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "000000" }),
      ),
    )
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(5)
    expect(results.filter((r) => r.status === "rejected" && r.reason instanceof AccountLocked).length).toBe(5)
    // hashOtp runs only after the claim: fails if the claim ever moves behind the compare.
    expect(hashOtp).toHaveBeenCalledTimes(5)
  })

  it("throws AccountLocked when the claim finds a lock written after the user row was read", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, lockedUntil: null })
    // DB says no row matches: lock (or counter 5) landed after the read.
    ;(prisma.user.update as jest.Mock).mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }))
    ;(compare as jest.Mock).mockClear()
    await expect(authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })).rejects.toBeInstanceOf(AccountLocked)
    expect(compare).not.toHaveBeenCalled()
  })

  it("throws AccountLocked when account is locked", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash, failedLoginAttempts: 5,
      lockedUntil: new Date(Date.now() + 10 * 60 * 1000),
    })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(AccountLocked)
  })

  it("throws OtpSent and stores OTP on valid password", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpSent)
    // DB stores the HMAC of the OTP, never the plaintext code
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ otpCode: "hashed:123456" }) })
    )
  })

  it("throws OtpDeliveryFailed and rolls back the stored OTP when email delivery fails", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(sendOtpEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp unavailable"))
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpDeliveryFailed)
    // The just-stored code is cleared, scoped to the hash we wrote so a
    // concurrent attempt's newer code is never wiped.
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ otpCode: "hashed:123456" }),
        data: { otpCode: null, otpExpiresAt: null },
      })
    )
  })

  it("still throws OtpDeliveryFailed when the rollback write also fails", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    ;(prisma.user.updateMany as jest.Mock).mockRejectedValueOnce(new Error("db blip"))
    ;(sendOtpEmail as jest.Mock).mockRejectedValueOnce(new Error("smtp unavailable"))
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpDeliveryFailed)
  })

  it("throws AccountLocked on valid password while OTP is locked (no bypass)", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash,
      failedOtpAttempts: 5,
      otpLockedUntil: new Date(Date.now() + 10 * 60 * 1000),
    })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(AccountLocked)
    // Must NOT issue a fresh OTP or reset the lockout (the only write is the password-attempt claim)
    expect(prisma.user.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ otpCode: expect.anything() }) }),
    )
  })

  it("issues a fresh OTP once the OTP lockout has expired (boundary)", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash,
      failedOtpAttempts: 5,
      otpLockedUntil: new Date(Date.now() - 1), // lock just expired
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpSent)
  })

  it("does not reset OTP lockout counters when issuing a new OTP", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser, passwordHash, failedOtpAttempts: 3, otpLockedUntil: null,
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpSent)
    const call = (prisma.user.update as jest.Mock).mock.calls[0][0]
    expect(call.data).not.toHaveProperty("failedOtpAttempts")
    expect(call.data).not.toHaveProperty("otpLockedUntil")
  })

  it("ignores DISABLE_OTP=true in production — still enforces OTP", async () => {
    const prevDisable = process.env.DISABLE_OTP
    const prevNodeEnv = process.env.NODE_ENV
    process.env.DISABLE_OTP = "true"
    ;(process.env as { NODE_ENV: string }).NODE_ENV = "production"
    try {
      const passwordHash = await hash("correctpassword", 10)
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
      ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
      await expect(
        authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
      ).rejects.toBeInstanceOf(OtpSent)
    } finally {
      process.env.DISABLE_OTP = prevDisable
      ;(process.env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv as string
    }
  })

  it("honours DISABLE_OTP=true outside production — bypasses OTP", async () => {
    const prevDisable = process.env.DISABLE_OTP
    const prevNodeEnv = process.env.NODE_ENV
    process.env.DISABLE_OTP = "true"
    ;(process.env as { NODE_ENV: string }).NODE_ENV = "development"
    try {
      const passwordHash = await hash("correctpassword", 10)
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
      const result = await authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
      expect(result).toMatchObject({ email: "admin@example.com" })
      expect(logAudit).toHaveBeenCalledWith(baseUser.id, "USER_LOGIN", "User", baseUser.id, { via: "otp_disabled" }, undefined)
    } finally {
      process.env.DISABLE_OTP = prevDisable
      ;(process.env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv as string
    }
  })

  it("returns VIEWER role user correctly after OTP step", async () => {
    const validOtpExpiry = new Date(Date.now() + 5 * 60 * 1000)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 5, name: "Secretary", email: "secretary@example.com",
      role: "VIEWER", failedLoginAttempts: 0, lockedUntil: null,
      passwordHash: hashSync("correctpassword", 4),
      otpCode: "hashed:654321", otpExpiresAt: validOtpExpiry,
    })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const result = await authorizeCredentials({
      email: "secretary@example.com",
      mode: "otp",
      password: "correctpassword",
      otp: "654321",
    })
    expect(result).toMatchObject({ role: "VIEWER" })
  })
})

describe("authorizeCredentials — email normalisation", () => {
  const findUnique = prisma.user.findUnique as jest.Mock
  const queryRaw = prisma.$queryRaw as jest.Mock
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.DISABLE_OTP
    queryRaw.mockResolvedValue([])
  })
  // clearAllMocks keeps implementations: restore the file-wide default hit.
  afterEach(() => queryRaw.mockResolvedValue([{ id: 1 }]))

  /** The `Prisma.Sql` passed to the nth `$queryRaw` call. */
  const rawSql = (n = 0) => queryRaw.mock.calls[n][0] as { strings: string[]; values: unknown[] }

  /** Mocks the lower(email) id hit and the fetch-by-id returning `row`. */
  const storedRow = (row: Record<string, unknown>) => {
    queryRaw.mockResolvedValue([{ id: row.id }])
    findUnique.mockResolvedValueOnce(row)
  }

  it("miss: one lower(email) query, no row fetch, dummy bcrypt still runs", async () => {
    expect(await authorizeCredentials({ email: " Nobody@Example.com ", password: "x" })).toBeNull()
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(findUnique).not.toHaveBeenCalled()
    expect(compare).toHaveBeenCalledTimes(1)
  })

  it("id hit but row deleted before the fetch: treated as a miss, dummy bcrypt still runs", async () => {
    queryRaw.mockResolvedValue([{ id: 5 }])
    findUnique.mockResolvedValueOnce(null)
    expect(await authorizeCredentials({ email: "gone@example.com", password: "x" })).toBeNull()
    expect(compare).toHaveBeenCalledTimes(1)
  })

  it("lowercase hit: one id query, then the row by primary key", async () => {
    const passwordHash = await hash("correctpassword", 10)
    storedRow({ ...baseUser, id: 9, email: "admin@example.com", passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpSent)
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(findUnique).toHaveBeenCalledTimes(1)
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 9 } })
    expect((prisma.user.update as jest.Mock).mock.calls[0][0].where).toEqual(
      expect.objectContaining({ id: 9, failedLoginAttempts: { lt: 5 } }),
    )
  })

  it("mixed-case hit: a legacy Admin@Example.com row resolves from any-case, padded input", async () => {
    const passwordHash = await hash("correctpassword", 10)
    storedRow({ ...baseUser, id: 5, email: "Admin@Example.com", passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials({ email: "  aDMIN@example.COM ", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpSent)
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(rawSql().values).toEqual(["aDMIN@example.COM"]) // trimmed, case left to Postgres lower()
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 5 } })
  })

  it("returns null without any DB lookup when the email exceeds 254 chars", async () => {
    expect(await authorizeCredentials({ email: "a".repeat(250) + "@x.com", password: "x" })).toBeNull()
    expect(findUnique).not.toHaveBeenCalled()
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it("whitespace-only email: no DB lookup, but still counted by the IP throttle", async () => {
    const req = reqWithIp("203.0.113.7")
    await expect(authorizeCredentials({ email: "   ", password: "x" }, req)).resolves.toBeNull()
    expect(dbRateLimit).toHaveBeenCalledWith(expect.stringContaining("login:ip"), 10, expect.any(Number))
    expect(findUnique).not.toHaveBeenCalled()
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it("whitespace-only email is rejected when the IP throttle is exhausted", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    const req = reqWithIp("203.0.113.7")
    await expect(authorizeCredentials({ email: "   ", password: "x" }, req)).resolves.toBeNull()
    expect(dbRateLimit).toHaveBeenCalledTimes(1)
  })

  it("OTP path: authenticates a legacy mixed-case account and consumes the OTP", async () => {
    const validOtpExpiry = new Date(Date.now() + 5 * 60 * 1000)
    storedRow({
      id: 5, name: "Secretary", email: "Admin@Example.com",
      role: "VIEWER", failedLoginAttempts: 0, lockedUntil: null,
      passwordHash: hashSync("correctpassword", 4),
      otpCode: "hashed:654321", otpExpiresAt: validOtpExpiry,
    })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const result = await authorizeCredentials({ email: "  admin@EXAMPLE.com ", mode: "otp", password: "correctpassword", otp: "654321" })
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ id: "5", role: "VIEWER" })
    expect(logAudit).toHaveBeenCalledWith(5, "USER_LOGIN", "User", 5, { via: "otp" }, undefined)
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 5 }),
        data: expect.objectContaining({ otpCode: null }),
      })
    )
  })

  it("OTP path miss: a single lookup query, no row fetch", async () => {
    expect(await authorizeCredentials({ email: " Secretary@Example.com ", mode: "otp", password: "correctpassword", otp: "654321" })).toBeNull()
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(findUnique).not.toHaveBeenCalled()
  })

  it("lookup is a raw lower(email) = lower($1) query, so `_` and `%` are literal, not ILIKE wildcards", async () => {
    expect(await authorizeCredentials({ email: " A_min@Example.com ", password: "x" })).toBeNull()
    const sql = rawSql()
    expect(sql.strings.join("?")).toMatch(/lower\(email\) = lower\(\?\)/)
    expect(sql.strings.join("?")).not.toMatch(/ILIKE/i)
    expect(sql.values).toEqual(["A_min@Example.com"]) // bound parameter; Postgres lower() folds both sides
  })

  it("TOTP path: resolves a legacy mixed-case account via the shared lookup", async () => {
    const passwordHash = await hash("correctpassword", 10)
    storedRow({ ...baseUser, email: "Admin@Example.com", passwordHash, totpEnabledAt: new Date("2026-09-01"), totpSecret: "enc:secret", otpLockedUntil: null })
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    const result = await authorizeCredentials({ email: " ADMIN@example.com ", password: "correctpassword", mode: "totp", code: "123456" })
    expect(result).toMatchObject({ id: "1" })
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(verifySecondFactor).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), "123456", { resetLockouts: true })
  })

  it("returns null without a lookup when the password is not a string", async () => {
    expect(await authorizeCredentials({ email: "admin@example.com", password: 12345 as unknown as string })).toBeNull()
    expect(findUnique).not.toHaveBeenCalled()
  })

  it("demo path: looks up the normalised email directly (no raw query)", async () => {
    process.env.DEMO_MODE = "true"
    try {
      findUnique.mockResolvedValue({ id: 7, name: "Demo", email: "admin@demo.invalid", role: "ADMIN", archivedAt: null })
      const result = await authorizeCredentials({ email: " Admin@Demo.Invalid ", mode: "demo" })
      expect(result).toMatchObject({ id: "7" })
      expect(findUnique).toHaveBeenCalledWith({ where: { email: "admin@demo.invalid" } })
      expect(queryRaw).not.toHaveBeenCalled()
    } finally {
      delete process.env.DEMO_MODE
    }
  })

  it("counts case variants of one email against the same account's lockout counter", async () => {
    const passwordHash = await hash("correctpassword", 10)
    queryRaw.mockResolvedValue([{ id: baseUser.id }])
    findUnique.mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    for (const email of ["admin@example.com", "ADMIN@example.com", " Admin@Example.com "]) {
      await authorizeCredentials({ email, password: "wrongpassword" })
    }
    const updates = (prisma.user.update as jest.Mock).mock.calls
    expect(updates).toHaveLength(3)
    for (const [arg] of updates) {
      expect(arg.where).toEqual(expect.objectContaining({ id: baseUser.id, failedLoginAttempts: { lt: 5 } }))
      expect(arg.data.failedLoginAttempts).toEqual({ increment: 1 })
    }
  })
})

describe("authorizeCredentials — OTP mode", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Every claim reads the bumped counter back; a non-numeric row is a hard error.
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
  })

  it("returns null when otp field is missing", async () => {
    expect(await authorizeCredentials({ email: "a@b.com", mode: "otp", password: "correctpassword" })).toBeNull()
  })

  it("returns null — not throws — when otp is a non-string (e.g. JSON number)", async () => {
    expect(await authorizeCredentials({ email: "a@b.com", mode: "otp", password: "correctpassword", otp: 123456 })).toBeNull()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("returns null when user not found", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await authorizeCredentials({ email: "a@b.com", mode: "otp", password: "correctpassword", otp: "123456" })).toBeNull()
  })

  describe("password proof (AUD-1-01b)", () => {
    const validOtpUser = () => ({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
    })

    it("returns null with a valid code and no password, without touching failedOtpAttempts", async () => {
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(validOtpUser())
      expect(await authorizeCredentials({ email: "admin@example.com", mode: "otp", otp: "123456" })).toBeNull()
      expect(prisma.user.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ failedOtpAttempts: expect.anything() }) }),
      )
      expect(prisma.user.updateMany).not.toHaveBeenCalled()
    })

    it("returns null with a valid code and a wrong password, without touching failedOtpAttempts", async () => {
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(validOtpUser())
      ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
      expect(
        await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "wrong", otp: "123456" }),
      ).toBeNull()
      expect(prisma.user.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ failedOtpAttempts: expect.anything() }) }),
      )
      expect(prisma.user.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ otpCode: null }) }),
      )
    })

    it("counts a wrong password towards the password lock", async () => {
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(validOtpUser())
      ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
      await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "wrong", otp: "123456" })
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { failedLoginAttempts: { increment: 1 } } }),
      )
    })

    it("throws AccountLocked for the right password while OTP-locked", async () => {
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
        ...validOtpUser(),
        otpLockedUntil: new Date(Date.now() + 10 * 60 * 1000),
      })
      await expect(
        authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" }),
      ).rejects.toBeInstanceOf(AccountLocked)
    })

    it("signs in with a valid code and the right password", async () => {
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(validOtpUser())
      ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
      expect(
        await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" }),
      ).toMatchObject({ id: "1" })
    })
  })

  it("returns null when no OTP is stored on user", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser })
    expect(await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })).toBeNull()
  })

  it("returns null when OTP is expired", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() - 1000),
    })
    expect(await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })).toBeNull()
  })

  it("returns null when OTP is wrong", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
    })
    expect(await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "999999" })).toBeNull()
  })

  it("validates the submitted code against the stored hash, not plaintext", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
    })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const result = await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    expect(result).toMatchObject({ id: "1" })
  })

  it("throws AccountLocked when OTP-locked even if the OTP has expired", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() - 1000), // expired
      failedOtpAttempts: 5,
      otpLockedUntil: new Date(Date.now() + 10 * 60 * 1000),
    })
    await expect(
      authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    ).rejects.toBeInstanceOf(AccountLocked)
  })

  it("throws AccountLocked when OTP-locked and no OTP is stored", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      failedOtpAttempts: 5,
      otpLockedUntil: new Date(Date.now() + 10 * 60 * 1000),
    })
    await expect(
      authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    ).rejects.toBeInstanceOf(AccountLocked)
  })

  it("throws AccountLocked when password-locked, even with a valid OTP (no bypass)", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      lockedUntil: new Date(Date.now() + 10 * 60 * 1000),
    })
    await expect(
      authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    ).rejects.toBeInstanceOf(AccountLocked)
    // Must NOT consume the OTP or mint a session while password-locked
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
  })

  it("re-locks after a previous OTP lockout has expired", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      failedOtpAttempts: 4,
      otpLockedUntil: new Date(Date.now() - 60 * 1000), // previous OTP lock, now expired
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 5 })
    await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "999999" })
    const claimCall = (prisma.user.update as jest.Mock).mock.calls.find((c) => "failedOtpAttempts" in c[0].where)
    expect(claimCall[0].where).toEqual({
      id: baseUser.id,
      failedOtpAttempts: { lt: 5 },
      OR: [{ otpLockedUntil: null }, { otpLockedUntil: { lte: expect.any(Date) } }],
    })
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: baseUser.id },
      data: { otpLockedUntil: expect.any(Date), failedOtpAttempts: 0 },
    })
  })

  it("resets the failed-OTP counter when it locks", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      failedOtpAttempts: 4,
    })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 5 })
    await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "999999" })
    const lockCall = (prisma.user.update as jest.Mock).mock.calls.find(
      (c) => c[0]?.data?.otpLockedUntil instanceof Date
    )
    expect(lockCall).toBeDefined()
    expect(lockCall[0].data.failedOtpAttempts).toBe(0)
  })

  it("returns user and clears OTP fields on valid OTP", async () => {
    const validExpiry = new Date(Date.now() + 5 * 60 * 1000)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...baseUser,
      otpCode: "hashed:123456",
      otpExpiresAt: validExpiry,
    })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    const result = await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    expect(result).toMatchObject({ id: "1", name: "Admin User", email: "admin@example.com", role: "ADMIN" })
    // consume must be a single conditional updateMany (verify + clear
    // atomically), never a separate findFirst-then-update.
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: baseUser.id, otpCode: "hashed:123456" }),
        data: expect.objectContaining({ otpCode: null, otpExpiresAt: null }),
      })
    )
  })

  it("OTP consume resets only the OTP fields, leaving the password counter to verifyPassword's CAS", async () => {
    const validExpiry = new Date(Date.now() + 5 * 60 * 1000)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, otpCode: "hashed:123456", otpExpiresAt: validExpiry })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    const consume = (prisma.user.updateMany as jest.Mock).mock.calls.find(([a]) => "otpCode" in (a.where ?? {}))
    expect(consume?.[0].data).toEqual({ otpCode: null, otpExpiresAt: null, failedOtpAttempts: 0, otpLockedUntil: null })
  })

  it("only lets one of two concurrent requests consume the same OTP", async () => {
    const validExpiry = new Date(Date.now() + 5 * 60 * 1000)
    const storedUser = { ...baseUser, otpCode: "hashed:123456", otpExpiresAt: validExpiry }
    // Both concurrent requests read the same still-valid row (simulating the
    // race window before either has written its clear).
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(storedUser)

    // Simulate the DB: only the first updateMany whose where-clause still
    // matches the live row succeeds; once "consumed", every later call
    // (even with an identical where-clause) affects zero rows — exactly how
    // Postgres serializes concurrent UPDATE ... WHERE statements on one row.
    let consumed = false
    ;(prisma.user.updateMany as jest.Mock).mockImplementation(async (args: { where: Record<string, unknown> }) => {
      if (!("otpCode" in args.where)) return { count: 1 } // password-counter reset / attempt refund
      if (consumed) return { count: 0 }
      consumed = true
      return { count: 1 }
    })

    const [first, second] = await Promise.all([
      authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" }),
      authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" }),
    ])

    const results = [first, second]
    const successes = results.filter((r) => r !== null)
    const failures = results.filter((r) => r === null)
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(1)
    expect(successes[0]).toMatchObject({ id: "1" })
  })

  it("refunds the claimed attempt when a correct code loses the consume race", async () => {
    const storedUser = { ...baseUser, otpCode: "hashed:123456", otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000) }
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(storedUser)
    ;(prisma.user.updateMany as jest.Mock).mockImplementation(async (args: { where: Record<string, unknown> }) =>
      "otpCode" in args.where ? { count: 0 } : { count: 1 },
    )
    const result = await authorizeCredentials({
      email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456",
    })
    expect(result).toBeNull()
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 1, failedOtpAttempts: { gt: 0 } },
      data: { failedOtpAttempts: { decrement: 1 } },
    })
  })

  it("throws when the claimed counter is not a number", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({})
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" }),
    ).rejects.toThrow("not a number")
  })

  it("retries the post-login counter reset once and still logs in when it keeps failing", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser })
    ;(prisma.user.updateMany as jest.Mock).mockRejectedValue(new Error("db blip"))
    process.env.DISABLE_OTP = "true"
    try {
      const result = await authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
      expect(result).not.toBeNull()
    } finally {
      delete process.env.DISABLE_OTP
    }
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(2)
  })
})

describe("jwtCallback — role refresh", () => {
  beforeEach(() => jest.clearAllMocks())

  it("stamps role and id from user at sign-in without a DB hit", async () => {
    const token = await jwtCallback({ token: {}, user: { id: "7", role: "ADMIN" } })
    expect(token).toMatchObject({ id: "7", role: "ADMIN" })
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("re-fetches the current role from the DB on subsequent requests", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ role: "VIEWER" })
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: Date.now() } })
    expect(token?.role).toBe("VIEWER")
    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 } })
    )
  })

  it("invalidates the session when the user no longer exists", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(null)
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN" } })
    expect(token).toBeNull()
  })

  it("invalidates the session when token.id is not a number", async () => {
    // A malformed id would parseInt to NaN and crash the Prisma query; guard it.
    const token = await jwtCallback({ token: { id: "abc", role: "ADMIN" } })
    expect(token).toBeNull()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("returns the token unchanged with no DB call when it has no id", async () => {
    const token = await jwtCallback({ token: { foo: "bar" } as never })
    expect(token).toMatchObject({ foo: "bar" })
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("keeps the session when the account is password-locked — a stranger's bad guesses must not sign staff out", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN",
      lockedUntil: new Date(Date.now() + 15 * 60 * 1000),
      otpLockedUntil: null,
      sessionsValidFrom: null,
    })
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: Date.now() } })
    expect(token).not.toBeNull()
    expect(token?.role).toBe("ADMIN")
  })

  it("keeps the session when the account is OTP-locked — OTP lock is login-phase only", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN",
      lockedUntil: null,
      sessionsValidFrom: null,
    })
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: Date.now() } })
    expect(token).not.toBeNull()
    expect(token?.role).toBe("ADMIN")
  })

  it("keeps the session when a lock has already expired", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "VIEWER",
      lockedUntil: new Date(Date.now() - 60 * 1000),
      otpLockedUntil: null,
    })
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: Date.now() } })
    expect(token?.role).toBe("VIEWER")
  })

  it("drops the email claim and stamps timestamps at sign-in", async () => {
    const token = await jwtCallback({ token: { email: "u@x.com" }, user: { id: "7", role: "ADMIN" } })
    expect(token?.email).toBeUndefined()
    expect(typeof token?.loginAt).toBe("number")
    expect(typeof token?.lastActivity).toBe("number")
  })

  it("invalidates a token issued before sessionsValidFrom — logout", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null,
      sessionsValidFrom: new Date(5000),
    })
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: 1000, lastActivity: Date.now() } })
    expect(token).toBeNull()
  })

  it("keeps a token issued after sessionsValidFrom", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null,
      sessionsValidFrom: new Date(5000),
    })
    // Use a recent loginAt + explicit remember:false so the non-remember 4h hard cap
    // doesn't fire — this test only exercises the sessionsValidFrom boundary,
    // not session lifetime.
    const recentLogin = Date.now() - 60_000
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", remember: false, loginAt: recentLogin, lastActivity: Date.now() } })
    expect(token?.role).toBe("ADMIN")
  })

  it("invalidates a session idle past the window", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null, sessionsValidFrom: null,
    })
    // 3h of inactivity exceeds every configurable window (max 120 min), so this
    // holds regardless of the cached idle-setting value.
    const stale = Date.now() - 3 * 60 * 60 * 1000
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: stale, lastActivity: stale } })
    expect(token).toBeNull()
  })

  it("refreshes lastActivity for a recently-active session", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null, sessionsValidFrom: null,
    })
    const recent = Date.now() - 5 * 1000
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", loginAt: recent, lastActivity: recent } })
    expect(token?.role).toBe("ADMIN")
    expect(token?.lastActivity).toBeGreaterThan(recent)
  })

  it("invalidates a remembered token with no loginAt — fails closed on the 30-day cap (AUD-1-08)", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null, sessionsValidFrom: null,
    })
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", remember: true, lastActivity: Date.now() } })
    expect(token).toBeNull()
  })

  it("invalidates a remembered token logged in more than 30 days ago", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null, sessionsValidFrom: null,
    })
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", remember: true, loginAt: old, lastActivity: Date.now() } })
    expect(token).toBeNull()
  })

  it("keeps a remembered token logged in within 30 days", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      role: "ADMIN", lockedUntil: null, otpLockedUntil: null, sessionsValidFrom: null,
    })
    const recent = Date.now() - 10 * 24 * 60 * 60 * 1000
    const token = await jwtCallback({ token: { id: "7", role: "ADMIN", remember: true, loginAt: recent, lastActivity: Date.now() } })
    expect(token?.role).toBe("ADMIN")
  })
})

describe("authorizeCredentials — OTP email failure", () => {
  beforeEach(() => jest.clearAllMocks())

  it("logs the error and throws OtpDeliveryFailed when sendOtpEmail fails", async () => {
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    ;(sendOtpEmail as jest.Mock).mockRejectedValueOnce(new Error("SMTP connection refused"))

    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })

    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" })
    ).rejects.toBeInstanceOf(OtpDeliveryFailed)

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("[OTP]"),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    consoleSpy.mockRestore()
  })
})

const reqWithCookie = (cookie: string) =>
  ({ headers: { get: (k: string) => (k === "cookie" ? cookie : null) } }) as unknown as Request

describe("authorizeCredentials — trusted device skip", () => {
  beforeEach(() => jest.clearAllMocks())

  it("skips OTP and logs in when a valid trusted-device cookie matches", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue({
      id: "dev1",
      userId: 1,
      expiresAt: new Date(Date.now() + 1000),
    })
    ;(prisma.trustedDevice.update as jest.Mock).mockResolvedValue({})

    const result = await authorizeCredentials(
      { email: "admin@example.com", password: "correctpassword", mode: "password", remember: "false" },
      reqWithCookie("trusted_device=GOODTOKEN"),
    )

    // trusted-device skips OTP but honours the submitted `remember` flag
    // for session length — it no longer hardcodes remember:true.
    expect(result).toEqual({ id: "1", name: "Admin User", email: "admin@example.com", role: "ADMIN", remember: false })
    expect(sendOtpEmail).not.toHaveBeenCalled()
    expect(prisma.trustedDevice.update).toHaveBeenCalled() // lastUsedAt bumped
    expect(logAudit).toHaveBeenCalledWith(1, "USER_LOGIN", "User", 1, { via: "trusted_device" }, undefined)
  })

  it("clears a stale password-failure counter on a trusted-device login", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, failedLoginAttempts: 4 })
    ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue({ id: "dev1", userId: 1, expiresAt: new Date(Date.now() + 1000) })
    ;(prisma.trustedDevice.update as jest.Mock).mockResolvedValue({})
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 5 })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })

    await authorizeCredentials(
      { email: "admin@example.com", password: "correctpassword", mode: "password", remember: "false" },
      reqWithCookie("trusted_device=GOODTOKEN"),
    )

    // A correct 5th password still logs in: it drops only the lock its own claim set (matched on
    // the exact value), so a concurrent lock is never wiped.
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 1, lockedUntil: expect.any(Date) },
      data: { lockedUntil: null },
    })
  })

  it("still logs in when a concurrent failure makes the counter reset a no-op", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash, failedLoginAttempts: 4 })
    ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue({ id: "dev1", userId: 1, expiresAt: new Date(Date.now() + 1000) })
    ;(prisma.trustedDevice.update as jest.Mock).mockResolvedValue({})
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 })

    const result = await authorizeCredentials(
      { email: "admin@example.com", password: "correctpassword", mode: "password", remember: "false" },
      reqWithCookie("trusted_device=GOODTOKEN"),
    )

    expect(result).not.toBeNull()
  })

  it("releases the attempt it claimed on a first-time correct login (counter 1 -> 0, CAS on 1)", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue({ id: "dev1", userId: 1, expiresAt: new Date(Date.now() + 1000) })
    ;(prisma.trustedDevice.update as jest.Mock).mockResolvedValue({})
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })

    await authorizeCredentials(
      { email: "admin@example.com", password: "correctpassword", mode: "password", remember: "false" },
      reqWithCookie("trusted_device=GOODTOKEN"),
    )

    expect(prisma.user.updateMany).toHaveBeenCalledWith({ where: { id: 1, failedLoginAttempts: 1 }, data: { failedLoginAttempts: 0 } })
  })

  it("sends OTP when the cookie token does not match any device", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue(null)

    await expect(
      authorizeCredentials(
        { email: "admin@example.com", password: "correctpassword", mode: "password" },
        reqWithCookie("trusted_device=STALE"),
      ),
    ).rejects.toBeInstanceOf(OtpSent)
    expect(sendOtpEmail).toHaveBeenCalled()
  })

  it("sends OTP when there is no trusted-device cookie", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })

    await expect(
      authorizeCredentials(
        { email: "admin@example.com", password: "correctpassword", mode: "password" },
        reqWithIp("1.2.3.4"),
      ),
    ).rejects.toBeInstanceOf(OtpSent)
    expect(prisma.trustedDevice.findFirst).not.toHaveBeenCalled()
  })
})

describe("jwtCallback — remember windows", () => {
  beforeEach(() => jest.clearAllMocks())

  it("stamps remember from the user at sign-in", async () => {
    const token = await jwtCallback({
      token: {},
      user: { id: "1", role: "ADMIN", remember: true } as unknown as { id: string; role: "ADMIN" },
    })
    expect(token).not.toBeNull()
    expect((token as Record<string, unknown>).remember).toBe(true)
  })

  it("kills a non-remembered session past the 4h hard cap", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ role: "ADMIN", lockedUntil: null, sessionsValidFrom: null })
    const fourHoursOneMin = Date.now() - (4 * 60 + 1) * 60_000
    const token = await jwtCallback({
      token: { id: "1", role: "ADMIN", remember: false, loginAt: fourHoursOneMin, lastActivity: Date.now() },
    })
    expect(token).toBeNull()
  })

  it("keeps a remembered session well past 4h when recently active", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ role: "ADMIN", lockedUntil: null, sessionsValidFrom: null })
    const sixHoursAgo = Date.now() - 6 * 60 * 60_000
    const token = await jwtCallback({
      token: { id: "1", role: "ADMIN", remember: true, loginAt: sixHoursAgo, lastActivity: Date.now() - 60_000 },
    })
    expect(token).not.toBeNull()
  })

  it("kills a remembered session past the 30-day absolute cap even when active (AUD-1-08)", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ role: "ADMIN", lockedUntil: null, sessionsValidFrom: null })
    const thirtyOneDaysAgo = Date.now() - 31 * 24 * 60 * 60_000
    const token = await jwtCallback({
      token: { id: "1", role: "ADMIN", remember: true, loginAt: thirtyOneDaysAgo, lastActivity: Date.now() - 60_000 },
    })
    expect(token).toBeNull()
  })

  it("keeps an active remembered session 29 days after login", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ role: "ADMIN", lockedUntil: null, sessionsValidFrom: null })
    const twentyNineDaysAgo = Date.now() - 29 * 24 * 60 * 60_000
    const token = await jwtCallback({
      token: { id: "1", role: "ADMIN", remember: true, loginAt: twentyNineDaysAgo, lastActivity: Date.now() - 60_000 },
    })
    expect(token).not.toBeNull()
  })

  it("kills a remembered session idle past 7 days", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ role: "ADMIN", lockedUntil: null, sessionsValidFrom: null })
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60_000
    const token = await jwtCallback({
      token: { id: "1", role: "ADMIN", remember: true, loginAt: eightDaysAgo, lastActivity: eightDaysAgo },
    })
    expect(token).toBeNull()
  })
})

describe("jwtCallback — SESSION_IDLE_TIMEOUT_MINUTES guard", () => {
  it("ignores a 0 idle setting and keeps the 60-min default", async () => {
    // Isolate the module so getIdleMs starts with a fresh (empty) idle cache —
    // otherwise an earlier test's cached value masks the appSetting mock.
    await jest.isolateModulesAsync(async () => {
      const { jwtCallback: freshJwt } = await import("@/lib/sessionJwt")
      const { prisma: freshPrisma } = await import("@/lib/prisma")
      ;(freshPrisma.appSetting.findUnique as jest.Mock).mockResolvedValue({ value: "0" })
      ;(freshPrisma.user.findUnique as jest.Mock).mockResolvedValue({
        role: "ADMIN", lockedUntil: null, otpLockedUntil: null, sessionsValidFrom: null,
      })
      // Active, non-remembered session 1 min old. Honouring "0" would zero the idle
      // window and kill every session on its next request.
      const oneMinAgo = Date.now() - 60_000
      const token = await freshJwt({
        token: { id: "7", role: "ADMIN", remember: false, loginAt: oneMinAgo, lastActivity: oneMinAgo },
      })
      expect(token).not.toBeNull()
    })
  })
})

describe("authorizeCredentials — IP rate limit", () => {
  beforeEach(() => jest.clearAllMocks())

  it("rejects the attempt without touching the DB once the per-IP limit is hit", async () => {
    const { dbRateLimit } = await import("@/lib/dbRateLimit")
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    const result = await authorizeCredentials(
      { email: "admin@example.com", password: "whatever123" },
      reqWithIp("9.9.9.9"),
    )
    expect(result).toBeNull()
    expect(dbRateLimit).toHaveBeenCalledWith("login:ip:9.9.9.9", 10, 60_000)
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("also throttles the OTP step from the same IP", async () => {
    const { dbRateLimit } = await import("@/lib/dbRateLimit")
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    const result = await authorizeCredentials(
      { email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" },
      reqWithIp("9.9.9.9"),
    )
    expect(result).toBeNull()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("keys the login throttle on the shared unknown bucket when the rightmost XFF entry is not a valid IP", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    await authorizeCredentials({ email: "admin@example.com", password: "x" }, reqWithIp("999.1.1.1"))
    expect(dbRateLimit).toHaveBeenCalledWith("login:ip:unknown", 10, 60_000)
  })

  it("falls back to a shared bucket when no client IP is available", async () => {
    // Previously the throttle was skipped entirely when the IP couldn't be
    // parsed; keys it on `login:ip:unknown` so unparseable-IP requests
    // stay throttled, matching the sibling limiters.
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    const { dbRateLimit } = await import("@/lib/dbRateLimit")
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword" }),
    ).rejects.toBeInstanceOf(OtpSent)
    expect(dbRateLimit).toHaveBeenCalledWith("login:ip:unknown", 10, 60_000)
  })

  it("still allows a legitimate attempt under the limit", async () => {
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials(
        { email: "admin@example.com", password: "correctpassword" },
        reqWithIp("1.2.3.4"),
      ),
    ).rejects.toBeInstanceOf(OtpSent)
  })

  // AUD-7-14: the old E2E_ALLOW_TEST_OVERRIDES flag skipped this throttle. It is gone; a
  // stray value in the environment must not switch the throttle off.
  it("still applies the IP throttle when a stray E2E_ALLOW_TEST_OVERRIDES is set", async () => {
    const prev = process.env.E2E_ALLOW_TEST_OVERRIDES
    process.env.E2E_ALLOW_TEST_OVERRIDES = "true"
    try {
      const passwordHash = await hash("correctpassword", 10)
      ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
      ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
      const { dbRateLimit } = await import("@/lib/dbRateLimit")
      await expect(
        authorizeCredentials(
          { email: "admin@example.com", password: "correctpassword" },
          reqWithIp("9.9.9.9"),
        ),
      ).rejects.toBeInstanceOf(OtpSent)
      expect(dbRateLimit).toHaveBeenCalledWith(expect.stringMatching(/^login:ip:/), 10, 60_000)
    } finally {
      if (prev === undefined) delete process.env.E2E_ALLOW_TEST_OVERRIDES
      else process.env.E2E_ALLOW_TEST_OVERRIDES = prev
    }
  })
})

describe("authorizeCredentials — enumeration timing defence", () => {
  beforeEach(() => jest.clearAllMocks())

  it("runs a dummy bcrypt compare for an unknown email, at the same cost as a real one", async () => {
    const { compare } = await import("bcryptjs") as unknown as { compare: jest.Mock }
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(null)
    const result = await authorizeCredentials({ email: "nobody@example.com", password: "whatever123" })
    expect(result).toBeNull()
    // A real bcrypt hash string (cost-12) — proves the dummy compare actually
    // ran the same bcrypt work as the known-user path, not just a no-op.
    expect(compare).toHaveBeenCalledWith("whatever123", expect.stringMatching(/^\$2[aby]\$12\$/))
  })

  it("does not run the dummy compare on the known-email path", async () => {
    const { compare } = await import("bcryptjs") as unknown as { compare: jest.Mock }
    const passwordHash = await hash("correctpassword", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "wrongpassword" }),
    ).resolves.toBeNull()
    expect(compare).toHaveBeenCalledTimes(1)
    expect(compare).toHaveBeenCalledWith("wrongpassword", passwordHash)
  })

  // AUD-1-10: input over the 1024 cap is refused before the user
  // lookup and bcrypt, and never bumps the lockout counter.
  it("rejects a password over 1024 characters without lookup, bcrypt or lockout writes", async () => {
    const { compare } = await import("bcryptjs") as unknown as { compare: jest.Mock }
    ;(prisma.$queryRaw as jest.Mock).mockClear()
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "x".repeat(1025) }),
    ).resolves.toBeNull()
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
    expect(compare).not.toHaveBeenCalled()
    expect(prisma.user.update).not.toHaveBeenCalled()
  })

  it("still accepts an existing password shorter than the new 10-character minimum", async () => {
    const passwordHash = await hash("Old8char", 10)
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 0, failedOtpAttempts: 0 })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "Old8char" }),
    ).rejects.toBeInstanceOf(OtpSent)
  })
})


describe("OTP-bound device trust grants", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, otpCode: "hashed:123456", otpExpiresAt: new Date(Date.now() + 600000) })
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  })

  it("issues a short-lived pending device only after remembered OTP success", async () => {
    const now = Date.now()
    const user = await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456", remember: "true" })
    expect(user).toMatchObject({ deviceTrustGrant: "grant1" })
    const { data } = (prisma.trustedDevice.create as jest.Mock).mock.calls[0][0]
    expect(data).toMatchObject({ userId: 1, tokenHash: "grant:hashed_device:random-proof" })
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(now + 300000)
    expect(data.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 300000)
    expect(prisma.trustedDevice.deleteMany).toHaveBeenCalledWith({ where: { userId: 1, tokenHash: { startsWith: "grant:" }, expiresAt: { lte: expect.any(Date) } } })
  })

  it("does not issue proof without remember selected", async () => {
    const user = await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456" })
    expect(user).not.toHaveProperty("deviceTrustGrant")
    expect(prisma.trustedDevice.create).not.toHaveBeenCalled()
  })

  it("does not issue proof when OTP consumption loses a race", async () => {
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await authorizeCredentials({ email: "admin@example.com", mode: "otp", password: "correctpassword", otp: "123456", remember: "true" })).toBeNull()
    expect(prisma.trustedDevice.create).not.toHaveBeenCalled()
  })

  it("copies proof from the authenticated user into the signed JWT", async () => {
    const user = { id: "1", role: "ADMIN" as const, deviceTrustGrant: "grant1" }
    expect(await jwtCallback({ token: {}, user })).toMatchObject({ deviceTrustGrant: "grant1" })
  })

  it("clears previous proof on a new login without OTP", async () => {
    const token = await jwtCallback({ token: { deviceTrustGrant: "old" }, user: { id: "1", role: "ADMIN" } })
    expect(token?.deviceTrustGrant).toBeUndefined()
  })
})


test("session callback passes only the signed JWT grant to trustDevice", async () => {
  const config = nextAuthOptions
  const session = { user: { id: "1", role: "ADMIN" }, deviceTrustGrant: "untrusted" }
  const result = await config.callbacks.session({ session, token: { id: "1", role: "ADMIN", deviceTrustGrant: "signed-grant" } })
  expect(result.deviceTrustGrant).toBe("signed-grant")
  const withoutProof = await config.callbacks.session({ session, token: { id: "1", role: "ADMIN" } })
  expect(withoutProof.deviceTrustGrant).toBeUndefined()
})

test("session callback exposes the remember claim for the client idle timer", async () => {
  const session = { user: { id: "1", role: "ADMIN" } }
  const remembered = await nextAuthOptions.callbacks.session({ session, token: { id: "1", role: "ADMIN", remember: true } })
  expect(remembered.remember).toBe(true)
  const shortLived = await nextAuthOptions.callbacks.session({ session: { user: { id: "1", role: "ADMIN" } }, token: { id: "1", role: "ADMIN" } })
  expect(shortLived.remember).toBe(false)
})

test("remembered trusted-cookie login cannot issue a new OTP grant", async () => {
  jest.clearAllMocks()
  const passwordHash = await hash("correctpassword", 10)
  ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...baseUser, passwordHash })
  ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue({ id: "dev1" })
  const result = await authorizeCredentials(
    { email: "admin@example.com", password: "correctpassword", remember: "true" },
    reqWithCookie("trusted_device=GOODTOKEN"),
  )
  expect(result).toMatchObject({ id: "1", remember: true })
  expect(result).not.toHaveProperty("deviceTrustGrant")
  expect(prisma.trustedDevice.create).not.toHaveBeenCalled()
})

describe("authorizeCredentials — TOTP", () => {
  const totpUser = async () => ({
    ...baseUser,
    passwordHash: await hash("correctpassword", 4),
    totpEnabledAt: new Date("2026-09-01"),
    totpSecret: "enc:secret",
    otpLockedUntil: null,
  })
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.DISABLE_OTP
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
  })

  it("password step throws TotpRequired for an enrolled user and sends no email", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "password" }),
    ).rejects.toBeInstanceOf(TotpRequired)
    expect(sendOtpEmail).not.toHaveBeenCalled()
  })

  it("emailFallback=true issues the email OTP only when no unused backup codes remain", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(prisma.backupCode.findFirst as jest.Mock).mockResolvedValue(null)
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "password", emailFallback: "true" }),
    ).rejects.toBeInstanceOf(OtpSent)
    expect(prisma.backupCode.findFirst).toHaveBeenCalledWith({ where: { userId: 1, usedAt: null }, select: { id: true } })
    expect(sendOtpEmail).toHaveBeenCalled()
  })

  it("emailFallback=true is refused (TotpRequired, no email) while unused backup codes exist (AUD-1-18)", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(prisma.backupCode.findFirst as jest.Mock).mockResolvedValue({ id: "b1" })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "password", emailFallback: "true" }),
    ).rejects.toMatchObject({ code: "TotpRequiredBackup" })
    expect(sendOtpEmail).not.toHaveBeenCalled()
  })

  it("password step signals unused backup codes with the TotpRequiredBackup code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(prisma.backupCode.findFirst as jest.Mock).mockResolvedValue({ id: "b1" })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "password" }),
    ).rejects.toMatchObject({ code: "TotpRequiredBackup" })
  })

  it("password step uses the plain TotpRequired code when no backup codes remain", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(prisma.backupCode.findFirst as jest.Mock).mockResolvedValue(null)
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "password" }),
    ).rejects.toMatchObject({ code: "TotpRequired" })
  })

  it("trusted device still bypasses TOTP", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(prisma.trustedDevice.findFirst as jest.Mock).mockResolvedValue({ id: "dev1" })
    const req = { headers: { get: (k: string) => (k === "cookie" ? "trusted_device=tok" : null) } } as unknown as Request
    const result = await authorizeCredentials({ email: "admin@example.com", password: "correctpassword" }, req)
    expect(result).toMatchObject({ id: "1" })
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("totp mode signs in with password + valid code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    const result = await authorizeCredentials({
      email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456",
    })
    expect(result).toMatchObject({ id: "1", email: "admin@example.com" })
    // Counter reset is folded into verifySecondFactor's write — no separate reset update.
    expect(verifySecondFactor).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), "123456", { resetLockouts: true })
    expect(prisma.user.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ failedOtpAttempts: 0 }) }),
    )
  })

  it("totp mode rejects a valid code with a wrong password, without checking the code", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    const result = await authorizeCredentials({
      email: "admin@example.com", password: "wrong", mode: "totp", code: "123456",
    })
    expect(result).toBeNull()
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("totp mode rejects a missing password", async () => {
    expect(await authorizeCredentials({ email: "admin@example.com", mode: "totp", code: "123456" })).toBeNull()
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("totp mode rejects a user without TOTP enabled", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...(await totpUser()), totpEnabledAt: null })
    expect(
      await authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456" }),
    ).toBeNull()
    expect(verifySecondFactor).not.toHaveBeenCalled()
  })

  it("failed code counts toward the OTP lockout and audits the reason", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "totp_replay" })
    ;(prisma.user.update as jest.Mock).mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 5 })
    const result = await authorizeCredentials({
      email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456",
    })
    expect(result).toBeNull()
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { otpLockedUntil: expect.any(Date), failedOtpAttempts: 0 },
    })
    expect(logAudit).toHaveBeenCalledWith(1, "USER_LOGIN_FAILED", "User", 1, { reason: "totp_replay" }, undefined)
    expect(prisma.user.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ failedLoginAttempts: 0, lockedUntil: null }) }),
    )
  })

  it("unreadable stored secret is audited but does not count toward the OTP lockout", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    // Pin the claim result: a non-5th claim (an earlier test's leaked mock could make it the 5th).
    ;(prisma.user.update as jest.Mock).mockReset().mockResolvedValue({ failedLoginAttempts: 1, failedOtpAttempts: 1 })
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "totp_secret_unreadable" })
    const result = await authorizeCredentials({
      email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456",
    })
    expect(result).toBeNull()
    expect(logAudit).toHaveBeenCalledWith(1, "USER_LOGIN_FAILED", "User", 1, { reason: "totp_secret_unreadable" }, undefined)
    // The slot claimed before the compare is refunded, and no lock is applied.
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 1, failedOtpAttempts: { gt: 0 } },
      data: { failedOtpAttempts: { decrement: 1 } },
    })
    expect(prisma.user.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ otpLockedUntil: expect.any(Date) }) }),
    )
  })

  it("unreadable secret on the 5th claim releases the lock that claim set and restores 4 failures", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...(await totpUser()), failedOtpAttempts: 4 })
    ;(prisma.user.update as jest.Mock).mockImplementation(async (args: { where: Record<string, unknown> }) =>
      "failedOtpAttempts" in args.where ? { failedOtpAttempts: 5 } : { failedLoginAttempts: 1 },
    )
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: false, reason: "totp_secret_unreadable" })
    const result = await authorizeCredentials({
      email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456",
    })
    expect(result).toBeNull()
    const lockCall = (prisma.user.update as jest.Mock).mock.calls.find((c) => c[0]?.data?.otpLockedUntil instanceof Date)
    expect(lockCall).toBeDefined()
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 1, otpLockedUntil: lockCall[0].data.otpLockedUntil },
      data: { otpLockedUntil: null, failedOtpAttempts: 4 },
    })
    ;(prisma.user.update as jest.Mock).mockReset()
  })

  it("OTP-locked user gets AccountLocked in totp mode", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...(await totpUser()),
      otpLockedUntil: new Date(Date.now() + 60_000),
    })
    await expect(
      authorizeCredentials({ email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456" }),
    ).rejects.toBeInstanceOf(AccountLocked)
  })

  it("backup-code login audits BACKUP_CODE_USED with remaining count", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "backup", remaining: 9 })
    await authorizeCredentials({
      email: "admin@example.com", password: "correctpassword", mode: "totp", code: "AB3CD-EF4GH",
    })
    expect(logAudit).toHaveBeenCalledWith(1, "BACKUP_CODE_USED", "User", 1, { remaining: 9 }, undefined)
  })

  it("remember=true creates a device-trust grant after TOTP", async () => {
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(await totpUser())
    ;(verifySecondFactor as jest.Mock).mockResolvedValue({ ok: true, via: "totp" })
    const result = await authorizeCredentials({
      email: "admin@example.com", password: "correctpassword", mode: "totp", code: "123456", remember: "true",
    })
    expect(result).toMatchObject({ deviceTrustGrant: "grant1", remember: true })
  })
})

describe("authorizeCredentials — demo mode", () => {
  const demoUser = { ...baseUser, id: 9, email: "admin@demo.invalid", name: "Demo Admin", archivedAt: null }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValue(demoUser)
  })
  afterEach(() => { delete process.env.DEMO_MODE })

  it("rejects mode=demo when DEMO_MODE is off", async () => {
    expect(await authorizeCredentials({ email: "admin@demo.invalid", mode: "demo" })).toBeNull()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("rejects a non-reserved email even in demo mode", async () => {
    process.env.DEMO_MODE = "true"
    expect(await authorizeCredentials({ email: "admin@example.com", mode: "demo" })).toBeNull()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("trims and lowercases the demo email before the user lookup", async () => {
    process.env.DEMO_MODE = "true"
    await authorizeCredentials({ email: "  Admin@Demo.Invalid ", mode: "demo" })
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { email: "admin@demo.invalid" } })
  })

  it("rejects a missing or archived demo user", async () => {
    process.env.DEMO_MODE = "true"
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValueOnce(null)
    expect(await authorizeCredentials({ email: "admin@demo.invalid", mode: "demo" })).toBeNull()
    ;(prisma.user.findUnique as jest.Mock).mockResolvedValueOnce({ ...demoUser, archivedAt: new Date() })
    expect(await authorizeCredentials({ email: "admin@demo.invalid", mode: "demo" })).toBeNull()
  })

  it("signs in without password or second factor and creates no trust grant", async () => {
    process.env.DEMO_MODE = "true"
    const user = await authorizeCredentials({ email: "admin@demo.invalid", mode: "demo" })
    expect(user).toEqual({ id: "9", name: "Demo Admin", email: "admin@demo.invalid", role: "ADMIN", remember: false })
    expect(sendOtpEmail).not.toHaveBeenCalled()
    expect(prisma.trustedDevice.create).not.toHaveBeenCalled()
    expect(logAudit).toHaveBeenCalledWith(9, "USER_LOGIN", "User", 9, { demo: true }, undefined)
  })

  it("uses its own 120/min bucket, not the 10/min password bucket (#95)", async () => {
    process.env.DEMO_MODE = "true"
    const req = new Request("http://x", { headers: { "x-forwarded-for": "10.29.58.213" } })
    await authorizeCredentials({ email: "admin@demo.invalid", mode: "demo" }, req)
    expect(dbRateLimit).toHaveBeenCalledWith("login:demo:10.29.58.213", 120, 60_000)
    expect(dbRateLimit).not.toHaveBeenCalledWith("login:ip:10.29.58.213", 10, 60_000)
  })

  it("rejects a demo login once its bucket is exhausted", async () => {
    process.env.DEMO_MODE = "true"
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    expect(await authorizeCredentials({ email: "admin@demo.invalid", mode: "demo" })).toBeNull()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("rejects password/otp modes for demo emails so the shared users cannot be locked out", async () => {
    process.env.DEMO_MODE = "true"
    for (const mode of ["password", "otp", "totp", undefined]) {
      expect(await authorizeCredentials({ email: "admin@demo.invalid", password: "wrong", otp: "000000", code: "000000", mode })).toBeNull()
    }
    expect(prisma.user.update).not.toHaveBeenCalled()
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
    expect(sendOtpEmail).not.toHaveBeenCalled()
  })

  it("applies the password/otp guard to padded or mixed-case demo emails", async () => {
    process.env.DEMO_MODE = "true"
    for (const mode of ["password", "otp", "totp", undefined]) {
      expect(await authorizeCredentials({ email: "  Admin@Demo.Invalid ", password: "wrong", otp: "000000", code: "000000", mode })).toBeNull()
    }
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
    expect(prisma.user.update).not.toHaveBeenCalled()
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
    expect(sendOtpEmail).not.toHaveBeenCalled()
  })
})

describe("authorizePasskey", () => {
  const OLD_DEMO = process.env.DEMO_MODE
  const passkeyRow = (user: Record<string, unknown> = {}) => ({
    id: "pk1",
    credentialId: "cred-1",
    publicKey: Buffer.from([1, 2, 3]),
    counter: BigInt(5),
    transports: ["internal"],
    user: { ...baseUser, id: 7, archivedAt: null, otpLockedUntil: null, ...user },
  })
  const creds = (over: Record<string, unknown> = {}) => ({
    challengeId: "ch1",
    assertion: JSON.stringify({ id: "cred-1", response: {} }),
    remember: "true",
    ...over,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.DEMO_MODE
    ;(getRelyingParty as jest.Mock).mockReturnValue({ rpID: "crm.example.org", origin: "https://crm.example.org" })
    ;(consumeChallenge as jest.Mock).mockResolvedValue("login-ch")
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow())
    ;(prisma.passkey.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    ;(verifyAuthenticationResponse as jest.Mock).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 6 } })
  })
  afterAll(() => { process.env.DEMO_MODE = OLD_DEMO })

  it("signs in with a verified passkey — no password, no second factor, no device grant", async () => {
    const result = await authorizePasskey(creds())
    expect(result).toEqual({ id: "7", name: baseUser.name, email: baseUser.email, role: "ADMIN", remember: true })
    expect(consumeChallenge).toHaveBeenCalledWith("ch1", "login", null)
    expect(prisma.passkey.findUnique).toHaveBeenCalledWith({ where: { credentialId: "cred-1" }, include: { user: true } })
    expect(prisma.passkey.updateMany).toHaveBeenCalledWith({
      where: { id: "pk1", counter: BigInt(5) },
      data: { counter: BigInt(6), lastUsedAt: expect.any(Date) },
    })
    expect(logAudit).toHaveBeenCalledWith(7, "USER_LOGIN", "User", 7, { via: "passkey" }, undefined)
    expect(prisma.trustedDevice.create).not.toHaveBeenCalled()
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it("verifies with user verification against the consumed challenge", async () => {
    await authorizePasskey(creds())
    expect(verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({
      expectedChallenge: "login-ch",
      expectedOrigin: "https://crm.example.org",
      expectedRPID: "crm.example.org",
      requireUserVerification: true,
      credential: { id: "cred-1", publicKey: new Uint8Array([1, 2, 3]), counter: 5, transports: ["internal"] },
    }))
  })

  it("clears stale failure counters on success (compare-and-swap)", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ failedLoginAttempts: 3, failedOtpAttempts: 2 }))
    ;(prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
    await authorizePasskey(creds())
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 7, failedLoginAttempts: 3, failedOtpAttempts: 2 },
      data: { failedLoginAttempts: 0, failedOtpAttempts: 0 },
    })
  })

  it("skips the counter write when there is nothing to clear", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ failedLoginAttempts: 0, failedOtpAttempts: 0 }))
    await authorizePasskey(creds())
    expect(prisma.user.updateMany).not.toHaveBeenCalled()
  })

  it("honours remember=false", async () => {
    await expect(authorizePasskey(creds({ remember: "false" }))).resolves.toMatchObject({ remember: false })
  })

  it("rejects a consumed/expired challenge before any lookup", async () => {
    ;(consumeChallenge as jest.Mock).mockResolvedValue(null)
    expect(await authorizePasskey(creds())).toBeNull()
    expect(prisma.passkey.findUnique).not.toHaveBeenCalled()
  })

  it.each([
    ["malformed JSON", { assertion: "{not json" }],
    ["missing assertion", { assertion: undefined }],
    ["oversized assertion", { assertion: "x".repeat(16_385) }],
    ["no credential id", { assertion: JSON.stringify({ response: {} }) }],
  ])("rejects %s", async (_n, over) => {
    expect(await authorizePasskey(creds(over))).toBeNull()
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled()
  })

  it("rejects an unknown credential", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(null)
    expect(await authorizePasskey(creds())).toBeNull()
  })

  it("rejects an archived user", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ archivedAt: new Date() }))
    expect(await authorizePasskey(creds())).toBeNull()
    expect(verifyAuthenticationResponse).not.toHaveBeenCalled()
  })

  it("keeps an OTP-locked account locked", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ otpLockedUntil: new Date(Date.now() + 60_000) }))
    await expect(authorizePasskey(creds())).rejects.toBeInstanceOf(AccountLocked)
  })

  it("does not refuse a password-locked account — passkey does not use the password", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ lockedUntil: new Date(Date.now() + 60_000) }))
    await expect(authorizePasskey(creds())).resolves.not.toBeNull()
  })

  it("does not reveal a lock to an assertion that fails verification", async () => {
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ lockedUntil: new Date(Date.now() + 60_000) }))
    ;(verifyAuthenticationResponse as jest.Mock).mockResolvedValue({ verified: false })
    expect(await authorizePasskey(creds())).toBeNull()
  })

  it.each([
    ["unverified", () => (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({ verified: false })],
    ["throwing", () => (verifyAuthenticationResponse as jest.Mock).mockRejectedValue(new Error("bad sig"))],
  ])("rejects an %s assertion and audits it", async (_n, arrange) => {
    arrange()
    expect(await authorizePasskey(creds())).toBeNull()
    expect(logAudit).toHaveBeenCalledWith(7, "USER_LOGIN_FAILED", "User", 7, { reason: "passkey_invalid" }, undefined)
    expect(prisma.passkey.updateMany).not.toHaveBeenCalled()
  })

  it("rejects when the counter compare-and-swap loses", async () => {
    ;(prisma.passkey.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
    expect(await authorizePasskey(creds())).toBeNull()
    expect(logAudit).not.toHaveBeenCalledWith(7, "USER_LOGIN", "User", 7, expect.anything(), undefined)
  })

  it("shares the per-IP login throttle", async () => {
    ;(dbRateLimit as jest.Mock).mockResolvedValueOnce(false)
    expect(await authorizePasskey(creds(), reqWithIp("203.0.113.9"))).toBeNull()
    expect(dbRateLimit).toHaveBeenCalledWith("login:ip:203.0.113.9", 10, 60_000)
    expect(consumeChallenge).not.toHaveBeenCalled()
  })

  it("registers as its own credentials provider", () => {
    expect(nextAuthOptions.providers).toContainEqual(expect.objectContaining({ id: "passkey", authorize: authorizePasskey }))
  })

  it("is disabled without a relying party", async () => {
    ;(getRelyingParty as jest.Mock).mockReturnValue(null)
    expect(await authorizePasskey(creds())).toBeNull()
    expect(consumeChallenge).not.toHaveBeenCalled()
  })

  it("rejects a demo user's passkey in demo mode", async () => {
    process.env.DEMO_MODE = "true"
    ;(prisma.passkey.findUnique as jest.Mock).mockResolvedValue(passkeyRow({ email: "admin@demo.invalid" }))
    expect(await authorizePasskey(creds())).toBeNull()
  })
})
