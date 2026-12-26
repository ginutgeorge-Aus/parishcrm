/** @jest-environment node */

jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: {
      upsert: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    person: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
  },
}))
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
  updateTag: jest.fn(),
  unstable_cache: (fn: unknown) => fn,
}))
jest.mock("@/lib/audit", () => ({ logAudit: jest.fn().mockResolvedValue(undefined), logAuditTx: jest.fn(async () => {}) }))

import { upsertSetting, getIdleTimeoutMinutes, updateChurchInfo, updatePettyCashCustodian } from "@/lib/actions/settings"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { revalidatePath, revalidateTag, updateTag } from "next/cache"
import { logAuditTx } from "@/lib/audit"

const mockAuth = auth as jest.Mock
// The mutation and its audit row must go through the transaction client, not the root client.
const txUpsert = jest.fn().mockResolvedValue({})
const txClient = { appSetting: { upsert: txUpsert } }
const mockUpsert = txUpsert
const mockFindUnique = prisma.appSetting.findUnique as jest.Mock
const mockRevalidate = revalidatePath as jest.Mock
const mockRevalidateTag = revalidateTag as jest.Mock
const mockUpdateTag = updateTag as jest.Mock
const mockLogAudit = logAuditTx as jest.Mock

function makeFormData(key: string, value: string) {
  const fd = new FormData()
  fd.append("key", key)
  fd.append("value", value)
  return fd
}

// Actions write the mutation + audit row in one transaction, on a tx client distinct from the root client.
;(prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(txClient))

describe("upsertSetting", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ["returns error for unauthenticated", null],
    ["returns error for PASTOR", { user: { id: "999", role: "PASTOR" } }],
    ["returns error for VIEWER", { user: { id: "999", role: "VIEWER" } }],
  ])("%s", async (_name, session) => {
    mockAuth.mockResolvedValue(session)
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "a@b.com"))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it.each([
    ["returns error and does not upsert when key is not in allowlist", "injectedKey", "evil"],
    ["rejects SESSION_IDLE_TIMEOUT_MINUTES with invalid value", "SESSION_IDLE_TIMEOUT_MINUTES", "45"],
    ["rejects SESSION_IDLE_TIMEOUT_MINUTES with empty string", "SESSION_IDLE_TIMEOUT_MINUTES", ""],
  ])("%s", async (_name, key, value) => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await upsertSetting(undefined, makeFormData(key, value))
    expect(result).toEqual(expect.objectContaining({ error: expect.any(String) }))
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("calls prisma upsert with correct args for valid key", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "owner@church.com"))
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { key: "ownerNotificationEmail" },
      create: { key: "ownerNotificationEmail", value: "owner@church.com" },
      update: { value: "owner@church.com" },
    })
  })

  it("returns success for valid key", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "owner@church.com"))
    expect(result).toEqual(expect.objectContaining({ success: expect.any(String) }))
  })

  it("calls revalidatePath('/settings') on success", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "owner@church.com"))
    expect(mockRevalidate).toHaveBeenCalledWith("/settings")
  })

  it("accepts empty string value (clearing a setting)", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", ""))
    expect(result).toEqual(expect.objectContaining({ success: expect.any(String) }))
  })

  it("returns error for AUDITOR", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "AUDITOR" } })
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "a@b.com"))
    expect(result).toEqual({ error: "Unauthorized" })
  })

  it("accepts SESSION_IDLE_TIMEOUT_MINUTES with valid option", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await upsertSetting(undefined, makeFormData("SESSION_IDLE_TIMEOUT_MINUTES", "30"))
    expect(result).toEqual(expect.objectContaining({ success: expect.any(String) }))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "SESSION_IDLE_TIMEOUT_MINUTES" } }))
  })

  it("accepts SESSION_IDLE_TIMEOUT_MINUTES boundary values 15 and 120", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    for (const v of ["15", "120"]) {
      jest.clearAllMocks()
      const result = await upsertSetting(undefined, makeFormData("SESSION_IDLE_TIMEOUT_MINUTES", v))
      expect(result).toEqual(expect.objectContaining({ success: expect.any(String) }))
    }
  })

  it("rejects a non-email ownerNotificationEmail", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "not-an-email"))
    expect(result).toEqual({ error: "Invalid email address" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("accepts a blank ownerNotificationEmail (clears the setting)", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", ""))
    expect(result).toEqual({ success: "Settings saved" })
  })

  it("rejects churchEmail on the generic path (updateChurchInfo is its only writer)", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await upsertSetting(undefined, makeFormData("churchEmail", "a@b.com"))
    expect(result).toEqual({ error: "Invalid setting key" })
  })

  it("accepts a valid membershipSecretaryEmail", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await upsertSetting(undefined, makeFormData("membershipSecretaryEmail", "sec@church.com"))
    expect(result).toEqual({ success: "Settings saved" })
  })

  it("rejects a non-email membershipSecretaryEmail", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await upsertSetting(undefined, makeFormData("membershipSecretaryEmail", "nope"))
    expect(result).toEqual({ error: "Invalid email address" })
  })

  it("audits the key only — never the raw value", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "owner@example.com"))
    expect(mockLogAudit).toHaveBeenCalledWith(txClient, 1, "SETTING_UPDATED", "AppSetting", undefined, { key: "ownerNotificationEmail" })
  })

  it("writes through the transaction client, never the root client", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "owner@example.com"))
    expect(txUpsert).toHaveBeenCalledTimes(1)
    expect(prisma.appSetting.upsert).not.toHaveBeenCalled()
  })

  it("returns the audit-failed error (not a 500) when the in-transaction audit write fails", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockLogAudit.mockRejectedValueOnce(new Error("fk"))
    const result = await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "owner@example.com"))
    expect(result).toEqual({ error: expect.stringContaining("audit log") })
  })
})

function churchForm(fields: Record<string, string>) {
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.append(k, v)
  return fd
}

const upsertedKeys = () =>
  mockUpsert.mock.calls.map((c) => c[0].where.key as string)

describe("updateChurchInfo", () => {
  beforeEach(() => jest.clearAllMocks())

  it("rejects non-admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    const result = await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901" })
    )
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("writes only allowlisted church keys", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901" })
    )
    const allowed = new Set(["churchName", "churchAddress", "churchABN", "churchEmail"])
    expect(upsertedKeys().every((k) => allowed.has(k))).toBe(true)
  })

  it("upserts churchEmail when a valid email is provided", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901", churchEmail: "office@example.com" })
    )
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { key: "churchEmail" },
      create: { key: "churchEmail", value: "office@example.com" },
      update: { value: "office@example.com" },
    })
  })

  it("rejects an invalid churchEmail and writes nothing", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "ADMIN" } })
    const result = await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901", churchEmail: "not-an-email" })
    )
    expect(result).toEqual(expect.objectContaining({ error: expect.any(String) }))
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("audits the keys actually written, including churchEmail", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901", churchEmail: "office@example.com" })
    )
    expect(mockLogAudit).toHaveBeenCalledWith(
      txClient,
      1,
      "SETTING_UPDATED",
      "AppSetting",
      undefined,
      { keys: expect.arrayContaining(["churchName", "churchAddress", "churchABN", "churchEmail"]) }
    )
  })

  it("expires the church-settings cache tag on success (read-your-writes)", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901" })
    )
    expect(mockUpdateTag).toHaveBeenCalledWith("church-settings")
    expect(mockRevalidateTag).not.toHaveBeenCalled()
    expect(mockRevalidate).toHaveBeenCalledWith("/settings")
  })

  it("does not bust the cache when not admin", async () => {
    mockAuth.mockResolvedValue({ user: { id: "999", role: "PASTOR" } })
    await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901" })
    )
    expect(mockRevalidateTag).not.toHaveBeenCalled()
    expect(mockUpdateTag).not.toHaveBeenCalled()
  })
})

describe("upsertSetting card-fee cache", () => {
  beforeEach(() => jest.clearAllMocks())

  it("expires the card-fee tag immediately so the next checkout uses the new rate", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const result = await upsertSetting(undefined, makeFormData("cardFeePercent", "1.5"))
    expect(result).toEqual({ success: "Settings saved" })
    expect(mockUpdateTag).toHaveBeenCalledWith("card-fee")
    expect(mockRevalidateTag).not.toHaveBeenCalled()
  })

  it("does not touch the card-fee tag for unrelated keys", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    await upsertSetting(undefined, makeFormData("ownerNotificationEmail", "a@b.com"))
    expect(mockUpdateTag).not.toHaveBeenCalled()
  })
})

describe("getIdleTimeoutMinutes", () => {
  beforeEach(() => jest.clearAllMocks())

  it("returns the default and never reads the DB when unauthenticated", async () => {
    mockAuth.mockResolvedValueOnce(null)
    expect(await getIdleTimeoutMinutes()).toBe(60)
    expect(mockFindUnique).not.toHaveBeenCalled()
  })

  it("returns 60 when no setting exists", async () => {
    mockFindUnique.mockResolvedValue(null)
    expect(await getIdleTimeoutMinutes()).toBe(60)
  })

  it("returns parsed value when setting exists", async () => {
    mockFindUnique.mockResolvedValue({ key: "SESSION_IDLE_TIMEOUT_MINUTES", value: "30" })
    expect(await getIdleTimeoutMinutes()).toBe(30)
  })

  it("falls back to 60 for out-of-range value", async () => {
    mockFindUnique.mockResolvedValue({ key: "SESSION_IDLE_TIMEOUT_MINUTES", value: "999" })
    expect(await getIdleTimeoutMinutes()).toBe(60)
  })

  it("falls back to 60 for non-numeric value", async () => {
    mockFindUnique.mockResolvedValue({ key: "SESSION_IDLE_TIMEOUT_MINUTES", value: "bad" })
    expect(await getIdleTimeoutMinutes()).toBe(60)
  })

  it("falls back to 60 when DB throws", async () => {
    mockFindUnique.mockRejectedValue(new Error("db down"))
    expect(await getIdleTimeoutMinutes()).toBe(60)
  })

  it("returns correct value for boundary options 15 and 120", async () => {
    for (const [v, n] of [["15", 15], ["120", 120]] as [string, number][]) {
      mockFindUnique.mockResolvedValue({ key: "SESSION_IDLE_TIMEOUT_MINUTES", value: v })
      expect(await getIdleTimeoutMinutes()).toBe(n)
    }
  })
})

describe("updatePettyCashCustodian", () => {
  beforeEach(() => jest.clearAllMocks())

  function fd(custodianId: string) {
    const f = new FormData()
    f.set("custodianId", custodianId)
    return f
  }

  it("rejects non-admins", async () => {
    mockAuth.mockResolvedValue({ user: { role: "PASTOR", id: "1" } })
    const res = await updatePettyCashCustodian(undefined, fd("5"))
    expect(res).toEqual({ error: "Unauthorized" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("saves a valid existing person id", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: 5 })
    const res = await updatePettyCashCustodian(undefined, fd("5"))
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: "pettyCashDefaultCustodianId" } })
    )
    expect(res).toEqual({ success: expect.any(String) })
  })

  it("clears the setting when custodianId is blank", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const res = await updatePettyCashCustodian(undefined, fd(""))
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: "pettyCashDefaultCustodianId" }, create: { key: "pettyCashDefaultCustodianId", value: "" } })
    )
    expect(res).toEqual({ success: expect.any(String) })
  })

  it("rejects a person id that does not exist", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue(null)
    const res = await updatePettyCashCustodian(undefined, fd("999"))
    expect(res).toEqual({ error: "Selected person not found" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects an archived person id", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    // findFirst scoped to archivedAt: null — an archived person resolves to
    // null, same as a nonexistent one.
    ;(prisma.person.findFirst as jest.Mock).mockResolvedValue(null)
    const res = await updatePettyCashCustodian(undefined, fd("5"))
    expect(res).toEqual({ error: "Selected person not found" })
    expect(prisma.person.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5, archivedAt: null } })
    )
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects a non-numeric id", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    const res = await updatePettyCashCustodian(undefined, fd("abc"))
    expect(res).toEqual({ error: "Invalid custodian" })
  })
})

describe("upsertSetting emailFooter", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: "1", role: "ADMIN" } })
  })

  it("rejects non-admins", async () => {
    mockAuth.mockResolvedValue({ user: { id: "2", role: "PASTOR" } })
    const result = await upsertSetting(undefined, makeFormData("emailFooter", "hi"))
    expect(result).toEqual({ error: "Unauthorized" })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("rejects a footer over 500 characters", async () => {
    const result = await upsertSetting(undefined, makeFormData("emailFooter", "x".repeat(501)))
    expect(result).toEqual({ error: expect.stringContaining("500") })
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("normalises CRLF before the length check and before storing", async () => {
    const result = await upsertSetting(undefined, makeFormData("emailFooter", `${"x".repeat(249)}\r\n${"y".repeat(250)}`))
    expect(result).toEqual({ success: "Settings saved" })
    const value = `${"x".repeat(249)}\n${"y".repeat(250)}`
    expect(mockUpsert).toHaveBeenCalledWith({ where: { key: "emailFooter" }, create: { key: "emailFooter", value }, update: { value } })
  })

  it("stores a blank footer as an empty row (disabled), not a delete", async () => {
    const result = await upsertSetting(undefined, makeFormData("emailFooter", "   "))
    expect(result).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { key: "emailFooter" },
      create: { key: "emailFooter", value: "" },
      update: { value: "" },
    })
  })

  it("saves a valid footer and audits the key only", async () => {
    await upsertSetting(undefined, makeFormData("emailFooter", "Sent by {churchName}"))
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "Sent by {churchName}" } }))
    expect(mockLogAudit).toHaveBeenCalledWith(txClient, 1, "SETTING_UPDATED", "AppSetting", undefined, { key: "emailFooter" })
    expect(mockRevalidate).toHaveBeenCalledWith("/settings")
  })
})

describe("audit failure inside the settings transaction", () => {
  it("updateChurchInfo returns the audit error", async () => {
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    mockLogAudit.mockRejectedValueOnce(new Error("fk"))
    const res = await updateChurchInfo(
      undefined,
      churchForm({ churchName: "Example Church", churchAddress: "1 St", churchABN: "12 345 678 901" })
    )
    expect(res).toEqual({ error: expect.stringContaining("audit log") })
  })
})

describe("upsertSetting Sunday School fee keys", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { role: "ADMIN", id: "1" } })
    // The keys belong to the Sunday School registration feature (and its parent), which is off by default.
    mockFindUnique.mockResolvedValue({ value: JSON.stringify({ sundaySchool: true, sundaySchoolRegistration: true }) })
  })

  it("is refused while the Sunday School registration feature is off", async () => {
    mockFindUnique.mockResolvedValue(null)
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolFeePerChild", "25"))).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each([
    ["25", "25.00"],
    ["$25.5", "25.50"],
    ["", ""],
  ])("saves fee %p as %p", async (input, stored) => {
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolFeePerChild", input))).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith({ where: { key: "sundaySchoolFeePerChild" }, create: { key: "sundaySchoolFeePerChild", value: stored }, update: { value: stored } })
  })

  it.each(["abc", "-5", "1.234", "1000.01", "1e3", "0.01", "0.49"])("rejects fee %p", async (input) => {
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolFeePerChild", input))).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("accepts the 0.50 card minimum and 0 (no fee)", async () => {
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolFeePerChild", "0.50"))).toEqual({ success: "Settings saved" })
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolFeePerChild", "0"))).toEqual({ success: "Settings saved" })
  })

  it.each([["sundaySchoolBankBsb", "062-000"], ["sundaySchoolBankBsb", "062000"], ["sundaySchoolBankBsb", ""], ["sundaySchoolBankAccount", "1234 5678"]])("saves %s %p", async (key, input) => {
    expect(await upsertSetting(undefined, makeFormData(key, input))).toEqual({ success: "Settings saved" })
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key } }))
  })

  it.each(["---", " - ", "12345", "1234567", "062--00", "abc-def", "<b>x</b>"])("rejects BSB %p", async (input) => {
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolBankBsb", input))).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each(["- -", "---"])("rejects account number %p with no digits", async (input) => {
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolBankAccount", input))).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it.each(["<b>x</b>", "12345678901234567890123"])("rejects bank field %p", async (input) => {
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolBankAccount", input))).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("is ADMIN only", async () => {
    mockAuth.mockResolvedValue({ user: { role: "PASTOR", id: "1" } })
    expect(await upsertSetting(undefined, makeFormData("sundaySchoolFeePerChild", "25"))).toHaveProperty("error")
    expect(mockUpsert).not.toHaveBeenCalled()
  })
})
