import { NextResponse } from "next/server"
import { logger } from "@/lib/logger"
import { readUploadFile } from "@/lib/readUploadFile"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { contentKeyFromBankRef, type ParsedRow, type ParseResult } from "@/lib/anzParser"
import { parseWithRegistry } from "@/lib/bankParsers/registry"
import { detectOfx, parseOfx } from "@/lib/bankParsers/ofx"
import { detectQif, parseQif, type QifDateOrder } from "@/lib/bankParsers/qif"
import { findPossibleDuplicates } from "@/lib/bankPossibleDuplicate"
import { accountSuffix, suggestPaymentAccountId } from "@/lib/bankAccountMap"
import { accountOfStoredBankRef, makeAccountTextMasker, maskBankRef, maskContentKey } from "@/lib/bankRefMask"
import { fingerprintAccountNumber, sealAccountNumber } from "@/lib/bankAccountToken"
import { BANKREF_HASH_ERROR, BankRefHashError, createBankRefHasher, dedupForms } from "@/lib/bankRefHash"
import { IMPORT_SOURCES, isImportSource, type ImportSource } from "@/lib/importSources"
import { canAccessAccounting } from "@/lib/roleGuard"
import { extractPdfTextBudgeted, PdfExtractTimeoutError, PDF_EXTRACT_TIMEOUT_MS } from "@/lib/pdfTextWorker"
import { actorId } from "@/lib/actor"
import { rateLimit } from "@/lib/rateLimit"
import { exceedsBodyLimit } from "@/lib/bodyLimit"
import { isDemoMode, DEMO_IMPORT_MAX_BYTES } from "@/lib/demoMode"
import { featureNotFound } from "@/lib/featureFlags"
import { suggestForRows } from "@/lib/bankRules"

// Cap the number of parsed rows before the dedup scan / per-row confirm inserts —
// same resource-exhaustion class the families CSV import guards. A
// 50MB PDF can parse to thousands of rows. Aligned with the confirm route's
// `BodySchema.max(1000)` so a parse can never produce more rows than confirm will
// accept — mirrors the families route's up-front MAX_IMPORT_ROWS reject.
const MAX_IMPORT_ROWS = 1000

// Tagged (not `{error}|{data}`) so the `ok` discriminant narrows cleanly —
// a plain `{error}|{data}` union lets TS add `error?: undefined` to the
// success branch, which breaks `"error" in x` narrowing.
type RouteFailure = { ok: false; error: string; status: number }

type UploadFields = { source: ImportSource; paymentAccountId: number | null; dateOrder: QifDateOrder | undefined }

/**
 * Validate + read the uploaded multipart file: body-size caps (checked before
 * AND after formData() streams the body), file-field presence, and the
 * source/paymentAccountId/dateOrder fields. `source` defaults to "anz" so a
 * client that predates the wizard keeps working.
 */
async function readUpload(req: Request): Promise<RouteFailure | { ok: true; buffer: Buffer; fields: UploadFields }> {
  // Reject before formData() streams the whole multipart body into memory.
  // 50MB file budget + multipart/encoding overhead; file.size is re-checked below.
  if (isDemoMode() && exceedsBodyLimit(req, DEMO_IMPORT_MAX_BYTES + 16 * 1024)) {
    return { ok: false, error: "Demo imports are limited to 200 KB", status: 413 }
  }
  if (exceedsBodyLimit(req, 55 * 1024 * 1024)) {
    return { ok: false, error: "File too large (max 50MB)", status: 413 }
  }

  const upload = await readUploadFile(req, { maxBytes: 50 * 1024 * 1024 })
  if ("error" in upload) return { ok: false, error: upload.error, status: upload.status }
  const { file, formData } = upload

  if (isDemoMode() && file.size > DEMO_IMPORT_MAX_BYTES) {
    return { ok: false, error: "Demo imports are limited to 200 KB", status: 413 }
  }

  const buffer = Buffer.from(await file.arrayBuffer())

  const rawSource = formData.get("source") ?? "anz"
  if (!isImportSource(rawSource)) return { ok: false, error: "Unknown import source", status: 400 }
  const rawAccount = formData.get("paymentAccountId")
  const accountNum = typeof rawAccount === "string" && /^\d{1,9}$/.test(rawAccount) ? Number.parseInt(rawAccount, 10) : null
  const rawOrder = formData.get("dateOrder")
  const dateOrder = rawOrder === "DMY" || rawOrder === "MDY" ? rawOrder : undefined

  return { ok: true, buffer, fields: { source: rawSource, paymentAccountId: accountNum && accountNum > 0 ? accountNum : null, dateOrder } }
}

/**
 * True when the buffer carries the %PDF magic header. file.type is
 * client-supplied and trivially spoofed, so the header is authoritative. Scans
 * the first 1KB rather than offset 0 only: the PDF spec permits leading bytes
 * (whitespace/BOM) before %PDF, so an exact-offset check false-rejects
 * otherwise-valid PDFs.
 */
function hasPdfMagic(buffer: Buffer): boolean {
  return buffer.subarray(0, 1024).toString("latin1").includes("%PDF")
}

/** Decode a text export: strict UTF-8, falling back to latin1 (older bank exports); BOM stripped. */
function decodeText(buffer: Buffer): string {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer)
  } catch {
    text = buffer.toString("latin1")
  }
  return text.replace(/^\uFEFF/, "")
}

/** Name the format a text export actually looks like, for a helpful mismatch error. */
function sniffTextSource(text: string): ImportSource | null {
  if (detectOfx(text)) return "ofx"
  if (detectQif(text)) return "qif"
  return null
}

/**
 * Extract the PDF's text in a worker thread under a time budget, so a malformed
 * or pathological file cannot stall the server.
 */
async function extractPdfText(buffer: Buffer): Promise<RouteFailure | { ok: true; text: string }> {
  try {
    return { ok: true, text: await extractPdfTextBudgeted(buffer) }
  } catch (e) {
    if (e instanceof PdfExtractTimeoutError) {
      logger.warn("PDF parse timed out", { timeoutMs: PDF_EXTRACT_TIMEOUT_MS })
      return { ok: false, error: "This PDF took too long to read. Try a smaller or re-exported statement.", status: 422 }
    }
    logger.error("PDF parse failed", { error: e instanceof Error ? e.message : String(e) })
    return { ok: false, error: "Failed to read PDF", status: 400 }
  }
}

/** Parse the upload according to its declared source; the PDF path is the pre-wizard behaviour verbatim. */
async function parseUpload(buffer: Buffer, fields: UploadFields): Promise<RouteFailure | { ok: true; result: ParseResult }> {
  if (fields.source === "anz") {
    if (!hasPdfMagic(buffer)) return { ok: false, error: "File must be a PDF", status: 400 }
    const textResult = await extractPdfText(buffer)
    if (!textResult.ok) return textResult
    // Auto-detect ANZ shape: the registry tries each adapter's detect() in order
    // (Transaction Report, else statement).
    return { ok: true, result: parseWithRegistry(textResult.text) }
  }

  if (hasPdfMagic(buffer)) return { ok: false, error: "This is a PDF — go back and choose ANZ statement", status: 400 }
  const text = decodeText(buffer)
  const actual = sniffTextSource(text)
  if (actual !== fields.source) {
    const msg = actual
      ? `This looks like a ${IMPORT_SOURCES[actual].label} file — go back and choose ${IMPORT_SOURCES[actual].label}`
      : `This doesn't look like a ${IMPORT_SOURCES[fields.source].label} file`
    return { ok: false, error: msg, status: 400 }
  }
  if (fields.source === "ofx") return { ok: true, result: parseOfx(text) }

  if (fields.paymentAccountId === null) {
    return { ok: false, error: "Choose the bank account before uploading a QIF file", status: 400 }
  }
  const account = await prisma.paymentAccount.findFirst({ where: { id: fields.paymentAccountId, kind: "BANK", isActive: true }, select: { id: true } })
  if (!account) return { ok: false, error: "Choose a valid bank account", status: 400 }
  return { ok: true, result: parseQif(text, { accountKey: `PA${fields.paymentAccountId}`, dateOrder: fields.dateOrder }) }
}

// Checks the parsed statement is postable (some rows, not over the row cap)
// and builds the client-facing error summary. Parser errors embed raw
// statement lines (payees = member names): container logs are PII-readable
// by anyone with log access, so only the count is logged — never the raw
// error text. The client gets the same count summary.
function validateParsedStatement(result: ParseResult): RouteFailure | { ok: true; clientErrors: string[] } {
  if (result.fatalError) return { ok: false, error: result.fatalError, status: 400 }
  if (result.errors.length > 0) {
    logger.warn("Bank import parse errors", { count: result.errors.length })
  }
  const clientErrors =
    result.errors.length > 0
      ? [`${result.errors.length} statement block${result.errors.length === 1 ? "" : "s"} could not be parsed and ${result.errors.length === 1 ? "was" : "were"} skipped`]
      : []

  if (result.rows.length === 0 && result.errors.length > 0) {
    return { ok: false, error: "Could not parse any transactions from this statement", status: 400 }
  }
  if (result.rows.length === 0) {
    return { ok: false, error: "No transactions found in this file", status: 400 }
  }

  if (result.rows.length > MAX_IMPORT_ROWS) {
    logger.warn("Bank import rejected: row cap exceeded", { rows: result.rows.length, max: MAX_IMPORT_ROWS })
    return {
      ok: false,
      error: `This statement has too many transactions (max ${MAX_IMPORT_ROWS}). Import a shorter period.`,
      status: 413,
    }
  }

  return { ok: true, clientErrors }
}

/**
 * Parsed rows that are already in the DB: an exact bankRef match (same-format
 * re-import) or a cross-format content-key match over the import's date window
 * — a line imported once as a Statement and again as a Transaction Report has
 * different exact bankRefs but the same content key, so the review UI must
 * still auto-skip it. Content keys are matched only against pre-existing DB
 * rows, so two genuinely-identical lines in this upload are not falsely
 * flagged against each other. Dual-format (#459, see `dedupForms`): each row is
 * looked up as its hashed at-rest ref/key and its legacy full-number one, so
 * rows stored before and after the `hash-bankref-account` backfill both dedup.
 *
 * @param rows - parsed rows (full-number refs)
 * @param accountNumber - the statement's account number ("" when none)
 * @returns the (full-number) bankRefs of the duplicate rows
 */
async function findDuplicateBankRefs(rows: ParsedRow[], accountNumber: string): Promise<string[]> {
  const hasher = createBankRefHasher()
  const forms = rows.map((r) => {
    // The content key is hashed under the ref's own account (as confirm and the
    // stored refs do), falling back to the statement's when the ref carries none.
    const account = accountOfStoredBankRef(r.bankRef) ?? accountNumber
    return {
      // Per row, exactly as confirm hashes it (#514): the account comes from the ref itself.
      refs: dedupForms(r.bankRef, hasher.stored(r.bankRef), undefined, hasher.accountStored(r.bankRef)),
      keys: dedupForms(r.dedupKey, hasher.key(r.dedupKey, account), undefined, hasher.accountKey(r.dedupKey, account)),
    }
  })
  const bankRefs = [...new Set(forms.flatMap((f) => f.refs))]
  const importTimes = rows.map((r) => new Date(r.date).getTime()).filter((n) => !Number.isNaN(n))
  const DAY_MS = 24 * 60 * 60 * 1000
  const existing = await prisma.transaction.findMany({
    where: {
      OR: [
        { bankRef: { in: bankRefs } },
        ...(importTimes.length > 0
          ? [
              {
                date: { gte: new Date(Math.min(...importTimes) - DAY_MS), lte: new Date(Math.max(...importTimes) + DAY_MS) },
                bankRef: { not: null },
              },
            ]
          : []),
      ],
    },
    select: { bankRef: true, type: true },
  })
  const existingRefs = new Set(existing.map((t) => t.bankRef))
  // Direction-qualified, exactly as the confirm step keys them (`key|type`), so an
  // opposite-direction line is not pre-skipped here only to be imported there.
  const existingContentKeys = new Set<string>()
  for (const t of existing) {
    const key = t.bankRef ? contentKeyFromBankRef(t.bankRef) : null
    if (key) existingContentKeys.add(`${key}|${t.type}`)
  }
  return rows
    .filter(
      (r, i) =>
        forms[i].refs.some((ref) => existingRefs.has(ref)) || forms[i].keys.some((key) => existingContentKeys.has(`${key}|${r.type}`))
    )
    .map((r) => r.bankRef)
}

/**
 * Soft cross-format check over the import's date window: any existing
 * transaction (bank-imported or manual) with the same date + amount + direction
 * that the exact/content-key pass did not already catch. The UI pre-unticks
 * these rows with a "possible duplicate" chip; commit-time dedup is unchanged.
 */
async function findPossibleDuplicateBankRefs(rows: ParsedRow[], exact: string[]): Promise<string[]> {
  const importTimes = rows.map((r) => new Date(r.date).getTime()).filter((n) => !Number.isNaN(n))
  if (importTimes.length === 0) return []
  const existing = await prisma.transaction.findMany({
    where: { date: { gte: new Date(Math.min(...importTimes)), lte: new Date(Math.max(...importTimes)) } },
    select: { date: true, amount: true, type: true },
  })
  return findPossibleDuplicates(rows, new Set(exact), existing)
}

/** POST /api/import/bank-statement — parse an ANZ PDF, OFX/QFX or QIF upload for review (no save). ADMIN/PASTOR only. */
export async function POST(req: Request) {
  const session = await auth()
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!canAccessAccounting(session.user?.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  const off = await featureNotFound("bankImport")
  if (off) return off

  if (!await rateLimit(`import:bank:${actorId(session)}`, 10, 60_000)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 })
  }

  const upload = await readUpload(req)
  if (!upload.ok) return NextResponse.json({ error: upload.error }, { status: upload.status })

  const parsed = await parseUpload(upload.buffer, upload.fields)
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status })
  const result = parsed.result

  const validated = validateParsedStatement(result)
  if (!validated.ok) return NextResponse.json({ error: validated.error }, { status: validated.status })

  const accountNumber = result.accountNumber ?? ""
  let duplicateBankRefs: string[]
  try {
    duplicateBankRefs = await findDuplicateBankRefs(result.rows, accountNumber)
  } catch (e) {
    if (!(e instanceof BankRefHashError)) throw e
    // The at-rest hash key is unavailable (v1 key retired/misconfigured): fail
    // closed with a typed error rather than an uncaught 500 or an unhashed lookup.
    logger.error("Bank import parse: bankRef hash key unavailable", { error: e.message })
    return NextResponse.json({ error: BANKREF_HASH_ERROR }, { status: 500 })
  }
  const [possibleDuplicateBankRefs, suggestedPaymentAccountId, suggestions] = await Promise.all([
    findPossibleDuplicateBankRefs(result.rows, duplicateBankRefs),
    suggestPaymentAccountId(result.accountNumber),
    // Learned payee -> category/member rules; best effort, aligned to result.rows.
    suggestForRows(result.rows),
  ])

  // Dedup above ran on the real (full-number) refs and their hashed at-rest form
  // (#459). Everything sent to the browser is masked (`*<last4>`) — the account
  // segment, any inline copy (OFX FITID / description segment) and the
  // description/details text (#449); the confirm step rebuilds the real refs
  // from the sealed `accountToken` (and stores them hashed).
  const mask = (ref: string) => maskBankRef(ref, accountNumber)
  const maskText = makeAccountTextMasker(accountNumber)

  return NextResponse.json({
    rows: result.rows.map((r) => ({
      ...r,
      description: maskText(r.description),
      details: maskText(r.details),
      bankRef: mask(r.bankRef),
      dedupKey: maskContentKey(r.dedupKey, accountNumber),
    })),
    duplicateBankRefs: duplicateBankRefs.map(mask),
    possibleDuplicateBankRefs: possibleDuplicateBankRefs.map(mask),
    period: result.period,
    // Suffix only for the account map; the full number never leaves the server
    // except sealed inside accountToken.
    accountSuffix: accountSuffix(accountNumber) ?? "",
    // Keyed fingerprint so the draft merge never mixes two accounts that share
    // a last 4 (identical masked refs) — #449.
    ...(accountNumber ? { accountToken: sealAccountNumber(accountNumber), accountFingerprint: fingerprintAccountNumber(accountNumber) } : {}),
    suggestedPaymentAccountId,
    suggestions,
    dateFormatAmbiguous: result.dateFormatAmbiguous === true,
    errors: validated.clientErrors,
    // Date + amount of every block the parser dropped, and totals/balance
    // warnings, so the review screen shows what is missing (AUD-3-13).
    skippedBlocks: result.skippedBlocks ?? [],
    warnings: result.warnings ?? [],
    // Statement's own opening/closing balance (ANZ statement PDFs only; null elsewhere).
    statementBalances: result.statementBalances ?? null,
  })
}
