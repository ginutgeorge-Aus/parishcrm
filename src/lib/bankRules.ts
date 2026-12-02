import { prisma } from "@/lib/prisma"
import type { Prisma } from "@/lib/generated/prisma/client"
import { hmacBankPayee } from "@/lib/cryptoCore"
import type { RuleTarget, RuleType } from "@/lib/bankRuleApply"

/**
 * Learned "bank payee text -> category / member" memory for the import review.
 *
 * Rows are matched on a keyed blind index (`BankImportRule.keyHash`) over the
 * transaction type plus a normalised description, so the table never stores
 * payee text. A rule is a suggestion only: the review screen pre-fills it and
 * the treasurer still confirms every row.
 */

export type { RuleType, RuleTarget }

/** Normalised keys shorter than this are too generic to learn from ("ATM", "FEE"). */
const MIN_KEY_LEN = 4

/**
 * Normalise a bank description for rule matching: upper-case, letters only.
 * Digit runs (card tails, reference numbers, dates, masked account numbers)
 * change every month and are dropped, so "DIRECT CREDIT J SMITH 20241103" and
 * the account-masked copy sent to the browser produce the same key.
 *
 * @param text - the statement description line
 * @returns space-separated upper-case words
 */
export function normalisePayee(text: string): string {
  return text
    .toUpperCase()
    .replace(/[^\p{L}]+/gu, " ")
    .trim()
}

/**
 * The plain (un-hashed) rule key for a row, or null when the description is too
 * generic to learn from. Exposed for the seed script and tests.
 *
 * @param type - INCOME or EXPENSE; a payee can be both (refund vs payment)
 * @param description - the statement description line
 */
export function ruleKeyText(type: RuleType, description: string): string | null {
  const norm = normalisePayee(description)
  if (norm.length < MIN_KEY_LEN) return null
  return `${type}|${norm}`
}

/** Keyed hash of {@link ruleKeyText}, or null when the row is too generic. */
function ruleKeyHash(type: RuleType, description: string): string | null {
  const text = ruleKeyText(type, description)
  return text === null ? null : hmacBankPayee(text)
}

type SuggestInput = { type: RuleType; description: string }

/**
 * Look up the saved target for each row. Best effort: if the blind-index key is
 * unavailable or the lookup fails the import still works, just without
 * suggestions.
 *
 * @param rows - parsed statement rows (real, unmasked description)
 * @returns one entry per row, null when no rule applies
 */
export async function suggestForRows(rows: SuggestInput[]): Promise<(RuleTarget | null)[]> {
  const none = rows.map(() => null)
  try {
    const keys = rows.map((r) => ruleKeyHash(r.type, r.description))
    const wanted = Array.from(new Set(keys.filter((k): k is string => k !== null)))
    if (wanted.length === 0) return none
    const found = await prisma.bankImportRule.findMany({
      where: { keyHash: { in: wanted } },
      select: { keyHash: true, accountId: true, familyId: true, personId: true },
    })
    const byKey = new Map(found.map((f) => [f.keyHash, { accountId: f.accountId, familyId: f.familyId, personId: f.personId }]))
    return keys.map((k) => (k === null ? null : (byKey.get(k) ?? null)))
  } catch {
    return none
  }
}

type LearnInput = SuggestInput & { accountId: number | null; familyId?: number | null; personId?: number | null }

/**
 * Remember the choices made on confirmed rows. A rule seen again with the same
 * category gains a hit; a different category loses a hit and only replaces the
 * target once hits reach zero, so one odd row does not overwrite a long-standing
 * rule. Never throws: learning must not fail an import that already succeeded.
 *
 * @param rows - rows that were actually imported as plain (non-split) lines
 * @returns number of rules created or updated
 */
export async function learnFromRows(rows: LearnInput[]): Promise<number> {
  try {
    // Later rows win within one batch (a donor link survives only if all same-category rows agree).
    const latest = new Map<string, RuleTarget & { type: RuleType }>()
    for (const r of rows) {
      if (r.accountId == null) continue
      const key = ruleKeyHash(r.type, r.description)
      if (key === null) continue
      // Donor links are giving: only income rows may carry one.
      const donor = r.type === "INCOME"
      const next = { type: r.type, accountId: r.accountId, familyId: donor ? (r.familyId ?? null) : null, personId: donor ? (r.personId ?? null) : null }
      const seen = latest.get(key)
      // Same category seen again: keep the donor link only if every row agrees on it.
      if (seen && seen.accountId === next.accountId && (seen.familyId !== next.familyId || seen.personId !== next.personId)) {
        next.familyId = null
        next.personId = null
      }
      latest.set(key, next)
    }
    if (latest.size === 0) return 0
    const existing = await prisma.bankImportRule.findMany({ where: { keyHash: { in: Array.from(latest.keys()) } } })
    const existingByKey = new Map(existing.map((e) => [e.keyHash, e]))
    const now = new Date()
    const toCreate: { keyHash: string; type: RuleType; accountId: number; familyId: number | null; personId: number | null }[] = []
    // One transaction: all hit changes land together or not at all. Hits move with atomic
    // increment/decrement so two imports confirming at once cannot lose an update.
    const ops: Prisma.PrismaPromise<unknown>[] = []
    for (const [keyHash, t] of latest) {
      const prev = existingByKey.get(keyHash)
      if (!prev) {
        toCreate.push({ keyHash, ...t })
        continue
      }
      const same = prev.accountId === t.accountId
      if (same || prev.hits - 1 > 0) {
        // A donor link survives only while every row agrees on it: any difference (another
        // family, no family) clears it, so a generic description can never pin one donor.
        const linkAgrees = t.familyId === prev.familyId && t.personId === prev.personId
        ops.push(
          prisma.bankImportRule.update({
            where: { keyHash },
            data: { hits: same ? { increment: 1 } : { decrement: 1 }, lastUsedAt: now, ...(!linkAgrees ? { familyId: null, personId: null } : {}) },
          }),
        )
      } else {
        ops.push(
          prisma.bankImportRule.update({
            where: { keyHash },
            data: { accountId: t.accountId, familyId: t.familyId, personId: t.personId, hits: 1, lastUsedAt: now },
          }),
        )
      }
    }
    const updates = ops.length
    if (toCreate.length > 0) ops.push(prisma.bankImportRule.createMany({ data: toCreate, skipDuplicates: true }))
    if (ops.length === 0) return 0
    const results = await prisma.$transaction(ops)
    let changed = updates
    if (toCreate.length > 0) changed += (results[results.length - 1] as { count: number }).count
    return changed
  } catch {
    return 0
  }
}

export type HistoryRow = {
  type: RuleType
  description: string
  accountId: number
  familyId: number | null
  personId: number | null
  /** 1-based allocation number when the row is one line of a split bank transaction. */
  splitIndex?: number
}

/** Matches the "(split 2/3)" suffix the import writes on every allocation of a split line. */
const SPLIT_NOTE = /\(split (\d+)\/\d+\)\s*$/

/** Allocation number of a split line from its decrypted notes, or undefined for a plain row. */
export function splitIndexFromNotes(notes: string | null): number | undefined {
  const m = notes ? SPLIT_NOTE.exec(notes) : null
  return m ? Number(m[1]) : undefined
}
export type SeedRule = { keyText: string; type: RuleType; accountId: number; familyId: number | null; personId: number | null; rows: number }
export type SeedSkip = { keyText: string; rows: number; reason: "too-few-rows" | "mixed-category" }

/** Share (0..1) a value must hold among a payee's rows to become a rule. */
export const SEED_MIN_SHARE = 0.8
/** Rows a payee needs before it becomes a rule. */
export const SEED_MIN_ROWS = 2
/** Default cap on rules one seed run creates. */
export const SEED_DEFAULT_MAX_RULES = 500

function winner<T extends string | number | null>(values: T[]): { value: T; share: number } {
  const counts = new Map<T, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  let best: T = values[0]
  let bestN = 0
  for (const [v, n] of counts) {
    if (n > bestN) {
      best = v
      bestN = n
    }
  }
  return { value: best, share: bestN / values.length }
}

/**
 * Turn past confirmed bank transactions into rules. Counting only, no model:
 * a payee becomes a rule when one category holds at least {@link SEED_MIN_SHARE}
 * of at least {@link SEED_MIN_ROWS} rows. A member link is kept only if it holds
 * the same share, otherwise the rule sets the category alone.
 *
 * @param history - decrypted past rows (type, description, accountId, familyId, personId)
 * @param maxRules - cap on rules returned; the payees with the most rows win
 * @returns rules to create, the payees skipped (with why), and how many rules the cap dropped
 */
export function buildRulesFromHistory(
  history: HistoryRow[],
  maxRules: number = SEED_DEFAULT_MAX_RULES,
): { rules: SeedRule[]; skipped: SeedSkip[]; truncated: number } {
  const groups = new Map<string, HistoryRow[]>()
  for (const h of history) {
    // A split bank line is stored as N rows; count the parent once (its first allocation).
    if (h.splitIndex !== undefined && h.splitIndex > 1) continue
    const keyText = ruleKeyText(h.type, h.description)
    if (keyText === null) continue
    const g = groups.get(keyText)
    if (g) g.push(h)
    else groups.set(keyText, [h])
  }
  const rules: SeedRule[] = []
  const skipped: SeedSkip[] = []
  for (const [keyText, g] of groups) {
    if (g.length < SEED_MIN_ROWS) {
      skipped.push({ keyText, rows: g.length, reason: "too-few-rows" })
      continue
    }
    const acct = winner(g.map((r) => r.accountId))
    if (acct.share < SEED_MIN_SHARE) {
      skipped.push({ keyText, rows: g.length, reason: "mixed-category" })
      continue
    }
    const inCategory = g.filter((r) => r.accountId === acct.value)
    const fam = winner(inCategory.map((r) => r.familyId))
    const familyId = g[0].type === "INCOME" && fam.value !== null && fam.share >= SEED_MIN_SHARE ? fam.value : null
    let personId: number | null = null
    if (familyId !== null) {
      const per = winner(inCategory.filter((r) => r.familyId === familyId).map((r) => r.personId))
      personId = per.value !== null && per.share >= SEED_MIN_SHARE ? per.value : null
    }
    rules.push({ keyText, type: g[0].type, accountId: acct.value, familyId, personId, rows: g.length })
  }
  rules.sort((a, b) => b.rows - a.rows)
  const truncated = Math.max(0, rules.length - maxRules)
  return { rules: truncated > 0 ? rules.slice(0, maxRules) : rules, skipped, truncated }
}
