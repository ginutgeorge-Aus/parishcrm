// Client-safe half of the bank import rules (no DB or crypto imports), so the
// review screen can use it without bundling server code. Server half: bankRules.ts.

export type RuleType = "INCOME" | "EXPENSE"
export type RuleTarget = { accountId: number; familyId: number | null; personId: number | null }

/**
 * Apply a looked-up suggestion to a review row's blanks. Never overrides a
 * member the name matcher already found, and ignores a stale target (inactive
 * or wrong-direction category, family or person no longer offered).
 *
 * @param target - the saved rule target for this row
 * @param row - the review row's type plus its current matcher result
 * @param valid - what the review screen offers: category id to type, and family id to its person ids
 * @returns the fields to pre-fill and whether anything was suggested
 */
export function applySuggestion(
  target: RuleTarget | null,
  row: { type: RuleType; familyId: number | null; personId: number | null },
  valid: { accountTypes: ReadonlyMap<number, RuleType>; familyPeople: ReadonlyMap<number, ReadonlySet<number>> },
): { accountId: number | null; familyId: number | null; personId: number | null; suggested: boolean } {
  const base = { accountId: null, familyId: row.familyId, personId: row.personId, suggested: false }
  if (!target) return base
  if (valid.accountTypes.get(target.accountId) !== row.type) return base
  let { familyId, personId } = row
  // Donor links are giving: never attach one to an expense (isGiving derives from familyId).
  if (row.type === "INCOME" && familyId === null && target.familyId !== null) {
    const people = valid.familyPeople.get(target.familyId)
    if (people) {
      familyId = target.familyId
      personId = target.personId !== null && people.has(target.personId) ? target.personId : null
    }
  }
  return { accountId: target.accountId, familyId, personId, suggested: true }
}
