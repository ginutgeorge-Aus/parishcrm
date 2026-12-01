/** @jest-environment node */
import { prisma } from "@/lib/prisma"
import { applySuggestion, type RuleTarget } from "@/lib/bankRuleApply"
import { buildRulesFromHistory, learnFromRows, normalisePayee, ruleKeyText, suggestForRows, type HistoryRow } from "@/lib/bankRules"

jest.mock("@/lib/prisma", () => ({
  prisma: { bankImportRule: { findMany: jest.fn(), update: jest.fn(), createMany: jest.fn() } },
}))
// Stable stand-in for the keyed blind index (the real one needs the encryption keyring).
jest.mock("@/lib/cryptoCore", () => ({ hmacBankPayee: (t: string) => `h:${t}` }))

const rule = prisma.bankImportRule as unknown as { findMany: jest.Mock; update: jest.Mock; createMany: jest.Mock }
beforeEach(() => {
  jest.clearAllMocks()
  rule.createMany.mockResolvedValue({ count: 0 })
})

const h = (description: string, accountId: number, over: Partial<HistoryRow> = {}): HistoryRow => ({
  type: "EXPENSE",
  description,
  accountId,
  familyId: null,
  personId: null,
  ...over,
})

describe("normalisePayee", () => {
  it("drops digits, punctuation and case so monthly noise does not change the key", () => {
    expect(normalisePayee("Card 1234 ACME Hardware Pty Ltd 03/11")).toBe("CARD ACME HARDWARE PTY LTD")
    expect(normalisePayee("ACME HARDWARE PTY LTD 99")).toBe("ACME HARDWARE PTY LTD")
  })

  it("treats an account mask like digits", () => {
    expect(normalisePayee("TRANSFER *1234 FROM A SMITH")).toBe(normalisePayee("TRANSFER 98761234 FROM A SMITH"))
  })
})

describe("ruleKeyText", () => {
  it("separates income from expense for the same payee", () => {
    expect(ruleKeyText("INCOME", "Acme Hardware")).not.toBe(ruleKeyText("EXPENSE", "Acme Hardware"))
  })

  it("returns null for descriptions too generic to learn", () => {
    expect(ruleKeyText("EXPENSE", "ATM 123")).toBeNull()
    expect(ruleKeyText("EXPENSE", "   ")).toBeNull()
  })
})

describe("buildRulesFromHistory", () => {
  it("makes a rule when one category holds at least 80% of 2+ rows", () => {
    const { rules, skipped } = buildRulesFromHistory([
      h("ACME HARDWARE 1", 10),
      h("ACME HARDWARE 2", 10),
      h("ACME HARDWARE 3", 10),
      h("ACME HARDWARE 4", 10),
      h("ACME HARDWARE 5", 11),
    ])
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({ accountId: 10, rows: 5 })
    expect(skipped).toHaveLength(0)
  })

  it("skips a mixed payee", () => {
    const { rules, skipped } = buildRulesFromHistory([h("ACME HARDWARE", 10), h("ACME HARDWARE", 11)])
    expect(rules).toHaveLength(0)
    expect(skipped).toEqual([{ keyText: "EXPENSE|ACME HARDWARE", rows: 2, reason: "mixed-category" }])
  })

  it("drops the member link from expense rules", () => {
    const { rules } = buildRulesFromHistory([h("ACME HARDWARE", 10, { familyId: 7, personId: 70 }), h("ACME HARDWARE", 10, { familyId: 7, personId: 70 })])
    expect(rules[0]).toMatchObject({ accountId: 10, familyId: null, personId: null })
  })

  it("skips a payee seen only once", () => {
    const { rules, skipped } = buildRulesFromHistory([h("ACME HARDWARE", 10)])
    expect(rules).toHaveLength(0)
    expect(skipped[0].reason).toBe("too-few-rows")
  })

  it("keeps the member link only when it also holds 80%", () => {
    const inc = (family: number | null, person: number | null) => h("TITHE JANE ROE", 5, { type: "INCOME", familyId: family, personId: person })
    const steady = buildRulesFromHistory([inc(7, 70), inc(7, 70), inc(7, 70), inc(7, 70), inc(null, null)])
    expect(steady.rules[0]).toMatchObject({ familyId: 7, personId: 70 })
    const split = buildRulesFromHistory([inc(7, 70), inc(8, 80)])
    expect(split.rules[0]).toMatchObject({ accountId: 5, familyId: null, personId: null })
  })

  it("never merges income and expense rows", () => {
    const { rules } = buildRulesFromHistory([
      h("ACME HARDWARE", 10),
      h("ACME HARDWARE", 10),
      h("ACME HARDWARE", 3, { type: "INCOME" }),
      h("ACME HARDWARE", 3, { type: "INCOME" }),
    ])
    expect(rules.map((r) => [r.type, r.accountId]).sort()).toEqual([["EXPENSE", 10], ["INCOME", 3]])
  })
})

describe("applySuggestion", () => {
  const valid = {
    accountTypes: new Map<number, "INCOME" | "EXPENSE">([
      [10, "EXPENSE"],
      [3, "INCOME"],
    ]),
    familyPeople: new Map([[7, new Set([70, 71])]]),
  }
  const target: RuleTarget = { accountId: 3, familyId: 7, personId: 70 }

  it("never attaches a donor to an expense row", () => {
    const exp = { accountId: 10, familyId: 7, personId: 70 }
    expect(applySuggestion(exp, { type: "EXPENSE", familyId: null, personId: null }, valid)).toEqual({ accountId: 10, familyId: null, personId: null, suggested: true })
  })

  it("pre-fills category and member for a matching income row", () => {
    expect(applySuggestion(target, { type: "INCOME", familyId: null, personId: null }, valid)).toEqual({ accountId: 3, familyId: 7, personId: 70, suggested: true })
  })

  it("does not override a member the name matcher found", () => {
    expect(applySuggestion(target, { type: "INCOME", familyId: 9, personId: 90 }, valid)).toMatchObject({ accountId: 3, familyId: 9, personId: 90, suggested: true })
  })

  it("ignores a target whose category is inactive or the wrong direction", () => {
    expect(applySuggestion(target, { type: "EXPENSE", familyId: null, personId: null }, valid).suggested).toBe(false)
    expect(applySuggestion({ ...target, accountId: 99 }, { type: "INCOME", familyId: null, personId: null }, valid).suggested).toBe(false)
  })

  it("drops a stale family or person but keeps the category", () => {
    const stale = { accountId: 3, familyId: 8, personId: 80 }
    expect(applySuggestion(stale, { type: "INCOME", familyId: null, personId: null }, valid)).toEqual({ accountId: 3, familyId: null, personId: null, suggested: true })
    const stalePerson = { accountId: 3, familyId: 7, personId: 99 }
    expect(applySuggestion(stalePerson, { type: "INCOME", familyId: null, personId: null }, valid)).toMatchObject({ familyId: 7, personId: null })
  })

  it("does nothing without a rule", () => {
    expect(applySuggestion(null, { type: "INCOME", familyId: null, personId: null }, valid)).toEqual({ accountId: null, familyId: null, personId: null, suggested: false })
  })
})

describe("suggestForRows", () => {
  it("returns the saved target per row and null where there is no rule", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:EXPENSE|ACME HARDWARE", accountId: 10, familyId: null, personId: null }])
    const out = await suggestForRows([
      { type: "EXPENSE", description: "ACME HARDWARE 55" },
      { type: "EXPENSE", description: "OTHER SHOP" },
      { type: "EXPENSE", description: "ATM" },
    ])
    expect(out).toEqual([{ accountId: 10, familyId: null, personId: null }, null, null])
  })

  it("returns no suggestions rather than failing when the lookup throws", async () => {
    rule.findMany.mockRejectedValue(new Error("db down"))
    await expect(suggestForRows([{ type: "INCOME", description: "TITHE JANE ROE" }])).resolves.toEqual([null])
  })
})

describe("learnFromRows", () => {
  const row = { type: "EXPENSE" as const, description: "ACME HARDWARE 9", accountId: 10, familyId: null, personId: null }

  const inc = { ...row, type: "INCOME" as const }

  it("creates a rule for a new payee", async () => {
    rule.findMany.mockResolvedValue([])
    rule.createMany.mockResolvedValue({ count: 1 })
    await expect(learnFromRows([row])).resolves.toBe(1)
    expect(rule.createMany.mock.calls[0][0].data).toEqual([{ keyHash: "h:EXPENSE|ACME HARDWARE", type: "EXPENSE", accountId: 10, familyId: null, personId: null }])
  })

  it("adds a hit when the same category is chosen again", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:EXPENSE|ACME HARDWARE", accountId: 10, familyId: null, personId: null, hits: 3 }])
    await learnFromRows([row])
    expect(rule.update.mock.calls[0][0].data).toMatchObject({ hits: 4 })
  })

  it("clears the donor link when a same-category row disagrees on it", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:INCOME|ACME HARDWARE", accountId: 10, familyId: 7, personId: 70, hits: 3 }])
    await learnFromRows([{ ...inc, familyId: 8, personId: 80 }])
    expect(rule.update.mock.calls[0][0].data).toMatchObject({ hits: 4, familyId: null, personId: null })
  })

  it("drops the donor when same-category rows in one batch name different donors", async () => {
    rule.findMany.mockResolvedValue([])
    rule.createMany.mockResolvedValue({ count: 1 })
    await learnFromRows([
      { ...inc, familyId: 7, personId: 70 },
      { ...inc, familyId: 8, personId: 80 },
    ])
    expect(rule.createMany.mock.calls[0][0].data[0]).toMatchObject({ accountId: 10, familyId: null, personId: null })
  })

  it("clears the donor link when a different-category row is absorbed without replacing the rule", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:INCOME|ACME HARDWARE", accountId: 11, familyId: 7, personId: 70, hits: 3 }])
    await learnFromRows([inc])
    const data = rule.update.mock.calls[0][0].data
    expect(data).toMatchObject({ hits: 2, familyId: null, personId: null })
    expect(data.accountId).toBeUndefined()
  })

  it("never stores a donor link on an expense rule", async () => {
    rule.findMany.mockResolvedValue([])
    rule.createMany.mockResolvedValue({ count: 1 })
    await learnFromRows([{ ...row, familyId: 7, personId: 70 }])
    expect(rule.createMany.mock.calls[0][0].data[0]).toMatchObject({ type: "EXPENSE", accountId: 10, familyId: null, personId: null })
  })

  it("keeps the donor link when rows agree", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:INCOME|ACME HARDWARE", accountId: 10, familyId: 7, personId: 70, hits: 3 }])
    await learnFromRows([{ ...inc, familyId: 7, personId: 70 }])
    expect(rule.update.mock.calls[0][0].data.familyId).toBeUndefined()
  })

  it("lets one odd row weaken but not overwrite a strong rule", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:EXPENSE|ACME HARDWARE", accountId: 11, familyId: null, personId: null, hits: 3 }])
    await learnFromRows([row])
    const data = rule.update.mock.calls[0][0].data
    expect(data).toMatchObject({ hits: 2 })
    expect(data.accountId).toBeUndefined()
  })

  it("replaces the target once a rule has no hits left", async () => {
    rule.findMany.mockResolvedValue([{ keyHash: "h:EXPENSE|ACME HARDWARE", accountId: 11, familyId: null, personId: null, hits: 1 }])
    await learnFromRows([row])
    expect(rule.update.mock.calls[0][0].data).toMatchObject({ accountId: 10, hits: 1 })
  })

  it("ignores rows without a category and never throws", async () => {
    await expect(learnFromRows([{ ...row, accountId: null }])).resolves.toBe(0)
    rule.findMany.mockRejectedValue(new Error("db down"))
    await expect(learnFromRows([row])).resolves.toBe(0)
  })
})
