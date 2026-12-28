/** @jest-environment node */

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([]),
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    trustedDevice: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    backupCode: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    passkey: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    eventManager: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    groupLeaderAccess: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    sundaySchoolRollMarker: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
  },
  // user.ts now re-imports `Prisma` from this module instead of the generated
  // client directly — the isolation-level enum value must still resolve.
  Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } },
}))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({ redirect: jest.fn() }))
jest.mock("bcryptjs", () => ({ hash: jest.fn().mockResolvedValue("hashed-pw") }))
jest.mock("@/lib/audit", () => ({
  logAudit: jest.fn().mockResolvedValue(undefined),
  logAuditTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("@/lib/email", () => ({ sendWelcomeEmail: jest.fn() }))
jest.mock("next/headers", () => ({ headers: jest.fn().mockResolvedValue(new Headers({ "x-forwarded-for": "203.0.113.7" })) }))

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { hash } from "bcryptjs"
import { logAudit, logAuditTx } from "@/lib/audit"
import { sendWelcomeEmail } from "@/lib/email"
import { TOTP_CLEARED } from "@/lib/totp"
import { createUser, updateUser, deleteUser, unlockUser, resendWelcome, resetUserTotp, revokeUserPasskeys } from "@/lib/actions/user"

const mockSession = auth as jest.Mock
const mockFindUnique = prisma.user.findUnique as jest.Mock
const mockQueryRaw = prisma.$queryRaw as jest.Mock
const mockCreate = prisma.user.create as jest.Mock
const mockUpdate = prisma.user.update as jest.Mock
const mockDelete = prisma.user.delete as jest.Mock
const mockCount = prisma.user.count as jest.Mock
const mockTransaction = prisma.$transaction as jest.Mock
const mockRevalidate = revalidatePath as jest.Mock
const mockRedirect = redirect as unknown as jest.Mock
const mockHash = hash as jest.Mock
const mockLogAudit = logAudit as jest.Mock
const mockLogAuditTx = logAuditTx as jest.Mock
// Audit rows carry the request IP resolved from the mocked next/headers.
const IP = "203.0.113.7"

function fd(fields: Record<string, string>) {
  const f = new FormData()
  Object.entries(fields).forEach(([k, v]) => f.set(k, v))
  return f
}

const validNewUser = { name: "Jane Smith", email: "jane@example.com", password: "Secret1!", role: "VIEWER" }

// updateUser/deleteUser run the last-admin recount + write inside a single
// prisma.$transaction — the default mock runs the callback against
// the same mocked `prisma` object, so tx.user.count/update/delete resolve to
// the same jest.fn()s as before and existing assertions keep working.
function resetMocks() {
  jest.clearAllMocks()
  mockTransaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma))
}

beforeEach(() => resetMocks())

// --- createUser ---
describe("createUser", () => {
  it("rejects the reserved live-demo email domain", async () => {
    mockSession.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
    const result = await createUser(undefined, fd({ ...validNewUser, email: "admin@demo.invalid" }))
    expect(result).toEqual({ error: "This email domain is reserved for the live demo" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await createUser(undefined, fd(validNewUser))
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("blocks PASTOR", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    const result = await createUser(undefined, fd(validNewUser))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks VIEWER", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await createUser(undefined, fd(validNewUser))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("returns error for invalid role (invite flow — validates schema)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await createUser(undefined, fd({ name: "X", email: "jane@example.com", role: "UNKNOWN" }))
    expect(result?.error).toBeDefined()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("returns error for duplicate email", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValueOnce([{ id: 10, email: "jane@example.com" }])
    const result = await createUser(undefined, fd(validNewUser))
    expect(result).toEqual({ error: "Email already in use" })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects admin@example.com when a legacy Admin@Example.com row exists (case-insensitive check)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValueOnce([{ id: 10, email: "Admin@Example.com" }])
    const result = await createUser(undefined, fd({ ...validNewUser, email: " admin@example.com " }))
    expect(result).toEqual({ error: "Email already in use" })
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  // --- P2002 unique-email race backstop: the pre-check findFirst
  // above is check-then-act too — a concurrent create can slip in between the
  // check and this create() call, so the create itself must also catch the
  // unique-constraint violation instead of throwing an unhandled 500.
  it("returns a clean error when create() hits a concurrent email P2002", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([]) // pre-check saw the email as free
    mockCreate.mockRejectedValue({ code: "P2002" }) // but a concurrent create beat this one
    const result = await createUser(undefined, fd(validNewUser))
    expect(result).toEqual({ error: "Email already in use" })
  })

  it("does not report a P2002 from the audit write as a duplicate email", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    mockCreate.mockResolvedValue({ id: 5, name: "Jane", email: "jane@example.com", role: "VIEWER" })
    mockLogAuditTx.mockRejectedValueOnce({ code: "P2002" })
    await expect(createUser(undefined, fd(validNewUser))).rejects.toMatchObject({ code: "P2002" })
  })

  it("maps a P2034 from create to a retry prompt", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    mockCreate.mockRejectedValue({ code: "P2034" })
    const result = await createUser(undefined, fd(validNewUser))
    expect(result?.error).toMatch(/try again/i)
  })

  it("stores an unusable random passwordHash (invite flow)", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ id: 99, email: "jane@example.com", name: "Jane Smith", role: "VIEWER" })
    mockUpdate.mockResolvedValue({ id: 99 })
    await createUser(undefined, fd(validNewUser))
    // hash() must be called with a random hex string (not the user's chosen password)
    const hashCall = mockHash.mock.calls[0]
    expect(hashCall[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(hashCall[1]).toBe(12)
    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ passwordHash: "hashed-pw", email: "jane@example.com" }),
    })
  })

  it("redirects to /users on success", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ id: 99 })
    await createUser(undefined, fd(validNewUser))
    expect(mockRevalidate).toHaveBeenCalledWith("/users")
    expect(mockRedirect).toHaveBeenCalledWith("/users")
  })

  it("audit-logs USER_CREATED with targetUserId, not the email", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ id: 99 })
    await createUser(undefined, fd(validNewUser))
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 1, "USER_CREATED", "User", 99, { targetUserId: 99, toRole: "VIEWER" }, IP)
  })
})

// --- updateUser ---
describe("updateUser", () => {
  // Target exists by default; the not-found test overrides this. updateUser
  // looks the target up by id (existence) before the email-collision findFirst.
  beforeEach(() => mockFindUnique.mockResolvedValue({ id: 1, role: "VIEWER", email: "old@x.com", archivedAt: null }))

  it("returns error when target user not found", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue(null)
    const result = await updateUser(999, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "User not found" })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks PASTOR", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    const result = await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks VIEWER", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("returns error for email collision", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([{ id: 99 }])
    const result = await updateUser(1, undefined, fd({ name: "X", email: "taken@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Email already in use" })
  })

  it("rejects updating to a case variant of another user's email (case-insensitive, excludes self)", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([{ id: 99, email: "Taken@X.com" }])
    const result = await updateUser(1, undefined, fd({ name: "X", email: "taken@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Email already in use" })
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
  })

  it("saving a legacy mixed-case row normalises its email and skips the duplicate check", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, email: "Legacy@X.com" })
    mockQueryRaw.mockResolvedValue([{ id: 2 }]) // a hit here would mean "taken", so the check must not run
    await updateUser(1, undefined, fd({ name: "New name", email: "Legacy@X.com", role: "VIEWER" }))
    expect(mockQueryRaw).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ name: "New name", email: "legacy@x.com" }),
    })
  })

  it("duplicate email entries: compares the LAST entry (the one the schema parsed), not the first", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, email: "Legacy@X.com" })
    mockQueryRaw.mockResolvedValue([{ id: 2 }])
    const f = fd({ name: "N", email: "Legacy@X.com", role: "VIEWER" })
    f.append("email", "other@x.com") // last wins in Object.fromEntries
    const result = await updateUser(1, undefined, f)
    expect(result).toEqual({ error: "Email already in use" }) // changed email => duplicate check ran
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("persists a case-only edit as the normalised value (#469), no duplicate check", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, email: "Bob@Example.com" })
    mockQueryRaw.mockResolvedValue([{ id: 2 }])
    const result = await updateUser(1, undefined, fd({ name: "N", email: "  bob@example.com ", role: "VIEWER" }))
    expect(result).toBeUndefined() // success path redirects (mocked)
    expect(mockQueryRaw).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ email: "bob@example.com" }),
    })
  })

  it("runs the duplicate check when the email really changes", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 1, email: "Legacy@X.com" })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "N", email: " Fresh@X.com ", role: "VIEWER" }))
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ email: "fresh@x.com" }),
    })
  })

  it("does not rehash when no new password", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(mockHash).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.not.objectContaining({ passwordHash: expect.anything() }),
    })
    expect(mockRedirect).toHaveBeenCalledWith("/users")
  })

  it.each([
    ["shorter than 10 characters", "Newpass9!", "Password must be"],
    ["a common password", "Welcome2026!", "too common"],
    ["longer than 128 characters", `Aa1!${"x".repeat(125)}`, "too long"],
  ])("rejects an admin-set password that is %s (AUD-1-10)", async (_label, password, msg) => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    const res = await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER", password }))
    expect(res?.error).toContain(msg)
    expect(mockHash).not.toHaveBeenCalled()
  })

  it("rehashes when new password provided", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER", password: "Newpass9!xy" }))
    expect(mockHash).toHaveBeenCalledWith("Newpass9!xy", 12)
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ passwordHash: "hashed-pw" }),
    })
    expect(mockRedirect).toHaveBeenCalledWith("/users")
  })

  it("invalidates target user's sessions when password changes", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER", password: "Newpass9!xy" }))
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ sessionsValidFrom: expect.any(Date) }),
    })
  })

  it("removes the target's passkeys when an admin changes their password", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER", password: "Newpass9!xy" }))
    expect(prisma.passkey.deleteMany).toHaveBeenCalledWith({ where: { userId: 1 } })
  })

  it("drops credentials inside the password-update transaction", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    const order: string[] = []
    mockTransaction.mockImplementationOnce(async (fn: (tx: typeof prisma) => Promise<unknown>) => {
      order.push("tx:start")
      const r = await fn(prisma)
      order.push("tx:end")
      return r
    })
    ;(prisma.passkey.deleteMany as jest.Mock).mockImplementationOnce(() => { order.push("passkeys"); return Promise.resolve({ count: 0 }) })
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER", password: "Newpass9!xy" }))
    expect(order).toEqual(["tx:start", "passkeys", "tx:end"])
  })

  it("keeps passkeys when the admin edit has no new password and no email change", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "old@x.com", role: "VIEWER" }))
    expect(prisma.passkey.deleteMany).not.toHaveBeenCalled()
    expect(prisma.trustedDevice.deleteMany).not.toHaveBeenCalled()
  })

  it("drops trusted devices and passkeys when the email changes", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(prisma.trustedDevice.deleteMany).toHaveBeenCalledWith({ where: { userId: 1 } })
    expect(prisma.passkey.deleteMany).toHaveBeenCalledWith({ where: { userId: 1 } })
  })

  it("clears all four lockout fields on admin-forced password change", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER", password: "Newpass9!xy" }))
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({
        failedLoginAttempts: 0,
        lockedUntil: null,
        failedOtpAttempts: 0,
        otpLockedUntil: null,
      }),
    })
  })

  it("does not touch lockout fields when no password change", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.not.objectContaining({ lockedUntil: expect.anything() }),
    })
  })

  it("does not touch sessionsValidFrom when no password, email or role change", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "old@x.com", role: "VIEWER" }))
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.not.objectContaining({ sessionsValidFrom: expect.anything() }),
    })
  })

  it("audit-logs USER_UPDATED in the transaction with old and new role and passwordChanged", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(5, undefined, fd({ name: "X", email: "x@x.com", role: "ADMIN", password: "Newpass9!xy" }))
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 42, "USER_UPDATED", "User", 5, {
      targetUserId: 5,
      fromRole: "VIEWER",
      toRole: "ADMIN",
      emailChanged: true,
      passwordChanged: true,
    }, IP)
    expect(mockLogAudit).not.toHaveBeenCalled()
  })

  it("audit-logs USER_UPDATED with passwordChanged=false when no password", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(5, undefined, fd({ name: "X", email: "old@x.com", role: "VIEWER" }))
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 42, "USER_UPDATED", "User", 5, {
      targetUserId: 5,
      fromRole: "VIEWER",
      toRole: "VIEWER",
      emailChanged: false,
      passwordChanged: false,
    }, IP)
  })

  // --- last-admin demotion guard ---
  it("blocks demoting the last remaining ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "9" } })
    mockFindUnique.mockResolvedValue({ id: 1, role: "ADMIN", email: "old@x.com" })
    mockCount.mockResolvedValue(0) // no other admins
    const result = await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Cannot remove the last administrator" })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("allows demoting an ADMIN when another ADMIN remains", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 2, role: "ADMIN", email: "old@x.com" })
    mockCount.mockResolvedValue(1) // one other admin survives
    mockQueryRaw.mockResolvedValue([])
    await updateUser(2, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(mockUpdate).toHaveBeenCalled()
    expect(mockRedirect).toHaveBeenCalledWith("/users")
  })

  it("does not count admins when role stays ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "9" } })
    mockFindUnique.mockResolvedValue({ id: 1, role: "ADMIN", email: "old@x.com" })
    mockQueryRaw.mockResolvedValue([])
    await updateUser(1, undefined, fd({ name: "X", email: "x@x.com", role: "ADMIN" }))
    expect(mockCount).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalled()
  })

  // --- atomic last-admin guard: the recount + demote write must run
  // inside one Serializable transaction, not as two separate round trips, or
  // two concurrent demotes of different admins can both pass the "count > 1"
  // check before either write commits, leaving zero ADMINs.
  it("runs the recount and the demote write inside one Serializable transaction", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 2, role: "ADMIN", email: "old@x.com" })
    mockCount.mockResolvedValue(1)
    mockQueryRaw.mockResolvedValue([])
    await updateUser(2, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(mockTransaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
    // the recount must happen after $transaction is invoked (i.e. inside it),
    // not before — otherwise it's the same check-then-act race being fixed.
    const countOrder = mockCount.mock.invocationCallOrder[0]
    const txOrder = mockTransaction.mock.invocationCallOrder[0]
    expect(countOrder).toBeGreaterThan(txOrder)
  })

  it("surfaces a clean retry error when a concurrent demote wins the Serializable race", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockFindUnique.mockResolvedValue({ id: 2, role: "ADMIN", email: "old@x.com" })
    // Both concurrent transactions' pre-write counts looked safe; Postgres
    // aborts the loser with a Serializable write-conflict (P2034) instead of
    // letting both writes land and drop the ADMIN count to zero.
    mockTransaction.mockRejectedValue({ code: "P2034" })
    const result = await updateUser(2, undefined, fd({ name: "X", email: "x@x.com", role: "VIEWER" }))
    expect(result?.error).toMatch(/try again/i)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // --- P2002 unique-email race backstop ---
  it("returns a clean error when the write hits a concurrent email P2002", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "9" } })
    mockFindUnique.mockResolvedValue({ id: 1, role: "VIEWER", email: "old@x.com" })
    mockQueryRaw.mockResolvedValue([]) // pre-check saw the email as free
    mockTransaction.mockRejectedValue({ code: "P2002" }) // but a concurrent write beat this one
    const result = await updateUser(1, undefined, fd({ name: "X", email: "taken@x.com", role: "VIEWER" }))
    expect(result).toEqual({ error: "Email already in use" })
  })
})

// --- deleteUser ---
describe("deleteUser", () => {
  beforeEach(() => mockFindUnique.mockResolvedValue({ id: 5 }))

  it("returns error when target user not found", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockFindUnique.mockResolvedValue(null)
    const result = await deleteUser(999)
    expect(result).toEqual({ error: "User not found" })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await deleteUser(1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks PASTOR", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    const result = await deleteUser(1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks VIEWER", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await deleteUser(1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("prevents self-deletion", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await deleteUser(1)
    expect(result).toEqual({ error: "Cannot delete your own account" })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("soft-deletes (archives) another user for ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    await deleteUser(5)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 5 },
        data: expect.objectContaining({ archivedAt: expect.any(Date), sessionsValidFrom: expect.any(Date) }),
      })
    )
    expect(mockRevalidate).toHaveBeenCalledWith("/users")
  })

  it("blocks deleting the last remaining ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockFindUnique.mockResolvedValue({ id: 5, role: "ADMIN" })
    mockCount.mockResolvedValue(0)
    const result = await deleteUser(5)
    expect(result).toEqual({ error: "Cannot delete the last administrator" })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("allows deleting an ADMIN when another ADMIN remains", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockFindUnique.mockResolvedValue({ id: 5, role: "ADMIN" })
    mockCount.mockResolvedValue(2)
    await deleteUser(5)
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5 }, data: expect.objectContaining({ archivedAt: expect.any(Date) }) })
    )
  })

  // --- atomic last-admin guard, same fix as updateUser above ---
  it("runs the recount and the delete inside one Serializable transaction", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockFindUnique.mockResolvedValue({ id: 5, role: "ADMIN" })
    mockCount.mockResolvedValue(2)
    await deleteUser(5)
    expect(mockTransaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable" })
    const countOrder = mockCount.mock.invocationCallOrder[0]
    const txOrder = mockTransaction.mock.invocationCallOrder[0]
    expect(countOrder).toBeGreaterThan(txOrder)
  })

  it("surfaces a clean retry error when a concurrent delete wins the Serializable race", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockFindUnique.mockResolvedValue({ id: 5, role: "ADMIN" })
    mockTransaction.mockRejectedValue({ code: "P2034" })
    const result = await deleteUser(5)
    expect(result?.error).toMatch(/try again/i)
    expect(mockDelete).not.toHaveBeenCalled()
  })
})

// --- unlockUser ---
describe("unlockUser", () => {
  beforeEach(() => mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: null }))

  it("returns error when target user not found", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockFindUnique.mockResolvedValue(null)
    const result = await unlockUser(999)
    expect(result).toEqual({ error: "User not found" })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("blocks unauthenticated", async () => {
    mockSession.mockResolvedValue(null)
    const result = await unlockUser(1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks PASTOR", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    const result = await unlockUser(1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("blocks VIEWER", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "VIEWER" } })
    const result = await unlockUser(1)
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("resets password and OTP lockout state for ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    await unlockUser(3)
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { failedLoginAttempts: 0, lockedUntil: null, failedOtpAttempts: 0, otpLockedUntil: null },
      select: { role: true },
    })
    expect(mockRevalidate).toHaveBeenCalledWith("/users")
  })

  it("audit-logs USER_UNLOCKED", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    await unlockUser(3)
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 42, "USER_UNLOCKED", "User", 3, { targetUserId: 3, targetRole: "VIEWER" }, IP)
  })

  it("audits the role of the updated row when it changed after the pre-read", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockUpdate.mockResolvedValueOnce({ role: "AUDITOR" })
    await unlockUser(3)
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 42, "USER_UNLOCKED", "User", 3, { targetUserId: 3, targetRole: "AUDITOR" }, IP)
  })

  it("maps a serialization conflict to the retry prompt", async () => {
    mockSession.mockResolvedValue({ user: { role: "ADMIN", id: "42" } })
    mockTransaction.mockRejectedValueOnce({ code: "P2034" })
    await expect(unlockUser(3)).resolves.toEqual({ error: expect.stringContaining("try again") })
  })
})

// --- OFFICE_ADMIN escalation guards ---
describe("user actions — OFFICE_ADMIN escalation guards", () => {
  const prismaMock = prisma.user as jest.Mocked<typeof prisma.user>

  beforeEach(() => resetMocks())

  function mockAuth(session: { user: { id: string; role: string } }) {
    mockSession.mockResolvedValue(session)
  }

  it.each([
    ["OFFICE_ADMIN cannot create an ADMIN", "OFFICE_ADMIN", "ADMIN"],
    ["PASTOR still fully unauthorized for user mgmt", "PASTOR", "VIEWER"],
    ["OFFICE_ADMIN cannot create a PASTOR", "OFFICE_ADMIN", "PASTOR"],
  ])("%s", async (_name, sessionRole, targetRole) => {
    mockAuth({ user: { id: "1", role: sessionRole } })
    const r = await createUser(undefined, fd({ name: "X", email: "x@y.com", password: "Abcdef1!", role: targetRole }))
    expect(r).toEqual({ error: "Unauthorized" })
  })
  it("OFFICE_ADMIN can create a VIEWER", async () => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    mockQueryRaw.mockResolvedValue([])        // email free
    prismaMock.create.mockResolvedValue({ id: 9 } as never)
    mockRedirect.mockImplementationOnce(() => { throw new Error("REDIRECT") })
    await expect(createUser(undefined, fd({ name: "X", email: "x@y.com", password: "Abcdef1!", role: "VIEWER" })))
      .rejects.toThrow("REDIRECT")                      // redirect() throws on success
  })
  it.each(["HEADMASTER", "TEACHER"])("OFFICE_ADMIN can create a %s", async (role) => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    prismaMock.create.mockResolvedValue({ id: 9 } as never)
    mockRedirect.mockImplementationOnce(() => { throw new Error("REDIRECT") })
    await expect(createUser(undefined, fd({ name: "X", email: "x@example.com", password: "Abcdef1!", role })))
      .rejects.toThrow("REDIRECT")
    expect(prismaMock.create).toHaveBeenCalled()
  })
  // PASTOR is elevated (canAccessAccounting + canSeePastoralNotes, both denied
  // to OFFICE_ADMIN). Granting/editing it must be ADMIN-only too, not just ADMIN
  // — else an OFFICE_ADMIN self-grants PASTOR or takes over a
  // PASTOR account by resetting its password.
  it.each([
    ["OFFICE_ADMIN cannot edit an ADMIN target", { id: 2, role: "ADMIN" }, () => updateUser(2, undefined, fd({ name: "X", email: "x@y.com", role: "VIEWER" }))],
    ["OFFICE_ADMIN cannot promote a VIEWER to ADMIN", { id: 2, role: "VIEWER" }, () => updateUser(2, undefined, fd({ name: "X", email: "x@y.com", role: "ADMIN" }))],
    ["OFFICE_ADMIN cannot delete an ADMIN", { id: 2, role: "ADMIN" }, () => deleteUser(2)],
    ["OFFICE_ADMIN cannot promote a VIEWER to PASTOR", { id: 2, role: "VIEWER" }, () => updateUser(2, undefined, fd({ name: "X", email: "x@y.com", role: "PASTOR" }))],
  ])("%s", async (_name, target, action) => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    prismaMock.findUnique.mockResolvedValue(target as never)
    const r = await action()
    expect(r).toEqual({ error: "Unauthorized" })
  })
  it("OFFICE_ADMIN cannot edit an existing PASTOR target", async () => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    prismaMock.findUnique.mockResolvedValue({ id: 2, role: "PASTOR" } as never)
    const r = await updateUser(2, undefined, fd({ name: "X", email: "x@y.com", role: "PASTOR" }))
    expect(r).toEqual({ error: "Unauthorized" })
  })

  // deleteUser previously only guarded ADMIN targets, not PASTOR — an
  // OFFICE_ADMIN could archive a pastor's account, tombstone its email, and
  // kill its sessions. Must match updateUser's canAssignRole target gate above.
  it("OFFICE_ADMIN cannot delete a PASTOR", async () => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    prismaMock.findUnique.mockResolvedValue({ id: 2, role: "PASTOR" } as never)
    const r = await deleteUser(2)
    expect(r).toEqual({ error: "Unauthorized" })
    expect(mockTransaction).not.toHaveBeenCalled()
  })
})

// --- input bounds ---
describe("createUser input bounds", () => {
  beforeEach(() => mockSession.mockResolvedValue({ user: { id: "999", role: "ADMIN" } }))

  it("rejects an over-long name before any DB call (DoS guard)", async () => {
    const result = await createUser(undefined, fd({ ...validNewUser, name: "x".repeat(201) }))
    expect(result?.error).toMatch(/too long/i)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("rejects an over-long email", async () => {
    const result = await createUser(undefined, fd({ ...validNewUser, email: "a".repeat(250) + "@example.com" }))
    expect(result?.error).toMatch(/too long/i)
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

// helpers reused by the invite-flow suites below
function mockAuth(session: { user: { id: string; role: string } }) {
  mockSession.mockResolvedValue(session)
}
const prismaMock = prisma.user as jest.Mocked<typeof prisma.user>

describe("createUser — invite flow", () => {
  beforeEach(() => {
    resetMocks()
    ;(sendWelcomeEmail as jest.Mock).mockResolvedValue(undefined)
  })

  it("creates a user without a password input and issues an invite", async () => {
    mockAuth({ user: { id: "1", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])          // email free
    prismaMock.create.mockResolvedValue({ id: 9, email: "x@y.com", name: "X", role: "VIEWER" } as never)
    prismaMock.update.mockResolvedValue({ id: 9 } as never)
    await createUser(undefined, fd({ name: "X", email: "x@y.com", role: "VIEWER" }))
    // token written with a future expiry
    const upd = prismaMock.update.mock.calls[0][0]
    expect(upd.data.passwordResetToken).toMatch(/^[0-9a-f]{64}$/)
    expect((upd.data.passwordResetExpires as Date).getTime()).toBeGreaterThan(Date.now())
    expect(sendWelcomeEmail).toHaveBeenCalledTimes(1)
  })

  it("still blocks OFFICE_ADMIN from creating an ADMIN", async () => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    const r = await createUser(undefined, fd({ name: "X", email: "x@y.com", role: "ADMIN" }))
    expect(r).toEqual({ error: "Unauthorized" })
  })

  it("creates the user even if the email send throws", async () => {
    mockAuth({ user: { id: "1", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    prismaMock.create.mockResolvedValue({ id: 9, email: "x@y.com", name: "X", role: "VIEWER" } as never)
    prismaMock.update.mockResolvedValue({ id: 9 } as never)
    ;(sendWelcomeEmail as jest.Mock).mockRejectedValue(new Error("smtp down"))
    // createUser completes (redirects) even if email throws — failure is swallowed
    await createUser(undefined, fd({ name: "X", email: "x@y.com", role: "VIEWER" }))
    expect(prismaMock.create).toHaveBeenCalled()
  })

  it("still creates the user when storing the invite token fails", async () => {
    mockAuth({ user: { id: "1", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    prismaMock.create.mockResolvedValue({ id: 9, email: "x@y.com", name: "X", role: "VIEWER" } as never)
    prismaMock.update.mockRejectedValue(new Error("pg down"))
    mockRedirect.mockImplementationOnce(() => { throw new Error("REDIRECT") })
    // createUser completes (redirects) even if token store throws — failure is swallowed
    await expect(createUser(undefined, fd({ name: "X", email: "x@y.com", role: "VIEWER" })))
      .rejects.toThrow("REDIRECT")
    expect(prismaMock.create).toHaveBeenCalled()
  })

  // the failure-cleanup update must be scoped to the hash THIS call
  // wrote, not an unconditional clear on `id` alone — otherwise this call's
  // failure handler could erase a newer token written by an overlapping
  // create/resend for the same user.
  it("scopes the failure-cleanup clear to the token hash this invocation wrote", async () => {
    mockAuth({ user: { id: "1", role: "ADMIN" } })
    mockQueryRaw.mockResolvedValue([])
    prismaMock.create.mockResolvedValue({ id: 9, email: "x@y.com", name: "X", role: "VIEWER" } as never)
    prismaMock.update.mockResolvedValue({ id: 9 } as never)
    ;(sendWelcomeEmail as jest.Mock).mockRejectedValue(new Error("smtp down"))
    await createUser(undefined, fd({ name: "X", email: "x@y.com", role: "VIEWER" }))
    const storeCall = prismaMock.update.mock.calls[0][0]
    const cleanupCall = prismaMock.update.mock.calls[1][0]
    const writtenHash = storeCall.data.passwordResetToken
    expect(cleanupCall.where).toEqual({ id: 9, passwordResetToken: writtenHash })
    expect(cleanupCall.data).toEqual({ passwordResetToken: null, passwordResetExpires: null })
  })
})

describe("resendWelcome", () => {
  beforeEach(() => {
    resetMocks()
    ;(sendWelcomeEmail as jest.Mock).mockResolvedValue(undefined)
  })

  it("re-issues a token and re-sends for a non-ADMIN target", async () => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    prismaMock.findUnique.mockResolvedValue({ id: 2, email: "v@y.com", name: "V", role: "VIEWER" } as never)
    prismaMock.update.mockResolvedValue({ id: 2 } as never)
    const r = await resendWelcome(2)
    expect(r).toEqual({ success: true })
    expect(sendWelcomeEmail).toHaveBeenCalledTimes(1)
  })

  it("blocks a non-ADMIN actor from resending to an ADMIN", async () => {
    mockAuth({ user: { id: "1", role: "OFFICE_ADMIN" } })
    prismaMock.findUnique.mockResolvedValue({ id: 2, email: "a@y.com", name: "A", role: "ADMIN" } as never)
    const r = await resendWelcome(2)
    expect(r).toEqual({ error: "Unauthorized" })
    expect(sendWelcomeEmail).not.toHaveBeenCalled()
  })

  it("returns User not found for a missing id", async () => {
    mockAuth({ user: { id: "1", role: "ADMIN" } })
    prismaMock.findUnique.mockResolvedValue(null)
    expect(await resendWelcome(999)).toEqual({ error: "User not found" })
  })

  it("returns an error (not success) when the email send fails", async () => {
    mockAuth({ user: { id: "1", role: "ADMIN" } })
    prismaMock.findUnique.mockResolvedValue({ id: 2, email: "v@y.com", name: "V", role: "VIEWER" } as never)
    prismaMock.update.mockResolvedValue({ id: 2 } as never)
    ;(sendWelcomeEmail as jest.Mock).mockRejectedValue(new Error("smtp down"))
    const r = await resendWelcome(2)
    expect("error" in r!).toBe(true)
  })

  // outside development a missing AUTH_URL must fail the invite, not
  // silently mail a link that resolves to the recipient's own machine.
  it("fails safely instead of emailing a localhost link when AUTH_URL is unset in production", async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevAuthUrl = process.env.AUTH_URL
    ;(process.env as { NODE_ENV: string }).NODE_ENV = "production"
    delete process.env.AUTH_URL
    try {
      mockAuth({ user: { id: "1", role: "ADMIN" } })
      prismaMock.findUnique.mockResolvedValue({ id: 2, email: "v@y.com", name: "V", role: "VIEWER" } as never)
      const r = await resendWelcome(2)
      expect(r).toEqual({ error: "Could not send the welcome email. Check email configuration." })
      expect(sendWelcomeEmail).not.toHaveBeenCalled()
      expect(prismaMock.update).not.toHaveBeenCalled()
    } finally {
      ;(process.env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv as string
      if (prevAuthUrl !== undefined) process.env.AUTH_URL = prevAuthUrl
    }
  })

  it("still builds a localhost link in development when AUTH_URL is unset", async () => {
    const prevAuthUrl = process.env.AUTH_URL
    delete process.env.AUTH_URL
    try {
      mockAuth({ user: { id: "1", role: "ADMIN" } })
      prismaMock.findUnique.mockResolvedValue({ id: 2, email: "v@y.com", name: "V", role: "VIEWER" } as never)
      prismaMock.update.mockResolvedValue({ id: 2 } as never)
      const r = await resendWelcome(2)
      expect(r).toEqual({ success: true })
      const call = (sendWelcomeEmail as jest.Mock).mock.calls[0]
      expect(call[1].setPasswordUrl).toContain("http://localhost:3000")
    } finally {
      if (prevAuthUrl !== undefined) process.env.AUTH_URL = prevAuthUrl
    }
  })
})

// the target-role check and the write must be atomic — a concurrent
// promotion to ADMIN/PASTOR between the pre-read and the write must not let a
// non-ADMIN actor's in-flight request act on the now-elevated account.
describe("unlock / resend target-role check is atomic with the write", () => {
  const p2025 = Object.assign(new Error("Record not found"), { code: "P2025" })

  it("unlockUser by OFFICE_ADMIN conditions the write on a non-elevated role", async () => {
    mockSession.mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: null })
    mockUpdate.mockResolvedValue({})
    await unlockUser(3)
    expect(mockUpdate.mock.calls[0][0].where).toEqual({ id: 3, role: { notIn: ["ADMIN", "PASTOR", "OFFICE_ADMIN"] } })
  })

  it("unlockUser returns Unauthorized when the target was promoted mid-flight", async () => {
    mockSession.mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: null })
    mockUpdate.mockRejectedValue(p2025)
    expect(await unlockUser(3)).toEqual({ error: "Unauthorized" })
    expect(mockLogAudit).not.toHaveBeenCalled()
  })

  it("resendWelcome by OFFICE_ADMIN conditions the token write on a non-elevated role and sends nothing if promoted", async () => {
    mockSession.mockResolvedValue({ user: { id: "1", role: "OFFICE_ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 2, email: "v@y.com", name: "V", role: "VIEWER", archivedAt: null })
    mockUpdate.mockRejectedValue(p2025)
    const r = await resendWelcome(2)
    expect(mockUpdate.mock.calls[0][0].where).toEqual({ id: 2, role: { notIn: ["ADMIN", "PASTOR", "OFFICE_ADMIN"] } })
    expect(sendWelcomeEmail).not.toHaveBeenCalled()
    expect("error" in r).toBe(true)
  })
})

// --- resetUserTotp ---
describe("resetUserTotp", () => {
  beforeEach(() => {
    // clearAllMocks keeps implementations; an earlier suite leaves update rejecting P2025
    mockUpdate.mockResolvedValue({})
    mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: null })
    mockTransaction.mockImplementation(async (ops: unknown) => (Array.isArray(ops) ? Promise.all(ops) : (ops as (tx: typeof prisma) => unknown)(prisma)))
  })

  it("blocks non-managers", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    await expect(resetUserTotp(3)).resolves.toEqual({ error: "Unauthorized" })
  })

  it("blocks self-reset", async () => {
    mockSession.mockResolvedValue({ user: { id: "3", role: "ADMIN" } })
    await expect(resetUserTotp(3)).resolves.toEqual({ error: "Use My Account to manage your own authenticator" })
  })

  it("blocks OFFICE_ADMIN resetting an ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { id: "42", role: "OFFICE_ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 3, role: "ADMIN", archivedAt: null })
    await expect(resetUserTotp(3)).resolves.toEqual({ error: "Unauthorized" })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("returns not found for archived users", async () => {
    mockSession.mockResolvedValue({ user: { id: "42", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: new Date() })
    await expect(resetUserTotp(3)).resolves.toEqual({ error: "User not found" })
  })

  it("clears TOTP, backup codes and trusted devices, and audits", async () => {
    mockSession.mockResolvedValue({ user: { id: "42", role: "ADMIN" } })
    await expect(resetUserTotp(3)).resolves.toBeUndefined()
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { ...TOTP_CLEARED, sessionsValidFrom: expect.any(Date) },
      select: { role: true },
    })
    expect(prisma.backupCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 3 } })
    expect(prisma.trustedDevice.deleteMany).toHaveBeenCalledWith({ where: { userId: 3 } })
    expect(prisma.passkey.deleteMany).toHaveBeenCalledWith({ where: { userId: 3 } })
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 42, "TOTP_RESET", "User", 3, { targetUserId: 3, targetRole: "VIEWER" }, IP)
    expect(mockRevalidate).toHaveBeenCalledWith("/users")
  })
})

// --- revokeUserPasskeys ---
describe("revokeUserPasskeys", () => {
  beforeEach(() => {
    mockUpdate.mockResolvedValue({})
    mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: null })
    mockTransaction.mockImplementation(async (ops: unknown) => (Array.isArray(ops) ? Promise.all(ops) : (ops as (tx: typeof prisma) => unknown)(prisma)))
  })

  it("blocks non-managers", async () => {
    mockSession.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    await expect(revokeUserPasskeys(3)).resolves.toEqual({ error: "Unauthorized" })
    expect(prisma.passkey.deleteMany).not.toHaveBeenCalled()
  })

  it("blocks self-revoke", async () => {
    mockSession.mockResolvedValue({ user: { id: "3", role: "ADMIN" } })
    await expect(revokeUserPasskeys(3)).resolves.toEqual({ error: "Use My Account to manage your own passkeys" })
  })

  it("blocks OFFICE_ADMIN revoking an ADMIN", async () => {
    mockSession.mockResolvedValue({ user: { id: "42", role: "OFFICE_ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 3, role: "ADMIN", archivedAt: null })
    await expect(revokeUserPasskeys(3)).resolves.toEqual({ error: "Unauthorized" })
    expect(prisma.passkey.deleteMany).not.toHaveBeenCalled()
  })

  it("returns not found for archived users", async () => {
    mockSession.mockResolvedValue({ user: { id: "42", role: "ADMIN" } })
    mockFindUnique.mockResolvedValue({ id: 3, role: "VIEWER", archivedAt: new Date() })
    await expect(revokeUserPasskeys(3)).resolves.toEqual({ error: "User not found" })
  })

  it("deletes every passkey, kills live sessions, and audits", async () => {
    mockSession.mockResolvedValue({ user: { id: "42", role: "ADMIN" } })
    await expect(revokeUserPasskeys(3)).resolves.toBeUndefined()
    expect(mockUpdate).toHaveBeenCalledWith({ where: { id: 3 }, data: { sessionsValidFrom: expect.any(Date) }, select: { role: true } })
    expect(prisma.passkey.deleteMany).toHaveBeenCalledWith({ where: { userId: 3 } })
    // Trusted devices skip OTP after the password; a lost device must not keep that.
    expect(prisma.trustedDevice.deleteMany).toHaveBeenCalledWith({ where: { userId: 3 } })
    expect(mockLogAuditTx).toHaveBeenCalledWith(prisma, 42, "PASSKEYS_REVOKED", "User", 3, { targetUserId: 3, targetRole: "VIEWER" }, IP)
    expect(mockRevalidate).toHaveBeenCalledWith("/users")
  })
})
