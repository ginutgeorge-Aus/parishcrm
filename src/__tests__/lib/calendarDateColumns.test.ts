/** @jest-environment node */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

// AUD-6-21: calendar dates stored as a full timestamp were only correct while every
// writer stored UTC midnight. These columns move to a plain Postgres DATE.
const COLUMNS: [model: string, column: string][] = [
  ["Transaction", "date"],
  ["PettyCashReceipt", "date"],
  ["PettyCashExpense", "date"],
  ["PettyCashTransfer", "date"],
  ["AccountOpeningBalance", "asOfDate"],
  ["ReconciliationStatement", "statementDate"],
  ["Invoice", "issueDate"],
  ["Invoice", "dueDate"],
]

const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8")
const dir = join(process.cwd(), "prisma", "migrations")
const sql = readdirSync(dir)
  .filter((d) => d.endsWith("_calendar_date_columns"))
  .map((d) => readFileSync(join(dir, d, "migration.sql"), "utf8"))
  .join("\n")
  // Drop `--` comment lines: the header's rollback notes mention ALTER TABLE too.
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n")

/**
 * Body of one `model X { ... }` block from schema.prisma.
 * @param model the Prisma model name
 * @returns the block text, or "" when the model is missing
 */
function modelBlock(model: string): string {
  const m = new RegExp(`^model ${model} \\{([\\s\\S]*?)^\\}`, "m").exec(schema)
  return m?.[1] ?? ""
}

describe("calendar date columns (AUD-6-21)", () => {
  it.each(COLUMNS)("schema declares %s.%s as @db.Date", (model, column) => {
    expect(modelBlock(model)).toMatch(new RegExp(`^\\s+${column}\\s+DateTime\\s+@db\\.Date\\b`, "m"))
  })

  it.each(COLUMNS)("migration converts %s.%s in place to DATE", (model, column) => {
    expect(sql).toContain(`ALTER TABLE "${model}" ALTER COLUMN "${column}" TYPE DATE USING "${column}"::date;`)
  })

  it.each(COLUMNS)("migration pre-checks %s.%s for non-midnight values before converting", (model, column) => {
    const check = `FROM "${model}" WHERE "${column}" <> date_trunc('day', "${column}")`
    expect(sql).toContain(check)
    expect(sql.indexOf(check)).toBeLessThan(sql.indexOf(`ALTER TABLE "${model}" ALTER COLUMN "${column}"`))
  })

  it("aborts with RAISE EXCEPTION, before any ALTER, when a value is not at UTC midnight", () => {
    expect(sql).toMatch(/RAISE EXCEPTION 'AUD-6-21/)
    expect(sql.indexOf("RAISE EXCEPTION")).toBeLessThan(sql.indexOf("ALTER TABLE"))
  })
})
