"use server"

import { cookies, headers } from "next/headers"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { isValidPgId } from "@/lib/validation"
import { logAuditTx } from "@/lib/audit"
import {
  DEVICE_TRUST_GRANT_PREFIX,
  TRUSTED_DEVICE_COOKIE,
  TRUSTED_DEVICE_TTL_MS,
  generateDeviceToken,
  hashDeviceToken,
} from "@/lib/trustedDevice"
import { assertNotDemo } from "@/lib/demoMode"

const secureCookie = process.env.NODE_ENV === "production"

// Called by LoginForm after a successful OTP verify when "Remember this device"
// was checked. authorize() can't set response cookies, so the write happens here
// against the freshly-authenticated session.
export async function trustDevice(): Promise<{ success: true } | { error: string }> {
  const demo = assertNotDemo()
  if (demo) return demo
  const session = await auth()
  // Number() (not parseInt) is deliberate: it rejects trailing-junk ids like
  // "7junk" as NaN, which isValidPgId then fails, instead of coercing to 7.
  const id = Number(session?.user?.id)
  const grantId = session?.deviceTrustGrant
  if (!isValidPgId(id) || !grantId) return { error: "Unauthorized" }

  const token = generateDeviceToken()
  const ua = (await headers()).get("user-agent")?.slice(0, 200) ?? null

  // The conditional update is the single-use boundary: concurrent/replayed
  // calls cannot exchange an expired, consumed, or another user's grant.
  const granted = await prisma.$transaction(async (tx) => {
    const { count } = await tx.trustedDevice.updateMany({
      where: {
        id: grantId,
        userId: id,
        tokenHash: { startsWith: DEVICE_TRUST_GRANT_PREFIX },
        expiresAt: { gt: new Date() },
      },
      data: {
        tokenHash: hashDeviceToken(token),
        label: ua,
        expiresAt: new Date(Date.now() + TRUSTED_DEVICE_TTL_MS),
      },
    })
    if (count !== 1) return false
    // Trusting a device grants a 14-day OTP-bypass — a security-boundary action
    // that must leave a forensic trail like every other auth control. Same
    // transaction: a failed audit write rolls the grant back, so the cookie below
    // is never set for an unlogged trust.
    // resourceId is int-typed; the device id is a cuid, so carry it in metadata.
    await logAuditTx(tx, id, "TRUSTED_DEVICE_GRANTED", "TrustedDevice", undefined, { deviceId: grantId })
    return true
  })

  if (!granted) return { error: "Unauthorized" }

  ;(await cookies()).set(TRUSTED_DEVICE_COOKIE, token, {
    httpOnly: true,
    secure: secureCookie,
    sameSite: "lax",
    path: "/",
    maxAge: Math.floor(TRUSTED_DEVICE_TTL_MS / 1000),
  })

  return { success: true }
}

export async function revokeTrustedDevice(id: string): Promise<{ success: true } | { error: string }> {
  const demo = assertNotDemo()
  if (demo) return demo
  const session = await auth()
  const userId = session?.user?.id ? Number.parseInt(session.user.id, 10) : Number.NaN
  if (!isValidPgId(userId)) return { error: "Unauthorized" }
  // Bound the client-supplied id before the query (project convention: bound all
  // inputs). cuid ids are short; reject anything implausibly long. The userId
  // scope below is the real ownership guard — another user's id deletes nothing.
  if (typeof id !== "string" || id.length === 0 || id.length > 64) return { error: "Invalid device" }
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.trustedDevice.deleteMany({ where: { id, userId } })
    // Nothing deleted (unknown id, someone else's, or already revoked): no revocation happened, so no audit row.
    if (count === 0) return
    await logAuditTx(tx, userId, "TRUSTED_DEVICE_REVOKED", "TrustedDevice", undefined, { deviceId: id })
  })
  return { success: true }
}

/**
 * List the signed-in user's trusted devices (pending grants excluded). Each
 * row carries `isCurrent`: true when this browser's trusted-device cookie
 * hashes to that row's token. The token hash itself is never returned.
 */
export async function listTrustedDevices(): Promise<
  Array<{ id: string; label: string | null; createdAt: Date; lastUsedAt: Date; isCurrent: boolean }>
> {
  const session = await auth()
  const userId = session?.user?.id ? Number.parseInt(session.user.id, 10) : Number.NaN
  if (!isValidPgId(userId)) return []
  const rows = await prisma.trustedDevice.findMany({
    where: { userId, NOT: { tokenHash: { startsWith: DEVICE_TRUST_GRANT_PREFIX } } },
    orderBy: { lastUsedAt: "desc" },
    select: { id: true, label: true, createdAt: true, lastUsedAt: true, tokenHash: true },
  })
  const token = (await cookies()).get(TRUSTED_DEVICE_COOKIE)?.value
  const currentHash = token ? hashDeviceToken(token) : null
  return rows.map(({ tokenHash, ...d }) => ({ ...d, isCurrent: currentHash !== null && tokenHash === currentHash }))
}
