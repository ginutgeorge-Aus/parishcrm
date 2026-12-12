/** @jest-environment node */
// AUD-7-11: encrypt-* backfills must not blind-overwrite a row edited after it was read.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const dir = join(__dirname, "../../scripts")

describe("encrypt-* backfill scripts use guarded writes", () => {
  const files = readdirSync(dir).filter((f) => /^encrypt-.*\.ts$/.test(f))
  it.each(files)("%s has no unguarded .update({ where: { id } })", (f) => {
    const src = readFileSync(join(dir, f), "utf8")
    expect(src).not.toMatch(/\.update\(/)
  })
  it.each(files)("%s guards every updateMany with more than one predicate (row key plus value read)", (f) => {
    const src = readFileSync(join(dir, f), "utf8")
    for (const m of src.matchAll(/updateMany\(\{\s*where:\s*\{([^}]*)\}/g)) {
      expect(m[1].split(",").length).toBeGreaterThan(1)
    }
  })
  it("the transaction notes backfill guards on the notes value it read", () => {
    expect(readFileSync(join(dir, "encrypt-transaction-notes.ts"), "utf8")).toMatch(/where:\s*\{\s*id:\s*row\.id,\s*notes:\s*row\.notes\s*\}/)
  })
  const hashing = ["rehash-mobile.ts", "backfill-email-hash.ts", "backfill-mobile-hash.ts", "backfill-suburb-hash.ts", "hash-bankref-account.ts"]
  it.each([...files, ...hashing])("%s requires --host (AUD-7-12)", (f) => {
    expect(readFileSync(join(dir, f), "utf8")).toMatch(/await requireHost\(/)
  })
  // The guard must run before the entry point touches the database, not merely appear in the file.
  const DB_CALL = /\.(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count|aggregate|groupBy|create|createMany|update|updateMany|upsert|delete|deleteMany|\$queryRaw|\$executeRaw|\$queryRawUnsafe|\$executeRawUnsafe|\$transaction)\(/
  it.each([...files, ...hashing])("%s calls requireHost before any database call in its entry function (AUD-7-12)", (f) => {
    const src = readFileSync(join(dir, f), "utf8")
    const at = src.indexOf("await requireHost(")
    expect(at).toBeGreaterThan(-1)
    // Entry function = text since the previous top-level closing brace.
    const entryStart = src.lastIndexOf("\n}\n", at)
    expect(src.slice(entryStart === -1 ? 0 : entryStart, at)).not.toMatch(DB_CALL)
  })

  // Execution-level proof: run each script's real entry point with no --host and show it exits 1
  // before a single Prisma model or raw-query call. Only $disconnect (the guard's cleanup) is allowed.
  describe("a run without --host exits before any database call (AUD-7-12)", () => {
    const prevArgv = process.argv
    const prevEnv = { ...process.env }
    const clientPath = require.resolve("../../src/lib/generated/prisma/client")
    let dbCalls: string[]
    let exit: jest.SpyInstance
    let errors: jest.SpyInstance

    beforeEach(() => {
      dbCalls = []
      process.argv = ["node", "script"] // deliberately no --host
      ;(process.env as Record<string, string>).NODE_ENV = "development" // the hash scripts skip their auto-run under "test"
      process.env.DATABASE_URL = "postgresql://u:p@db.example.com:5432/parish"
      process.env.ENCRYPTION_KEY_V1 = Buffer.alloc(32, 3).toString("base64")
      process.env.ENCRYPTION_KEY_ID = "v1"
      // The first exit throws (as a real exit stops the script); the catch handler's own exit is only recorded.
      exit = jest.spyOn(process, "exit").mockImplementationOnce(() => {
        throw new Error("exit")
      }).mockImplementation((() => undefined) as never)
      errors = jest.spyOn(console, "error").mockImplementation(() => {})
      jest.spyOn(console, "log").mockImplementation(() => {})
    })
    afterEach(() => {
      process.argv = prevArgv
      process.env = { ...prevEnv }
      jest.restoreAllMocks()
      jest.resetModules()
    })

    /** Any property other than $disconnect is a database touch: record it and stay inert. */
    function fakeClient(): unknown {
      const record = (path: string): unknown =>
        new Proxy(function () {}, {
          get: (_t, prop) => (prop === "then" ? undefined : record(`${path}.${String(prop)}`)),
          apply: () => {
            dbCalls.push(path)
            return Promise.resolve(undefined)
          },
        })
      return new Proxy({}, {
        get: (_t, prop) => (prop === "$disconnect" ? () => Promise.resolve() : prop === "then" ? undefined : record(String(prop))),
      })
    }

    it.each([...files, ...hashing])("%s", async (f) => {
      jest.doMock("dotenv", () => ({ config: () => ({}) }))
      jest.doMock("@prisma/adapter-pg", () => ({ PrismaPg: class {} }))
      jest.doMock(clientPath, () => ({
        ...jest.requireActual(clientPath),
        PrismaClient: class {
          constructor() {
            return fakeClient() as object
          }
        },
      }))
      jest.isolateModules(() => {
        require(join(dir, f))
      })
      // main() rejects on the first exit; its catch handler then calls exit again.
      for (let i = 0; i < 200 && exit.mock.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 5))
      expect(exit.mock.calls[0]).toEqual([1])
      expect(String(errors.mock.calls[0]?.[0])).toContain("--host")
      expect(dbCalls).toEqual([])
    })
  })
})
