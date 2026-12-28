/** @jest-environment node */
// Every Zod `.max(n)` and `.email()` in src must carry its own message (audit
// idea 133, the AUD-9-03 / AUD-9-14 class). Without one Zod's default text
// ("Too big: expected string to have <=255 characters") reaches the user through
// `issues[0].message`. Scans non-test source for `z.<type>()...max(n)` /
// `...email()` chains and fails on any call without a message argument.
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"

const SRC = path.join(process.cwd(), "src")
const SKIP_DIRS = new Set(["__tests__", "__mocks__", "generated"])

/**
 * Collect non-test .ts/.tsx files under `dir`.
 * @param dir directory to scan
 * @returns absolute file paths
 */
function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...sourceFiles(p))
    } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

/**
 * True when the call chain starts at the `z` namespace (`z.string().trim().max(5)`).
 * @param expr receiver expression of the `.max` / `.email` call
 */
function isZodChain(expr: ts.Expression): boolean {
  let n: ts.Expression = expr
  for (;;) {
    if (ts.isCallExpression(n)) n = n.expression
    else if (ts.isPropertyAccessExpression(n)) n = n.expression
    else return ts.isIdentifier(n) && n.text === "z"
  }
}

/**
 * Find `.max(n)` / `.email()` Zod calls that have no message argument.
 * @param file absolute path to scan
 * @returns `path:line` of each offender
 */
function missingMessages(file: string): string[] {
  const text = fs.readFileSync(file, "utf8")
  if (!/\.\s*(max|email)\b/.test(text)) return []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const bad: string[] = []
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && isZodChain(n.expression.expression)) {
      const name = n.expression.name.text
      if ((name === "max" && n.arguments.length < 2) || (name === "email" && n.arguments.length < 1)) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart())
        bad.push(`${path.relative(process.cwd(), file)}:${line + 1} .${name}()`)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return bad
}

/**
 * Parse `code` as a standalone file and report offenders.
 * @param code TS source
 */
function missingIn(code: string): string[] {
  const f = path.join(process.cwd(), "fixture-zod.ts")
  const spy = jest.spyOn(fs, "readFileSync").mockReturnValueOnce(code)
  try {
    return missingMessages(f)
  } finally {
    spy.mockRestore()
  }
}

describe("zod schema messages", () => {
  it("catches calls with whitespace before the parenthesis", () => {
    expect(missingIn('import { z } from "zod"; const s = z.string().max (5)')).toHaveLength(1)
    expect(missingIn('import { z } from "zod"; const s = z.string().email ()')).toHaveLength(1)
    expect(missingIn('import { z } from "zod"; const s = z.string().max(5, "msg")')).toHaveLength(0)
  })

  it("every z...max(n) and z...email() has a schema-level message", () => {
    const bad = sourceFiles(SRC).flatMap(missingMessages)
    expect(bad).toEqual([])
  })
})
