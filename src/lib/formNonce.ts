import "server-only"

import { FORM_TOKEN_MAX_AGE_MS } from "@/lib/formToken"
import { prisma } from "@/lib/prisma"

// Anything with `formNonce.createMany`: the prisma client or a transaction client.
type NonceClient = { formNonce: { createMany: (args: { data: { nonce: string; expiresAt: Date }[]; skipDuplicates: true }) => Promise<{ count: number }> } }

/**
 * Spend a single-use form nonce (#3312). Insert-or-ignore on the unique PK, so a
 * second spend loses without aborting the surrounding transaction.
 * @param client prisma or a transaction client (rolling the txn back un-spends)
 * @param nonce the nonce from a verified form token
 * @returns true when this call spent it, false when it was already spent
 */
export async function spendFormNonce(client: NonceClient, nonce: string): Promise<boolean> {
  const { count } = await client.formNonce.createMany({
    data: [{ nonce, expiresAt: new Date(Date.now() + FORM_TOKEN_MAX_AGE_MS) }],
    skipDuplicates: true,
  })
  return count > 0
}

/**
 * Un-spend a nonce so the same form can be resubmitted (#3312). Only for a CONFIRMED failure
 * before any payable resource exists; never after an uncertain downstream result.
 * Best-effort: failure is logged, never thrown.
 */
export async function releaseFormNonce(nonce: string): Promise<void> {
  await prisma.formNonce.deleteMany({ where: { nonce } }).catch((e: unknown) => console.error("formNonce release failed", e))
}

/** Best-effort purge of spent-nonce rows past their token lifetime. Failure is logged, never thrown. */
export function purgeExpiredFormNonces(): void {
  prisma.formNonce
    .deleteMany({ where: { expiresAt: { lt: new Date() } } })
    .catch((e: unknown) => console.error("formNonce purge failed", e))
}
