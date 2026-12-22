/** @jest-environment node */
// AUD-7-12: wrong-database guard prints host/dbname and honours an optional --host expectation.
import { applyFlags, backfillWhere, dbHost, dbTarget, requireConfirmation, requireHost } from "../../../scripts/lib/script-helpers"

describe("script-helpers wrong-database guard", () => {
  const prevArgv = process.argv
  const prevUrl = process.env.DATABASE_URL
  beforeEach(() => {
    process.env.DATABASE_URL = "postgresql://u:p@db.example.com:5432/parish"
    jest.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    process.argv = prevArgv
    process.env.DATABASE_URL = prevUrl
    jest.restoreAllMocks()
  })

  it("dbTarget shows host and database name but no credentials", () => {
    expect(dbTarget("postgresql://u:secret@db.example.com:5432/parish")).toBe("db.example.com:5432/parish")
  })

  it("dbHost uses the ?host= / ?port= override the driver would connect to", () => {
    expect(dbHost("postgresql://u:p@a.example.com:5432/d")).toBe("a.example.com:5432")
    expect(dbHost("postgresql://u:p@a.example.com:5432/d?host=b.example.com&port=6543")).toBe("b.example.com:6543")
  })

  // Expected values are what pg-connection-string resolves (last repeat wins; an empty winner is
  // falsy and falls back to the URL authority), so the guard approves only what pg connects to.
  it.each([
    ["an explicitly empty final ?host= falls back to the authority", "postgresql://u:p@a.example.com:5432/d?host=good.example.com&host=", "a.example.com:5432"],
    ["an empty ?port= falls back to the authority port", "postgresql://u:p@a.example.com:5432/d?port=", "a.example.com:5432"],
    ["an empty final ?port= ignores an earlier repeat", "postgresql://u:p@a.example.com:5432/d?port=7&port=", "a.example.com:5432"],
    ["an empty first ?port= does not mask a later one", "postgresql://u:p@a.example.com:5432/d?port=&port=7", "a.example.com:7"],
    ["a ?host= with no authority host", "postgresql:///d?host=x.example.com", "x.example.com"],
    ["an IPv6 authority host keeps its brackets", "postgresql://u:p@[::1]:5432/d", "[::1]:5432"],
    ["a bracketed IPv6 ?host= is not double-bracketed", "postgresql://u:p@a.example.com:5432/d?host=[::1]", "[::1]:5432"],
    ["an unbracketed IPv6 ?host= gets brackets", "postgresql://u:p@a.example.com:5432/d?host=::1", "[::1]:5432"],
    ["a percent-encoded authority host is decoded", "postgresql://u:p@a%2eexample.com:5432/d", "a.example.com:5432"],
  ])("dbHost: %s", (_n, url, expected) => {
    expect(dbHost(url)).toBe(expected)
  })

  it("dbTarget falls back safely on an unparseable URL", () => {
    expect(dbTarget(undefined)).toBe("(unparseable DATABASE_URL)")
  })

  it("exits 1 when --host does not match the target host", async () => {
    process.argv = ["node", "x", "--apply", "--yes", "--host", "other.example.com:5432"]
    const exit = jest.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit") }) as never)
    await expect(requireConfirmation(true, true, async () => {})).rejects.toThrow("exit")
    expect(exit).toHaveBeenCalledWith(1)
  })

  it("passes when --host matches, and when --host is omitted", async () => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit") }) as never)
    process.argv = ["node", "x", "--apply", "--yes", "--host", "db.example.com:5432"]
    await requireConfirmation(true, true, async () => {})
    process.argv = ["node", "x", "--apply", "--yes"]
    await requireConfirmation(true, true, async () => {})
    expect(exit).not.toHaveBeenCalled()
  })
})

describe("requireHost (mandatory --host)", () => {
  const prevArgv = process.argv
  const prevUrl = process.env.DATABASE_URL
  const prevPgPort = process.env.PGPORT
  let exit: jest.SpyInstance
  let err: jest.SpyInstance
  beforeEach(() => {
    delete process.env.PGPORT // an inherited PGPORT must not change the 5432 default under test
    process.env.DATABASE_URL = "postgresql://u:p@db.example.com:5432/parish"
    err = jest.spyOn(console, "error").mockImplementation(() => {})
    exit = jest.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit") }) as never)
  })
  afterEach(() => {
    process.argv = prevArgv
    process.env.DATABASE_URL = prevUrl
    jest.restoreAllMocks()
  })

  it.each([
    ["missing, dry run", ["node", "x"]],
    ["missing, apply", ["node", "x", "--apply", "--yes"]],
    ["flag with no value", ["node", "x", "--host"]],
    ["flag followed by another flag", ["node", "x", "--host", "--apply"]],
  ])("exits 1 when --host is %s", async (_n, argv) => {
    process.argv = argv
    const disconnect = jest.fn(async () => {})
    await expect(requireHost(disconnect)).rejects.toThrow("exit")
    expect(exit).toHaveBeenCalledWith(1)
    expect(disconnect).toHaveBeenCalled()
    expect(String(err.mock.calls[0][0])).toContain("--host")
  })

  it("exits 1 when --host does not match, even on a dry run", async () => {
    process.argv = ["node", "x", "--host", "other.example.com:5432"]
    await expect(requireHost(async () => {})).rejects.toThrow("exit")
    expect(exit).toHaveBeenCalledWith(1)
    expect(String(err.mock.calls[0][0])).toContain("does not match")
  })

  it.each([
    ["unset", undefined],
    ["unparseable", "not a url"],
  ])("refuses to run when DATABASE_URL is %s, even if --host echoes the placeholder", async (_n, url) => {
    if (url === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = url
    process.argv = ["node", "x", "--host", "(unparseable DATABASE_URL)"]
    await expect(requireHost(async () => {})).rejects.toThrow("exit")
    expect(exit).toHaveBeenCalledWith(1)
    expect(String(err.mock.calls[0][0])).toContain("missing or unparseable")
  })

  it.each([
    ["host:5432 when the URL omits the port", "postgresql://u:p@db.example.com/parish", "db.example.com:5432"],
    ["bare host when the URL omits the port", "postgresql://u:p@db.example.com/parish", "db.example.com"],
    ["bare host when the URL says 5432", "postgresql://u:p@db.example.com:5432/parish", "db.example.com"],
  ])("accepts %s", async (_n, url, host) => {
    process.env.DATABASE_URL = url
    process.argv = ["node", "x", "--host", host]
    await requireHost(async () => {})
    expect(exit).not.toHaveBeenCalled()
  })

  it("still rejects a different port when the URL omits its own", async () => {
    process.env.DATABASE_URL = "postgresql://u:p@db.example.com/parish"
    process.argv = ["node", "x", "--host", "db.example.com:6543"]
    await expect(requireHost(async () => {})).rejects.toThrow("exit")
  })

  it.each([
    ["no hostname", "postgresql:///parish", ":5432"],
    ["no hostname, bare pin", "postgresql:///parish", "x"],
  ])("refuses a DATABASE_URL with %s", async (_n, url, host) => {
    process.env.DATABASE_URL = url
    process.argv = ["node", "x", "--host", host]
    await expect(requireHost(async () => {})).rejects.toThrow("exit")
    expect(String(err.mock.calls[0][0])).toContain("no host")
  })

  it("accepts a numeric hostname (not an empty host)", async () => {
    process.env.DATABASE_URL = "postgresql://u:p@2130706433/parish"
    process.argv = ["node", "x", "--host", "2130706433:5432"]
    await requireHost(async () => {})
    expect(exit).not.toHaveBeenCalled()
  })

  it("pins the LAST repeated ?host= value, as the pg driver connects there", async () => {
    process.env.DATABASE_URL = "postgresql://u:p@db.example.com:5432/d?host=good.example.com&host=bad.example.com"
    process.argv = ["node", "x", "--host", "good.example.com:5432"]
    await expect(requireHost(async () => {})).rejects.toThrow("exit")
    process.argv = ["node", "x", "--host", "bad.example.com:5432"]
    await requireHost(async () => {})
    expect(exit).toHaveBeenCalledTimes(1)
  })

  describe("PGPORT fallback for a portless URL", () => {
    const prevPort = process.env.PGPORT
    beforeEach(() => {
      process.env.DATABASE_URL = "postgresql://u:p@db.example.com/parish"
      process.env.PGPORT = "5433"
    })
    afterEach(() => {
      if (prevPort === undefined) delete process.env.PGPORT
      else process.env.PGPORT = prevPort
    })
    it("rejects a pin naming 5432 when the driver would use PGPORT", async () => {
      process.argv = ["node", "x", "--host", "db.example.com:5432"]
      await expect(requireHost(async () => {})).rejects.toThrow("exit")
    })
    it("accepts a pin naming the PGPORT port", async () => {
      process.argv = ["node", "x", "--host", "db.example.com:5433"]
      await requireHost(async () => {})
      expect(exit).not.toHaveBeenCalled()
    })
  })

  it("applyFlags prints the host the guard expects", () => {
    expect(applyFlags()).toBe("--host db.example.com:5432 --apply --yes")
  })

  it("passes when --host equals the DATABASE_URL host:port", async () => {
    process.argv = ["node", "x", "--host", "db.example.com:5432"]
    await requireHost(async () => {})
    expect(exit).not.toHaveBeenCalled()
  })
})

describe("backfillWhere", () => {
  it("adds the not-null filter for nullable columns", () => {
    expect(backfillWhere(5, "reviewNote", true)).toEqual({ id: { gt: 5 }, reviewNote: { not: null } })
  })
  it("omits the not-null filter for required columns (GroupMessage.body)", () => {
    expect(backfillWhere(0, "body", false)).toEqual({ id: { gt: 0 } })
  })
})
