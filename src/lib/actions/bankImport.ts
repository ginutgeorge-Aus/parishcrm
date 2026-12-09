// src/lib/actions/bankImport.ts
"use server"

import { assertNotDemo } from "@/lib/demoMode"
import { prisma } from "@/lib/prisma"
import { canAccessAccounting } from "@/lib/roleGuard"
import { featureGuard } from "@/lib/featureFlags"
import { BANK_ACCOUNT_MAP_KEY, accountSuffix as toAccountSuffix, parseAccountMap } from "@/lib/bankAccountMap"
import { requireRoleOnly } from "@/lib/requireRole"

/**
 * Remember which ParishCRM bank account a statement belongs to, keyed by its
 * account suffix (last 4 digits; a longer number is reduced to its last 4), so the next upload pre-selects it. Called by the
 * import wizard after a successful confirm. ADMIN/PASTOR; blocked in demo mode
 * and while bank import is off. Read-modify-write; a concurrent write from a
 * second admin is last-write-wins, which only costs a re-pick next time.
 */
export async function rememberBankImportAccount(
  accountSuffix: string,
  paymentAccountId: number,
): Promise<{ error: string } | { success: true }> {
  const demo = assertNotDemo()
  if (demo) return demo
  const gate = await requireRoleOnly(canAccessAccounting)
  if ("error" in gate) return gate
  const off = await featureGuard("bankImport")
  if (off) return off

  const suffix = typeof accountSuffix === "string" ? toAccountSuffix(accountSuffix) : null
  if (!suffix) return { error: "Invalid account suffix" }
  if (!Number.isInteger(paymentAccountId) || paymentAccountId <= 0) return { error: "Invalid bank account" }
  const account = await prisma.paymentAccount.findFirst({
    where: { id: paymentAccountId, kind: "BANK", isActive: true },
    select: { id: true },
  })
  if (!account) return { error: "Invalid bank account" }

  const row = await prisma.appSetting.findUnique({ where: { key: BANK_ACCOUNT_MAP_KEY } })
  // Map, not a computed object key: no dynamic property write on user input.
  const map = new Map(Object.entries(parseAccountMap(row?.value)))
  map.set(suffix, paymentAccountId)
  const value = JSON.stringify(Object.fromEntries(map))
  await prisma.appSetting.upsert({
    where: { key: BANK_ACCOUNT_MAP_KEY },
    create: { key: BANK_ACCOUNT_MAP_KEY, value },
    update: { value },
  })
  return { success: true }
}
