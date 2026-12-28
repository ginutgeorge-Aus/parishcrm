import {
  transactionListHref,
  transactionListQuery,
  transactionExportQuery,
  monthOptions,
  monthRange,
  monthFromRange,
  activeFilterChips,
} from "@/lib/transactionFilters"

describe("activeFilterChips", () => {
  const lookups = {
    accounts: [{ id: 4, code: "4100", name: "Offerings" }],
    families: [{ id: 7, name: "Smith" }],
    paymentAccounts: [{ id: 2, name: "Main bank" }],
  }
  const chipsFor = (qs: string) => activeFilterChips(new URLSearchParams(qs), lookups)

  it("shows the applied default for a missing date side when defaults are given", () => {
    const defaults = { from: "2025-07-01", to: "2026-06-30" }
    const withDefaults = (qs: string) => activeFilterChips(new URLSearchParams(qs), lookups, defaults)
    expect(withDefaults("from=2026-01-01")).toEqual([{ keys: ["from", "to"], label: "2026-01-01 → 2026-06-30" }])
    expect(withDefaults("from=nope&to=2026-01-31")).toEqual([{ keys: ["from", "to"], label: "2025-07-01 → 2026-01-31" }])
  })

  it("returns nothing when no filters (page ignored)", () => {
    expect(chipsFor("page=3")).toEqual([])
  })

  it("labels each filter and merges from/to into one chip", () => {
    expect(chipsFor("q=rent&from=2026-01-01&to=2026-01-31&account=4&type=INCOME&family=7&paymentAccount=2&reconciled=false")).toEqual([
      { keys: ["q"], label: "Search: rent" },
      { keys: ["from", "to"], label: "2026-01-01 → 2026-01-31" },
      { keys: ["account"], label: "4100 Offerings" },
      { keys: ["type"], label: "Income" },
      { keys: ["family"], label: "Smith" },
      { keys: ["paymentAccount"], label: "Main bank" },
      { keys: ["reconciled"], label: "Pending" },
    ])
  })

  it("shows no chip for an unrecognised type or reconciled value (the list ignores them)", () => {
    expect(chipsFor("type=bogus&reconciled=maybe")).toEqual([])
    expect(chipsFor("reconciled=all")).toEqual([])
    // Case-sensitive: an unsupported status never surfaces as Pending/Reconciled.
    expect(chipsFor("reconciled=UNKNOWN")).toEqual([])
    expect(chipsFor("reconciled=TRUE&type=income")).toEqual([])
  })

  it("shows no chip for an unsafe-integer family id (the list ignores it)", () => {
    expect(chipsFor("family=9007199254740993")).toEqual([])
    expect(chipsFor("family=99999999999999999999999")).toEqual([])
  })

  it("shows a chip for the fund filter", () => {
    expect(chipsFor("fund=none")).toEqual([{ keys: ["fund"], label: "No fund" }])
    expect(chipsFor("fund=general:3")).toEqual([{ keys: ["fund"], label: "General fund" }])
    expect(chipsFor("fund=5")).toEqual([{ keys: ["fund"], label: "Fund 5" }])
  })

  it("handles open-ended ranges and a family id with no record (it still filters, to nothing)", () => {
    expect(chipsFor("from=2026-01-01&family=99&reconciled=true")).toEqual([
      { keys: ["from", "to"], label: "2026-01-01 → …" },
      { keys: ["family"], label: "Family 99" },
      { keys: ["reconciled"], label: "Reconciled" },
    ])
  })

  it("shows no chip for values the list drops: missing account/payment account, non-digit ids, bad fund", () => {
    expect(chipsFor("account=99&paymentAccount=99")).toEqual([]) // no such record: the page removes the constraint
    expect(chipsFor("account=abc&family=12abc&paymentAccount=-1")).toEqual([])
    expect(chipsFor("fund=general:abc&fund=0")).toEqual([])
    expect(chipsFor("fund=bogus")).toEqual([])
  })

  it("shows no chip for an unparseable date or a blank search, and only the valid end of a range", () => {
    expect(chipsFor("from=2026-02-31&to=nope&q=%20%20")).toEqual([])
    expect(chipsFor("from=nope&to=2026-01-31")).toEqual([{ keys: ["from", "to"], label: "… → 2026-01-31" }])
  })
})

describe("transactionListQuery", () => {
  it("keeps only known filter keys with non-empty string values", () => {
    expect(
      transactionListQuery({ from: "2026-01-01", type: "INCOME", evil: "x", q: "", page: "2" })
    ).toBe("from=2026-01-01&type=INCOME&page=2")
  })

  it("accepts a raw query string", () => {
    expect(transactionListQuery("account=3&next=https://evil.example&fund=1")).toBe("account=3&fund=1")
  })

  it("returns empty for undefined / non-string input", () => {
    expect(transactionListQuery(undefined)).toBe("")
    expect(transactionListQuery({ from: ["a", "b"] as unknown as string })).toBe("")
  })
})

describe("transactionExportQuery", () => {
  it("applies the list allow-list but drops page", () => {
    const sp = { from: "2026-01-01", family: "7", reconciled: "yes", fund: "2", q: "rent", page: "3", evil: "x" }
    expect(transactionExportQuery(sp, { account: undefined, type: undefined, paymentAccount: undefined })).toBe("q=rent&from=2026-01-01&family=7&reconciled=yes&fund=2")
    expect(transactionListQuery(sp)).toContain("page=3")
  })

  it("forwards validated values instead of the raw strings", () => {
    const sp = { account: "abc", type: "BOGUS", paymentAccount: "x" }
    expect(transactionExportQuery(sp, { account: undefined, type: undefined, paymentAccount: undefined })).toBe("")
    expect(transactionExportQuery(sp, { account: "4", type: "INCOME", paymentAccount: "9" })).toBe(
      "account=4&type=INCOME&paymentAccount=9"
    )
  })

  it("covers exactly the list keys except page (no drift)", () => {
    const all = Object.fromEntries(
      ["q", "from", "to", "account", "type", "family", "paymentAccount", "reconciled", "fund", "page"].map((k) => [k, "1"])
    )
    const list = new URLSearchParams(transactionListQuery(all))
    const exp = new URLSearchParams(transactionExportQuery(all, { account: "1", type: "1", paymentAccount: "1" }))
    list.delete("page")
    expect([...exp.keys()].sort()).toEqual([...list.keys()].sort())
  })
})

describe("transactionListHref", () => {
  it("always targets the transactions list path", () => {
    expect(transactionListHref("from=2026-01-01&to=2026-01-31")).toBe(
      "/accounting/transactions?from=2026-01-01&to=2026-01-31"
    )
    expect(transactionListHref("//evil.example")).toBe("/accounting/transactions")
    expect(transactionListHref(undefined)).toBe("/accounting/transactions")
  })
})

describe("monthOptions", () => {
  it("lists every month from the earliest transaction to now, newest first", () => {
    const opts = monthOptions(new Date("2025-11-15T00:00:00Z"), new Date("2026-01-03T00:00:00Z"), { year: 2026, month: 2 })
    expect(opts.map((o) => o.value)).toEqual(["2026-02", "2026-01", "2025-12", "2025-11"])
    expect(opts[0].label).toBe("February 2026")
  })

  it("falls back to the current month when there are no transactions", () => {
    expect(monthOptions(null, null, { year: 2026, month: 10 }).map((o) => o.value)).toEqual(["2026-10"])
  })

  it("extends to future-dated transactions", () => {
    const opts = monthOptions(new Date("2026-10-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"), { year: 2026, month: 10 })
    expect(opts.map((o) => o.value)).toEqual(["2026-12", "2026-11", "2026-10"])
  })
})

describe("monthRange / monthFromRange", () => {
  it("maps a month to its first and last day", () => {
    expect(monthRange("2024-02")).toEqual({ from: "2024-02-01", to: "2024-02-29" })
    expect(monthRange("2026-12")).toEqual({ from: "2026-12-01", to: "2026-12-31" })
    expect(monthRange("bad")).toBeNull()
    expect(monthRange("2026-13")).toBeNull()
  })

  it("recognises a whole-month from/to pair", () => {
    expect(monthFromRange("2024-02-01", "2024-02-29")).toBe("2024-02")
    expect(monthFromRange("2024-02-01", "2024-02-28")).toBe("")
    expect(monthFromRange("", "")).toBe("")
  })
})
