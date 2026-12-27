/** @jest-environment node */
// Key-rotation coverage guard. The recurring defect
// is a field encrypted on write but forgotten in rotate-encryption-key.ts's
// FIELDS map — silently left on the old key id and undecryptable once that key
// is retired. The FIELDS-vs-CANONICAL test in rotate-encryption-key.test.ts
// catches drift between two hand-maintained lists, but neither list is derived
// from the actual write sites, so a brand-new `encrypt(...)` call site can be
// added without either turning red.
//
// This test closes that gap: it scans every encrypt() write target out of the
// source tree and asserts each one is covered by the rotation FIELDS map (or an
// explicit allowlist). Add a new encrypted field without updating FIELDS → this
// fails CI.
//
// Model-qualified where possible: when the write sits inside a Prisma write call
// (`x.<model>.create/update/upsert/...({ ... })`), it must be in FIELDS[model],
// and a blob write (encryptBytes / Buffer.from(encrypt(...))) must also be in
// BLOB_FIELDS[model]. Otherwise a new model writing a reused field name (e.g.
// `data: encryptBytes(x)`, already rotated for transactionAttachment) would pass
// while its rows are never re-keyed. Writes built in a separate object, a
// generic helper (person.ts::encryptPersonFields, familyFields.ts) or a nested
// relation write (`attendees: { create: ... }`) show no model at the call site,
// so those fall back to field-name granularity: covered if ANY model rotates that
// name.

import * as fs from "fs"
import * as path from "path"
import ts from "typescript"

const SRC = path.join(__dirname, "../..")

// Write targets encrypted at rest but NOT in FIELDS by design, as bare field
// names (unresolved sites) or `model.field` (resolved sites). Empty for now.
const ALLOWLIST = new Set<string>()

/**
 * Lists non-test TS/TSX source files under `dir`, skipping generated code and
 * the crypto modules (they define encrypt/decrypt, no field write sites).
 * @param dir - directory to walk
 */
function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "generated" || entry.name === "__tests__") continue
      out.push(...walk(full))
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      if (/crypto(Core)?\.ts$/.test(entry.name)) continue
      out.push(full)
    }
  }
  return out
}

// The scanner walks the TypeScript AST, so comments, strings, templates and arbitrarily nested
// parens/brackets can never confuse it. A write is an object-literal key whose value calls
// encrypt/encryptBytes/encryptOrNull (directly or inside a conditional/call/wrapper, but not inside a
// nested object literal or block, which have their own keys), or a property assignment
// `x.foo = <same value expressions>` (e.g. `x.foo = ok ? encrypt(...) : null`, optionally wrapped in `Buffer.from(`).
// Not seen: keys assigned in a loop (`d[k] = encrypt(...)`, familyUpdate.ts / person.ts helpers), whose
// fields are pinned by CANONICAL in rotate-encryption-key.test.ts instead.
const ENCRYPT_FNS = new Set(["encrypt", "encryptBytes", "encryptOrNull"])
// A Prisma delegate write method, e.g. the `create` of `prisma.waitlist.create(`.
const WRITE_METHODS = new Set(["create", "createMany", "update", "updateMany", "upsert"])
// A nested relation write (`attendees: { create: ... }`): rows there belong to the related model, not the call's.
const NESTED_KEYS = new Set(["create", "createMany", "connectOrCreate", "upsert", "update", "updateMany"])
// Operators that pass an operand through as the expression's value (`a ?? { ... }`).
const LOGICAL_OPS = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken])
// Prisma delegate names (camelCase model names), so a `.cache.update(` helper call is never taken for a model.
const MODELS = new Set(
  [...fs.readFileSync(path.join(__dirname, "../../../prisma/schema.prisma"), "utf8").matchAll(/^model\s+(\w+)/gm)]
    .map((m) => m[1][0].toLowerCase() + m[1].slice(1)),
)

type WriteSite = { model: string | null; field: string; blob: boolean; where: string }

/**
 * Name of a property key node when it is a plain identifier or string literal.
 * @param name - property name node
 */
function keyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null
}

/**
 * The called function's name: the identifier of a bare call, or the property of a member call such as
 * `crypto.encrypt(`.
 * @param callee - the call's expression
 */
function calleeName(callee: ts.Expression): string {
  if (ts.isIdentifier(callee)) return callee.text
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : ""
}

/**
 * Whether `callee` is exactly `Buffer.from`, checked structurally rather than by source text.
 * @param callee - the call's expression
 */
function isBufferFrom(callee: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Buffer" &&
    callee.name.text === "from"
  )
}

/**
 * Whether `call` is a `Buffer.from(` wrapper whose first argument holds an encrypt call.
 * @param call - candidate call expression
 */
function bufferWrapsEncrypt(call: ts.CallExpression): boolean {
  const arg = call.arguments[0]
  return isBufferFrom(call.expression) && arg !== undefined && findEncrypt(arg) !== null
}

/**
 * The encrypt call `node` itself is: encrypt/encryptBytes/encryptOrNull (bare or as a member call), or a
 * `Buffer.from(` wrapper of one.
 * @param node - expression to test
 */
function encryptCall(node: ts.Node): { blob: boolean } | null {
  if (!ts.isCallExpression(node)) return null
  const name = calleeName(node.expression)
  if (ENCRYPT_FNS.has(name)) return { blob: name === "encryptBytes" }
  return bufferWrapsEncrypt(node) ? { blob: true } : null
}

/**
 * The encrypt call a value expression reduces to, searching through conditionals, wrappers (parens,
 * `as`, `!`) and call arguments but not into nested object literals or blocks. `blob` is set for
 * encryptBytes or a `Buffer.from(` wrapper.
 * @param node - value expression
 */
function findEncrypt(node: ts.Node): { blob: boolean } | null {
  const hit = encryptCall(node)
  if (hit) return hit
  if (ts.isObjectLiteralExpression(node) || ts.isBlock(node)) return null
  return ts.forEachChild(node, findEncrypt) ?? null
}

/**
 * Whether `node` is a wrapper expression that does not change its operand's value: parentheses, `as`,
 * `satisfies`, `<T>x` or non-null (`!`).
 * @param node - node to test
 */
function isWrapper(node: ts.Node): node is ts.Expression & { expression: ts.Expression } {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  )
}

/**
 * Strips parentheses, `as`, `satisfies`, `<T>x` and non-null (`!`) wrappers from an expression.
 * @param expr - expression to unwrap
 */
function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (isWrapper(cur)) cur = cur.expression
  return cur
}

/**
 * Whether `cur` passes its value straight up to `parent`: a wrapper, either branch of a conditional (not
 * its condition), or an operand of `??` / `||` / `&&`.
 * @param cur - the child node
 * @param parent - its parent node
 */
function isValueHop(cur: ts.Node, parent: ts.Node): boolean {
  if (ts.isConditionalExpression(parent)) return cur !== parent.condition
  if (ts.isBinaryExpression(parent)) return LOGICAL_OPS.has(parent.operatorToken.kind)
  return isWrapper(parent)
}

/**
 * Whether the object literal `obj` is the value of a property (`key: { ... }`), looking through
 * conditionals, logical operators and wrappers (`key: cond ? { ... } : undefined`).
 * @param obj - object literal node
 */
function isPropertyValue(obj: ts.ObjectLiteralExpression): boolean {
  let cur: ts.Node = obj
  while (cur.parent && isValueHop(cur, cur.parent)) cur = cur.parent
  return cur.parent !== undefined && ts.isPropertyAssignment(cur.parent)
}

/**
 * Whether `node` sits inside a nested relation write (`attendees: { create: ... }`) of the object literal `obj`.
 * @param obj - object literal on the path from `node` upwards
 * @param node - the write's key node
 */
function inNestedWrite(obj: ts.ObjectLiteralExpression, node: ts.Node): boolean {
  return obj.properties.some(
    (prop) =>
      ts.isPropertyAssignment(prop) && NESTED_KEYS.has(keyName(prop.name) ?? "") && prop.pos <= node.pos && node.end <= prop.end,
  )
}

/**
 * The object and member name of `obj.name` or `obj["name"]` (after unwrapping), else null.
 * @param expr - candidate member access
 */
function splitMember(expr: ts.Expression): { object: ts.Expression; name: string } | null {
  const e = unwrap(expr)
  if (ts.isPropertyAccessExpression(e)) return { object: e.expression, name: e.name.text }
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
    return { object: e.expression, name: e.argumentExpression.text }
  }
  return null
}

/**
 * The model a declaration initializer names (`prisma.family`, `tx["family"]`), or null when it is not a model delegate.
 * @param init - variable initializer
 */
function declModel(init: ts.Expression): string | null {
  const member = splitMember(init)
  return member && MODELS.has(member.name) ? member.name : null
}

/**
 * Whether a binding name (identifier or destructuring pattern) declares `name`.
 * @param binding - declared name node
 * @param name - identifier text to look for
 */
function bindsName(binding: ts.Node | undefined, name: string): boolean {
  if (!binding) return false
  if (ts.isIdentifier(binding)) return binding.text === name
  if (!ts.isObjectBindingPattern(binding) && !ts.isArrayBindingPattern(binding)) return false
  return (binding.elements as ts.NodeArray<ts.Node>).some((el) => ts.isBindingElement(el) && bindsName(el.name, name))
}

/**
 * Declarations made directly by a statement list: variables, functions and classes.
 * @param statements - statements of one block
 */
function statementDecls(statements: readonly ts.Statement[]): ts.NamedDeclaration[] {
  return statements.flatMap((st): ts.NamedDeclaration[] => {
    if (ts.isVariableStatement(st)) return [...st.declarationList.declarations]
    return ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) ? [st] : []
  })
}

/**
 * Whether `node` holds a plain statement list that scopes its declarations.
 * @param node - candidate scope
 */
function isStatementScope(node: ts.Node): node is ts.Block | ts.SourceFile | ts.ModuleBlock {
  return ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)
}

/**
 * Declarations a `for` head or `catch` clause introduces.
 * @param scope - candidate scope
 */
function headDecls(scope: ts.Node): ts.NamedDeclaration[] {
  if (ts.isCatchClause(scope)) return scope.variableDeclaration ? [scope.variableDeclaration] : []
  const init = ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope) ? scope.initializer : undefined
  return init && ts.isVariableDeclarationList(init) ? [...init.declarations] : []
}

/**
 * Names declared directly in `scope` (parameters, block-level declarations, loop or catch bindings).
 * @param scope - any ancestor node
 */
function scopeDecls(scope: ts.Node): ts.NamedDeclaration[] {
  if (ts.isFunctionLike(scope)) return [...scope.parameters]
  if (isStatementScope(scope)) return statementDecls(scope.statements)
  if (ts.isCaseBlock(scope)) return statementDecls(scope.clauses.flatMap((c) => [...c.statements]))
  return headDecls(scope)
}

/**
 * The nearest enclosing declaration of the identifier `id`, following lexical scoping.
 * @param id - identifier use
 */
function findDeclaration(id: ts.Identifier): ts.NamedDeclaration | undefined {
  for (let cur: ts.Node | undefined = id.parent; cur; cur = cur.parent) {
    const found = scopeDecls(cur).find((d) => bindsName(d.name, id.text))
    if (found) return found
  }
  return undefined
}

/**
 * The model a `const` alias declaration names (`const d = prisma.family`), or null for anything else
 * (parameters, `let`/`var`, which can be reassigned, destructuring, non-model initializers).
 * @param decl - the identifier's nearest declaration, if any
 */
function aliasModel(decl: ts.NamedDeclaration | undefined): string | null {
  if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || !decl.initializer) return null
  return ts.isVariableDeclarationList(decl.parent) && decl.parent.flags & ts.NodeFlags.Const ? declModel(decl.initializer) : null
}

/**
 * The delegate an expression resolves to: a model name, or null when it is not a model delegate. An
 * identifier resolves only through its nearest lexical `const` alias; a parameter, shadowing name,
 * reassignable binding or undeclared name is unresolved (null).
 * @param expr - the object of a write call, e.g. `prisma.family` or `d`
 */
function delegateOf(expr: ts.Expression): string | null {
  const e = unwrap(expr)
  if (ts.isIdentifier(e)) return aliasModel(findDeclaration(e))
  const member = splitMember(e)
  return member && MODELS.has(member.name) ? member.name : null
}

/**
 * The Prisma model a write-shaped call (`<delegate>.<write>(`) targets: its delegate (property access,
 * element access or a lexically-scoped `const` alias) when that is a model, else null (an unresolved delegate
 * is a boundary, never the outer call's model). Returns undefined when the call isn't write-shaped at all.
 * @param call - candidate call expression
 */
function writeCallModel(call: ts.CallExpression): string | null | undefined {
  const callee = splitMember(call.expression)
  if (!callee || !WRITE_METHODS.has(callee.name)) return undefined
  return delegateOf(callee.object)
}

/**
 * Whether `cur` is a relation-value object literal on the path to `node` that holds `node` in a nested write.
 * @param cur - node on the path upwards
 * @param node - the write's key node
 */
function inRelationWrite(cur: ts.Node, node: ts.Node): boolean {
  return ts.isObjectLiteralExpression(cur) && isPropertyValue(cur) && inNestedWrite(cur, node)
}

/**
 * The model of the write-shaped call that `cur` is an argument of (null when its delegate isn't a model),
 * or undefined when `cur` isn't such an argument.
 * @param cur - node on the path upwards
 */
function callArgModel(cur: ts.Node): string | null | undefined {
  const parent = cur.parent
  return ts.isCallExpression(parent) && cur !== parent.expression ? writeCallModel(parent) : undefined
}

/**
 * Model of the innermost write-shaped call whose arguments enclose `node`, or null when the write
 * isn't inside one, that call's delegate isn't a Prisma model (it never falls through to an outer
 * call), or it sits inside a nested relation write (its model isn't the call's, and the relation
 * name isn't a model name). A sibling key after a closed nested write still resolves to the call's model.
 * @param node - the write's key node
 */
function modelOf(node: ts.Node): string | null {
  for (let cur: ts.Node = node; cur.parent; cur = cur.parent) {
    if (inRelationWrite(cur, node)) return null
    const model = callArgModel(cur)
    if (model !== undefined) return model
  }
  return null
}

/**
 * The write site of an object-literal property `field: encrypt(...)`, if it is one.
 * @param node - property assignment
 * @param where - label for the file
 */
function propertySite(node: ts.PropertyAssignment, where: string): WriteSite | null {
  const field = keyName(node.name)
  const enc = field && findEncrypt(node.initializer)
  return field && enc ? { model: modelOf(node), field, blob: enc.blob, where } : null
}

/**
 * The write site of an assignment `x.field = encrypt(...)`, if it is one.
 * @param node - binary expression
 * @param where - label for the file
 */
function assignmentSite(node: ts.BinaryExpression, where: string): WriteSite | null {
  if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(node.left)) return null
  const enc = findEncrypt(node.right)
  return enc ? { model: modelOf(node), field: node.left.name.text, blob: enc.blob, where } : null
}

/**
 * The write site `node` is, if it is an encrypted property assignment or `x.foo = encrypt(...)`.
 * @param node - any AST node
 * @param where - label for the file
 */
function siteOf(node: ts.Node, where: string): WriteSite | null {
  if (ts.isPropertyAssignment(node)) return propertySite(node, where)
  return ts.isBinaryExpression(node) ? assignmentSite(node, where) : null
}

/**
 * Every encrypt() write target in `text`, with its model when the call site shows it.
 * @param text - file source
 * @param where - label for the file, used in failure messages
 */
export function findWriteSites(text: string, where = "<inline>"): WriteSite[] {
  const kind = where.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(where, text, ts.ScriptTarget.Latest, true, kind)
  // The parser recovers from syntax errors without throwing; a file it can't parse would lose its write
  // sites and the guard would pass vacuously, so fail loudly instead. (`parseDiagnostics` is internal API.)
  const diagnostics = (sf as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics
  if (diagnostics.length) {
    throw new Error(`${where}: parse error: ${ts.flattenDiagnosticMessageText(diagnostics[0].messageText, "\n")}`)
  }
  const sites: WriteSite[] = []
  const visit = (node: ts.Node): void => {
    const site = siteOf(node, where)
    if (site) sites.push(site)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
}

/**
 * Every encrypt() write target in `src`, with its model when the call site shows it.
 */
function encryptedWriteSites(): WriteSite[] {
  return walk(SRC).flatMap((file) => findWriteSites(fs.readFileSync(file, "utf8"), path.relative(SRC, file)))
}

// Fixture source text: a template literal whose substitution holds a stray brace. Assembled from parts so
// neither a plain-string template-syntax lint rule nor a literal-concatenation rule matches this file.
const TEMPLATE_WITH_BRACE_FIXTURE = ["`x $", '{"}"} (`'].join("")

describe("encryption coverage", () => {
  it("every encrypt() write site is in the rotation FIELDS map (or allowlisted)", async () => {
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/db" // never connected — FIELDS is a static export
    const { FIELDS, BLOB_FIELDS } = await import("../../../scripts/rotate-encryption-key")
    const anyModel = new Set(Object.values(FIELDS).flat())
    const anyBlob = new Set(Object.values(BLOB_FIELDS).flat())

    const sites = encryptedWriteSites()
    // Sanity: the scan must actually find write sites, and resolve models for
    // many of them, else a broken scanner would vacuously pass and the guard would be dead.
    expect(sites.length).toBeGreaterThan(30)
    expect(sites.filter((s) => s.model).length).toBeGreaterThan(20)

    const uncovered = new Set<string>()
    for (const s of sites) {
      if (!s.model) {
        if (ALLOWLIST.has(s.field)) continue
        if (!anyModel.has(s.field)) uncovered.add(`${s.field} (${s.where})`)
        else if (s.blob && !anyBlob.has(s.field)) uncovered.add(`${s.field} blob (${s.where})`)
        continue
      }
      const key = `${s.model}.${s.field}`
      if (ALLOWLIST.has(key)) continue
      if (!FIELDS[s.model]?.includes(s.field)) uncovered.add(`${key} (${s.where})`)
      else if (s.blob && !BLOB_FIELDS[s.model]?.includes(s.field)) uncovered.add(`${key} blob (${s.where})`)
    }
    // A non-empty list means a field is encrypted on write but not rotated: add
    // it to FIELDS (and BLOB_FIELDS for BYTEA) in scripts/rotate-encryption-key.ts
    // and CANONICAL in rotate-encryption-key.test.ts, or to ALLOWLIST with a reason.
    expect([...uncovered].sort()).toEqual([])
  })

  it("resolves the model of a write nested in a Prisma call, not a sibling call", () => {
    const text = `await prisma.waitlist.create({ data: { email: encrypt(e), meta: { a: 1 } } })
      await tx.invoice.update({ where: { id }, data: { notes: encrypt(n) } })
      const data = { mobile: encrypt(m) }`
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["email", "waitlist"],
      ["notes", "invoice"],
      ["mobile", null],
    ])
  })

  it("leaves a nested relation write unresolved (its model isn't the outer call's)", () => {
    const text = "await tx.registrationItem.create({ data: { qty: 1, attendees: { create: rows.map((r) => ({ answers: encrypt(a) })) } } })"
    expect(findWriteSites(text).map((s) => s.model)).toEqual([null])
  })

  it("resolves a sibling key written after a closed nested relation write", () => {
    const text = "await prisma.registration.create({ data: { attendees: { create: [] }, email: encrypt(e) } })"
    expect(findWriteSites(text).map((s) => s.model)).toEqual(["registration"])
  })

  it("leaves an update-nested relation write unresolved", () => {
    const text = "await tx.person.update({ where: { id }, data: { family: { update: { notes: encrypt(n) } }, mobile: encrypt(m) } })"
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["notes", null],
      ["mobile", "person"],
    ])
  })

  it("stops at the innermost write-shaped call even when its delegate isn't a model", () => {
    const text = "await prisma.waitlist.create({ data: { email: encrypt(e), extra: this.cache.update({ notes: encrypt(n) }) } })"
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["email", "waitlist"],
      ["notes", null],
    ])
  })

  it("parses TSX only for .tsx files, defaulting inline text to TS", () => {
    expect(findWriteSites("const a = <T>(x: T) => ({ k: encrypt(x) })").map((s) => s.field)).toEqual(["k"])
    expect(findWriteSites("const a = <div>{f({ k: encrypt(x) })}</div>", "x.tsx").map((s) => s.field)).toEqual(["k"])
  })

  it("throws on a file the parser cannot read instead of passing vacuously", () => {
    expect(() => findWriteSites("const a = { k: encrypt(", "broken.ts")).toThrow(/broken\.ts: parse error/)
  })

  it("sees member-call encrypt, conditional assignments and wrapped values", () => {
    const text = `const o = { a: crypto.encrypt(x), b: (encrypt(y) as string), c: encrypt(z)! }
    row.d = ok ? encrypt(s) : null`
    expect(findWriteSites(text).map((s) => s.field)).toEqual(["a", "b", "c", "d"])
  })

  it("ignores write-shaped calls on non-model delegates", () => {
    const text = "await this.cache.update({ notes: encrypt(n) })"
    expect(findWriteSites(text).map((s) => s.model)).toEqual([null])
  })

  it("matches conditional, wrapper and blob writes, not ternary branches", () => {
    const text = `const o = {
      notes: x ? encrypt(x) : null,
      contact: isAllowed(user, event) ? encrypt(c) : null,
      answers: list[idx]
        ? encrypt(JSON.stringify(list[idx]))
        : undefined,
      email: encryptOrNull(e),
      doc: Buffer.from(encrypt(b), "utf8"),
      data: encryptBytes(bytes),
      plain: other,
    }
    const v = ok ? null : encrypt(y)
    row.secret = encrypt(s)
    row.file = Buffer.from(encrypt(f))`
    expect(findWriteSites(text).map(({ field, blob }) => ({ field, blob }))).toEqual([
      { field: "notes", blob: false },
      { field: "contact", blob: false },
      { field: "answers", blob: false },
      { field: "email", blob: false },
      { field: "doc", blob: true },
      { field: "data", blob: true },
      { field: "secret", blob: false },
      { field: "file", blob: true },
    ])
  })

  it("matches a conditional whose condition nests parens more than one level deep", () => {
    const text = "const d = { secret: canUse(user, lookup(team)) ? encrypt(v) : null }"
    expect(findWriteSites(text).map((s) => s.field)).toEqual(["secret"])
  })

  it("resolves a nested write inside a conditional or wrapped relation value", () => {
    const text = `await tx.person.update({ data: {
      a: cond ? { update: { notes: encrypt(n) } } : undefined,
      b: ({ update: { memo: encrypt(m) } } as unknown as X),
      c: (cond ? undefined : { create: { tag: encrypt(t) } })!,
      d: x ?? { upsert: { body: encrypt(b) } },
      mobile: encrypt(p),
    } })`
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["notes", null],
      ["memo", null],
      ["tag", null],
      ["body", null],
      ["mobile", "person"],
    ])
  })

  it("keeps the call's model for a conditional that is not a relation value", () => {
    const text = "await tx.person.update({ data: cond ? { mobile: encrypt(p) } : { notes: encrypt(n) } })"
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["mobile", "person"],
      ["notes", "person"],
    ])
  })

  it("resolves element-access and aliased delegates", () => {
    const text = `await prisma["family"].create({ data: { email: encrypt(e) } })
    await tx["person"]["update"]({ data: { mobile: encrypt(m) } })
    const d = prisma.family
    await d.create({ data: { notes: encrypt(n) } })
    const t = (tx.invoice as Delegate)
    await t.update({ data: { memo: encrypt(m) } })
    await other.update({ data: { x: encrypt(x) } })`
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["email", "family"],
      ["mobile", "person"],
      ["notes", "family"],
      ["memo", "invoice"],
      ["x", null],
    ])
  })

  it("resolves aliases by lexical scope, not by file-wide name", () => {
    const text = `function a() { const d = prisma.family; return d.create({ data: { n: encrypt(n) } }) }
    function b() { const d = prisma.person; return d.create({ data: { m: encrypt(m) } }) }
    function c(d: Delegate) { return d.create({ data: { p: encrypt(p) } }) }
    function e() { const d = prisma.family; { const d = prisma.invoice; d.update({ data: { q: encrypt(q) } }) } }`
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["n", "family"],
      ["m", "person"],
      ["p", null],
      ["q", "invoice"],
    ])
  })

  it("leaves a reassignable (let/var) or shadowed alias unresolved", () => {
    const text = `let d = prisma.family
    d = prisma.person
    await d.create({ data: { n: encrypt(n) } })
    function f(d: Delegate) { const g = prisma.family; return [1].map((g) => g.create({ data: { m: encrypt(m) } })) }`
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["n", null],
      ["m", null],
    ])
  })

  it("does not let an unresolved nested write-shaped call inherit the outer model", () => {
    const text = `async function f(cache: C) {
      await prisma.person.create({ data: { extra: cache.update({ notes: encrypt(n) }), mobile: encrypt(m) } })
    }`
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["notes", null],
      ["mobile", "person"],
    ])
  })

  it("is not thrown off by brackets in strings, templates or comments before a write", () => {
    const text = [
      "await prisma.waitlist.create({",
      `  data: { note: "unbalanced ) ] }", label: ${TEMPLATE_WITH_BRACE_FIXTURE}, /* ) ) */ email: encrypt(e) },`,
      "  // stray ( [ {",
      "})",
      "await tx.invoice.update({ data: { notes: encrypt(n) } })",
    ].join("\n")
    expect(findWriteSites(text).map((s) => [s.field, s.model])).toEqual([
      ["email", "waitlist"],
      ["notes", "invoice"],
    ])
  })

  it("ignores encrypt-shaped text in comments and strings", () => {
    const text = '// foo: encrypt(x)\nconst s = "bar: encrypt(y)"\nconst t = `baz: encrypt(z)`'
    expect(findWriteSites(text)).toEqual([])
  })
})
