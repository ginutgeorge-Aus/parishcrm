/**
 * Migration safety lint (AUD-7-03 d). Production runs `prisma migrate deploy`
 * before the new revision takes traffic, so the old code keeps serving against
 * the migrated schema for a while and the DB is never auto-rolled-back. New
 * migrations must therefore be expand-only. This flags statements that break
 * old code or lose data: DROP (except `DROP NOT NULL`, which only relaxes, and
 * a foreign key re-added under the same name on the same table), RENAME, a
 * column TYPE change, TRUNCATE, DELETE FROM, `SET NOT NULL` without a
 * `SET DEFAULT` on the same column, and `ADD COLUMN ... NOT NULL` without a
 * DEFAULT (SERIAL and identity columns count as having one).
 *
 * Usage: node scripts/check-migration-safety.ts [--allow] <migration.sql>...
 * Exits 1 on any finding unless `--allow` (the PR carries the
 * `destructive-migration` label), which reports them as warnings only.
 */
import { readFileSync } from "node:fs"

export type Finding = { rule: string; statement: string }

/** A double-quoted identifier, `""` being an escaped quote. */
const QUOTED = String.raw`"(?:[^"]|"")+"`
/** A PostgreSQL identifier: quoted, or bare (letters, digits, `_`, `$`). */
const IDENT_SRC = String.raw`(?:${QUOTED}|[A-Za-z_][\w$]*)`
const IDENT = `(${IDENT_SRC})`

/** Source of a dollar-quote tag (`$$` or `$tag$`); one definition shared by every matcher. */
const TAG_SRC = String.raw`\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$`
/** Sticky matcher for a dollar-quote tag at a given position. */
const DOLLAR_TAG = new RegExp(TAG_SRC, "y")
/** Sticky matcher for a double-quoted identifier at a given position. */
const QUOTED_STICKY = new RegExp(QUOTED, "y")

/**
 * Removes SQL comments and string literals so prose such as `-- DropIndex`
 * headers or `'... rename the extras'` messages never match. One
 * left-to-right pass, so an apostrophe inside a comment (`-- don't`), a quote
 * inside a quoted identifier, or `--` inside a string cannot open a fake token
 * that hides real SQL. Block comments nest, as in PostgreSQL. `E'...'` strings
 * honour backslash escapes (`\'`); plain strings only the doubled `''`. A
 * dollar-quoted body is lexed on its own and bounded by its closing tag, so an
 * apostrophe inside it cannot swallow the SQL that follows (the body is kept,
 * stripped, because `DO $$ ... $$` blocks hold real statements).
 * @param sql raw migration SQL
 * @returns SQL with comments removed and string literals emptied to `''`
 */
export function stripCommentsAndStrings(sql: string): string {
  let out = ""
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    if (sql.startsWith("--", i)) {
      while (i < n && sql[i] !== "\n") i++
      out += " "
    } else if (sql.startsWith("/*", i)) {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql.startsWith("/*", i)) {
          depth++
          i += 2
        } else if (sql.startsWith("*/", i)) {
          depth--
          i += 2
        } else i++
      }
      out += " "
    } else if (c === '"') {
      QUOTED_STICKY.lastIndex = i
      const m = QUOTED_STICKY.exec(sql)
      out += m ? m[0] : c
      i += m ? m[0].length : 1
    } else if (c === "'" || ((c === "e" || c === "E") && sql[i + 1] === "'" && !/[\w$]/.test(sql[i - 1] ?? ""))) {
      const escapes = c !== "'"
      let j = i + (escapes ? 2 : 1)
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") j += 2
          else {
            j++
            break
          }
        } else j += escapes && sql[j] === "\\" ? 2 : 1
      }
      out += "''"
      i = j
    } else if (c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      DOLLAR_TAG.lastIndex = i
      const m = DOLLAR_TAG.exec(sql)
      if (!m) {
        out += c
        i++
        continue
      }
      const tag = m[0]
      const end = sql.indexOf(tag, i + tag.length)
      const body = sql.slice(i + tag.length, end < 0 ? n : end)
      out += tag + stripCommentsAndStrings(body) + (end < 0 ? "" : tag)
      i = end < 0 ? n : end + tag.length
    } else {
      out += c
      i++
    }
  }
  return out
}

/**
 * Splits text on a separator that sits outside double-quoted identifiers.
 * @param text SQL text
 * @param isSeparator given the text from an unquoted position, true when a split happens there
 * @returns the pieces (separator excluded)
 */
function splitOutsideQuotes(text: string, isSeparator: (rest: string) => boolean): string[] {
  const parts: string[] = []
  let start = 0
  let inQuote = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') inQuote = !inQuote // a doubled `""` toggles twice
    else if (!inQuote && isSeparator(text.slice(i))) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

/**
 * Splits SQL into whitespace-normalised statements on `;` outside quoted
 * identifiers. Whitespace inside a quoted identifier is kept verbatim, since
 * `"a  b"` and `"a b"` are different names.
 * @param sql SQL already passed through stripCommentsAndStrings
 * @returns non-empty statements, each on one line
 */
function splitStatements(sql: string): string[] {
  const collapse = new RegExp(`(${QUOTED})|\\s+`, "g")
  return splitOutsideQuotes(sql, (r) => r[0] === ";")
    .map((s) => s.replace(collapse, (m, q) => q ?? " ").trim())
    .filter((s) => s.length > 0)
}

/**
 * Normalises one identifier the way PostgreSQL does: bare names fold to lower
 * case, quoted names keep their case (`""` unescaped).
 * @param ident bare or quoted identifier
 * @returns the canonical name
 */
function canon(ident: string): string {
  return ident.startsWith('"') ? ident.slice(1, -1).replace(/""/g, '"') : ident.toLowerCase()
}

/**
 * Replaces quoted identifiers with `""` so a name like `"drop it"` or
 * `"default"` is never mistaken for a keyword.
 * @param text SQL fragment
 * @returns the fragment with every quoted identifier blanked
 */
function blankQuoted(text: string): string {
  return text.replace(new RegExp(QUOTED, "g"), '""')
}

type AlterTable = { table: string; clauses: string[] }

/**
 * Parses an `ALTER TABLE [IF EXISTS] [ONLY] <name> <clause>, <clause>...`
 * statement (an optional `*` inheritance marker after the name is skipped),
 * also when it sits inside a `DO $$ ... $$` block fragment.
 * @param statement one normalised statement
 * @returns the canonical table name and its clauses, or null for any other statement
 */
function parseAlterTable(statement: string): AlterTable | null {
  const m = new RegExp(String.raw`(?:^|${TAG_SRC}\s*(?:BEGIN\s+)?|\b(?:BEGIN|THEN|ELSE)\s+)ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${IDENT_SRC}(?:\.${IDENT_SRC})?)(?:\s*\*)?\s*(.*)$`, "is").exec(statement)
  if (!m) return null
  const table = m[1]
    .split(new RegExp(String.raw`\.(?=${IDENT_SRC}$)`))
    .map(canon)
    .join(".")
  const clauses = splitOutsideQuotes(m[2], (r) => /^,\s*(?:ADD|ALTER|DROP|RENAME|VALIDATE)\b/i.test(r)).map((c) => c.trim())
  return { table, clauses }
}

type ConstraintEvent = { id: string; type: "add" | "drop"; key: string }

/**
 * Marks which statements hold code that may not run, so an `ADD CONSTRAINT`
 * there cannot be trusted to restore a drop. Any dollar-quoted body other than
 * `DO` (a function body, which only runs when called) is wholly conditional.
 * Inside a `DO` body only the top level of the outermost `BEGIN` block, before
 * any `RETURN`/`EXIT` and outside an `EXCEPTION` handler, is unconditional;
 * `IF`, `CASE`, loops and nested blocks all count as conditional. Statements
 * are split on `;`, so a block spans several consecutive fragments.
 * @param statements normalised statements
 * @returns one flag per statement, true when it is conditional
 */
function conditionalStatements(statements: string[]): boolean[] {
  const tokens = new RegExp(
    String.raw`(?<![\w$])(BEGIN|CASE|LOOP|RETURN|EXIT|EXCEPTION\s+WHEN|END(?:\s+(?:IF|CASE|LOOP)(?![\w$]))?|IF(?!\s+(?:NOT\s+)?EXISTS\b(?!\s*\()))(?![\w$])`,
    "gi",
  )
  let tag: string | null = null
  let isDo = false
  let stack: { handler: boolean; loop: boolean }[] = []
  let returned = false
  return statements.map((statement) => {
    const probe = blankQuoted(statement)
    let body = probe
    if (tag === null) {
      const open = new RegExp(String.raw`(?<![\w$])${TAG_SRC}`).exec(probe)
      if (!open) return false
      isDo = /^DO\b[^$]*$/i.test(probe.slice(0, open.index))
      tag = open[0]
      stack = []
      returned = false
      body = probe.slice(open.index + tag.length)
    }
    const close = body.indexOf(tag)
    const inside = close < 0 ? body : body.slice(0, close)
    if (close >= 0) tag = null
    if (!isDo) return true
    for (const m of inside.matchAll(tokens)) {
      const t = m[1].toUpperCase()
      if (t === "RETURN") returned = true
      else if (t === "EXIT") {
        // A bare EXIT/EXIT WHEN leaves only its loop: the frame is already conditional and
        // pops at END LOOP. EXIT <label> can leave an outer block, so stay conservative.
        const next = /^\s*([A-Za-z_][\w$]*)/.exec(inside.slice(m.index + 4))?.[1]
        if (next !== undefined && next.toUpperCase() !== "WHEN") returned = true
        else if (!stack.some((f) => f.loop)) returned = true
      }
      else if (t.startsWith("EXCEPTION")) {
        if (stack.length > 0) stack[stack.length - 1].handler = true
      } else if (t.startsWith("END")) stack.pop()
      else stack.push({ handler: false, loop: t === "LOOP" }) // BEGIN, IF, CASE, LOOP
    }
    return returned || stack.length > 1 || (stack.length === 1 && stack[0].handler)
  })
}

/**
 * Builds a collision-free `table + constraint name` key.
 * @param table canonical table name
 * @param name canonical constraint name
 * @returns a key unique per pair, even if either contains `|`
 */
function constraintKey(table: string, name: string): string {
  return JSON.stringify([table, name])
}

/**
 * Lists, in file order, every unconditional foreign key added and every
 * constraint dropped. An add inside a conditional DO-block branch is skipped:
 * it may not run, so it cannot be relied on to restore a drop.
 * @param alters parsed ALTER TABLE statements (null for other statements)
 * @param conditional conditionalStatements output
 * @returns events with a stable `statement:clause` id
 */
function constraintEvents(alters: (AlterTable | null)[], conditional: boolean[]): ConstraintEvent[] {
  const events: ConstraintEvent[] = []
  alters.forEach((alter, si) => {
    alter?.clauses.forEach((c, ci) => {
      const add = new RegExp(String.raw`^ADD CONSTRAINT ${IDENT} FOREIGN KEY\b`, "i").exec(c)
      if (add && !conditional[si]) events.push({ id: `${si}:${ci}`, type: "add", key: constraintKey(alter.table, canon(add[1])) })
      const drop = new RegExp(String.raw`^DROP CONSTRAINT (?:IF EXISTS )?${IDENT}`, "i").exec(c)
      if (drop) events.push({ id: `${si}:${ci}`, type: "drop", key: constraintKey(alter.table, canon(drop[1])) })
    })
  })
  return events
}

/**
 * Ids of constraint drops that a later foreign-key add of the same name
 * restores, so they read as a re-definition rather than a loss. A drop with no
 * add after it (even if an earlier add exists) is not exempt.
 * @param events constraintEvents output, in file order
 * @returns the exempt `statement:clause` ids
 */
function restoredDrops(events: ConstraintEvent[]): Set<string> {
  const exempt = new Set<string>()
  events.forEach((e, i) => {
    if (e.type === "drop" && events.slice(i + 1).some((l) => l.type === "add" && l.key === e.key)) exempt.add(e.id)
  })
  return exempt
}

/**
 * Lists the expand-only violations in one ALTER TABLE statement.
 * @param alter parsed statement
 * @param si statement index in the file
 * @param exempt restoredDrops ids
 * @returns the rule names broken, in clause order
 */
function alterTableRules(alter: AlterTable, si: number, exempt: Set<string>): string[] {
  const rules: string[] = []
  const defaults = new Set<string>()
  for (const c of alter.clauses) {
    const m = new RegExp(String.raw`^ALTER (?:COLUMN )?${IDENT} SET DEFAULT\b`, "i").exec(c)
    if (m) defaults.add(canon(m[1]))
  }
  alter.clauses.forEach((c, ci) => {
    const bare = blankQuoted(c)
    if (/^DROP CONSTRAINT\b/i.test(c)) {
      if (!exempt.has(`${si}:${ci}`)) rules.push("DROP")
    } else if (/\bDROP\s+(?!NOT\s+NULL\b)/i.test(bare)) {
      rules.push("DROP")
    }
    if (/\bRENAME\b/i.test(bare)) rules.push("RENAME")
    if (new RegExp(String.raw`^ALTER (?:COLUMN )?${IDENT} (?:SET DATA )?TYPE\b`, "i").test(c)) rules.push("column TYPE change")
    const setNotNull = new RegExp(String.raw`^ALTER (?:COLUMN )?${IDENT} SET NOT NULL\b`, "i").exec(c)
    if (setNotNull && !defaults.has(canon(setNotNull[1]))) rules.push("SET NOT NULL without DEFAULT")
    const add = new RegExp(String.raw`^ADD (?:COLUMN )?(?:IF NOT EXISTS )?${IDENT} (.*)$`, "is").exec(c)
    const isAddColumn = add && !/^ADD (?:CONSTRAINT|CHECK|UNIQUE|PRIMARY|FOREIGN|EXCLUDE)\b/i.test(c)
    if (isAddColumn) {
      // Judge only the type and constraints after the column name, quoted names blanked.
      const rest = blankQuoted(add[2])
      const hasImplicitDefault = /\b(?:DEFAULT|(?:SMALL|BIG)?SERIAL|GENERATED)\b/i.test(rest)
      if (/\bNOT NULL\b/i.test(rest) && !hasImplicitDefault) rules.push("ADD COLUMN NOT NULL without DEFAULT")
    }
  })
  return [...new Set(rules)]
}

/**
 * Lists the expand-only violations in one migration file's SQL.
 * @param sql raw migration SQL
 * @returns one finding per violating statement and rule
 */
export function findDestructiveStatements(sql: string): Finding[] {
  const statements = splitStatements(stripCommentsAndStrings(sql))
  const alters = statements.map(parseAlterTable)
  const exempt = restoredDrops(constraintEvents(alters, conditionalStatements(statements)))
  const findings: Finding[] = []
  statements.forEach((statement, si) => {
    const alter = alters[si]
    const rules: string[] = []
    if (alter) {
      rules.push(...alterTableRules(alter, si, exempt))
    } else {
      // Anywhere in the statement, so DROP/DELETE inside a DO $$ ... $$ block still counts.
      const bare = blankQuoted(statement)
      if (/\bDROP\s+(?!NOT\s+NULL\b)/i.test(bare)) rules.push("DROP")
      if (/\bRENAME\b/i.test(bare)) rules.push("RENAME")
      if (/\bTRUNCATE\b/i.test(bare)) rules.push("TRUNCATE")
      if (/\bDELETE\s+FROM\b/i.test(bare)) rules.push("DELETE")
    }
    for (const rule of rules) findings.push({ rule, statement })
  })
  return findings
}

/**
 * CLI entry: lints each file given on the command line.
 * @param argv arguments after the script path
 * @returns process exit code (1 when a finding blocks)
 */
export function run(argv: string[]): number {
  const allow = argv.includes("--allow")
  const files = argv.filter((a) => a !== "--allow")
  let total = 0
  for (const file of files) {
    for (const f of findDestructiveStatements(readFileSync(file, "utf8"))) {
      total++
      const level = allow ? "warning" : "error"
      console.log(`::${level} file=${file}::${f.rule}: ${f.statement}`)
    }
  }
  if (total === 0) {
    console.log(`Checked ${files.length} new or edited migration file(s): expand-only.`)
    return 0
  }
  if (allow) {
    console.log(`${total} destructive statement(s) allowed by the destructive-migration label.`)
    return 0
  }
  console.log(
    `${total} destructive statement(s). Make the migration expand-only (add, backfill, switch code, drop in a later release), ` +
      "or add the destructive-migration label once a reviewer has checked the deploy order and backup.",
  )
  return 1
}

if (process.env.NODE_ENV !== "test") {
  process.exitCode = run(process.argv.slice(2))
}
