"use client"

import { useRef, useState } from "react"
import { Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import type { ParsedRow } from "@/lib/anzParser"
import { MAX_ACCOUNT_TOKEN_LENGTH, bankRefMaskSegment } from "@/lib/bankRefMask"
import { isAccountFingerprint } from "@/lib/bankImportDraft"
import type { PaymentAccountLite } from "@/lib/paymentAccounts"
import { radioGroupKeyDown } from "./radioKeys"
import { checkStatementBalances, parseStatementBalances, type StatementBalances } from "@/lib/bankStatementBalances"
import { centsToNumber, fmtAUD, toCents } from "@/lib/formatting"
import type { RuleTarget } from "@/lib/bankRuleApply"
import { IMPORT_SOURCES, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, matchesAccept, type ImportSource } from "@/lib/importSources"

export type UploadResult = {
  rows: ParsedRow[]
  duplicateBankRefs: string[]
  possibleDuplicateBankRefs: string[]
  /** Learned rule per row (aligned to `rows`); null where no rule applies. */
  suggestions?: (RuleTarget | null)[]
  period: { from: string; to: string } | null
  /** Last 4 digits of the file's account; "" when none. */
  accountSuffix: string
  /** Sealed account number for confirm to restore the masked (`*<last4>`) row bankRefs; undefined when none. */
  accountToken: string | undefined
  /** Keyed account fingerprint (#449) for the same-account draft merge guard; undefined when none. */
  accountFingerprint: string | undefined
  paymentAccountId: number
  errors: string[]
}

/**
 * Fold the parse route's completeness data into one warning list for the review
 * screen: the generic error summary, then the date + amount of every skipped
 * block, then totals warnings (AUD-3-13).
 *
 * @param data - the parse route's JSON body
 * @returns warning lines, empty when the parse was complete
 */
function parseWarnings(data: { errors?: string[]; skippedBlocks?: { date: string; amount: string | null }[]; warnings?: string[] }): string[] {
  const skipped = (data.skippedBlocks ?? []).map((b) => `Skipped block: ${b.date}, amount ${b.amount ? `$${b.amount}` : "not readable"} - not imported`)
  return [...(data.errors ?? []), ...skipped, ...(data.warnings ?? [])]
}

type Parsed = Omit<UploadResult, "paymentAccountId"> & { autoMatched: boolean; statementBalances: StatementBalances | null }
type DateOrder = "DMY" | "MDY"

/** Why Continue is blocked, shown as its aria-describedby hint; null when it is not blocked. */
function continueBlockedHint(uploading: boolean, hasFile: boolean, hasAccount: boolean): string | null {
  if (uploading) return "Reading your file…"
  if (!hasFile) {
    return hasAccount
      ? "Choose a statement file to continue."
      : "Choose a statement file and the ParishCRM bank account to continue."
  }
  if (!hasAccount) return "Select the ParishCRM bank account to continue."
  return null
}

/** Step 2: upload one export file, show what was read, and pick/confirm the ParishCRM bank account. */
export function UploadStep({
  source,
  paymentAccounts,
  onBack,
  onComplete,
}: Readonly<{
  source: ImportSource
  paymentAccounts: PaymentAccountLite[]
  onBack: () => void
  onComplete: (r: UploadResult) => void
}>) {
  const cfg = IMPORT_SOURCES[source]
  const defaultBankId = paymentAccounts.find((a) => a.kind === "BANK" && a.isDefault && a.isActive)?.id
  const [paymentAccountId, setPaymentAccountId] = useState<number | "">(defaultBankId ?? "")
  const [file, setFile] = useState<File | null>(null)
  const [parsed, setParsed] = useState<Parsed | null>(null)
  const [dateOrder, setDateOrder] = useState<DateOrder>("DMY")
  const [dateAmbiguous, setDateAmbiguous] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  // Latest read() request; a response from an older one must not touch state.
  const readSeq = useRef(0)
  // dragenter/dragleave also fire for child elements, so count them to avoid flicker.
  const dragDepth = useRef(0)
  const isQif = source === "qif"

  /** POST the file to the parse route; QIF also sends the account and (if chosen) date order. */
  async function read(f: File, opts: { account?: number | ""; order?: DateOrder } = {}) {
    const account = opts.account ?? paymentAccountId
    if (isQif && !account) {
      setError("Choose the bank account first.")
      return
    }
    const seq = ++readSeq.current
    setUploading(true)
    setError(null)
    // Drop the previous parse up front so a failed read can never leave old rows behind.
    setParsed(null)
    const fd = new FormData()
    fd.append("file", f)
    fd.append("source", source)
    if (isQif) {
      fd.append("paymentAccountId", String(account))
      if (opts.order) fd.append("dateOrder", opts.order)
    }
    try {
      const res = await fetch("/api/import/bank-statement", { method: "POST", body: fd })
      const data = await res.json().catch(() => ({}))
      if (seq !== readSeq.current) return
      if (!res.ok || !Array.isArray(data.rows)) {
        setParsed(null)
        setError(data.error ?? "Couldn't read this file.")
        return
      }
      const accountToken: string | undefined =
        typeof data.accountToken === "string" && data.accountToken.length > 0 && data.accountToken.length <= MAX_ACCOUNT_TOKEN_LENGTH
          ? data.accountToken
          : undefined
      // Masked refs can't be restored at confirm without the token — fail the upload rather than reach review with unusable rows.
      if (accountToken === undefined && data.rows.some((r: { bankRef?: unknown }) => typeof r?.bankRef === "string" && bankRefMaskSegment(r.bankRef) !== null)) {
        setParsed(null)
        setError("Couldn't read this file securely. Please re-upload it.")
        return
      }
      setParsed({
        rows: data.rows,
        duplicateBankRefs: data.duplicateBankRefs ?? [],
        possibleDuplicateBankRefs: data.possibleDuplicateBankRefs ?? [],
        suggestions: Array.isArray(data.suggestions) ? data.suggestions : undefined,
        period: data.period ?? null,
        accountSuffix: typeof data.accountSuffix === "string" && /^\d{4}$/.test(data.accountSuffix) ? data.accountSuffix : "",
        accountToken,
        accountFingerprint: isAccountFingerprint(data.accountFingerprint) ? data.accountFingerprint : undefined,
        errors: parseWarnings(data),
        statementBalances: parseStatementBalances(data.statementBalances),
        autoMatched: typeof data.suggestedPaymentAccountId === "number",
      })
      // Sticky per file: a re-read with an explicit order reports not-ambiguous, but the user must still be able to switch back.
      if (data.dateFormatAmbiguous === true) setDateAmbiguous(true)
      if (typeof data.suggestedPaymentAccountId === "number") setPaymentAccountId(data.suggestedPaymentAccountId)
    } catch {
      if (seq === readSeq.current) setError("Network error — please retry.")
    } finally {
      if (seq === readSeq.current) setUploading(false)
    }
  }

  /** Accept a picked or dropped file and read it straight away. */
  function accept(f: File | undefined) {
    if (!f) return
    // Drop the previous file's result up front so a rejected pick can't leave it ready to continue;
    // bumping readSeq also discards any read still in flight.
    readSeq.current++
    setUploading(false)
    setFile(null)
    setParsed(null)
    if (!matchesAccept(f, cfg.accept)) {
      setError(`That file type isn't supported. Please choose a ${cfg.acceptLabel} file.`)
      return
    }
    if (f.size > MAX_UPLOAD_BYTES) {
      setError(`That file is too large. The maximum size is ${MAX_UPLOAD_LABEL}.`)
      return
    }
    setFile(f)
    // A new file starts from the default account; the parse response may suggest a better one.
    if (!isQif) setPaymentAccountId(defaultBankId ?? "")
    setDateOrder("DMY")
    setDateAmbiguous(false)
    void read(f)
  }

  /** QIF bankRefs embed the account, so changing it after a read forces a re-read. */
  function changeAccount(id: number) {
    setPaymentAccountId(id)
    if (isQif && file) void read(file, { account: id, order: dateOrder })
    else if (parsed) setParsed({ ...parsed, autoMatched: false })
  }

  const accountSelect = (
    <div className="space-y-1">
      <label htmlFor="import-bank-account" className="text-sm font-medium">Bank account in ParishCRM</label>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={paymentAccountId === "" ? "" : String(paymentAccountId)} onValueChange={(v: string) => changeAccount(Number(v))}>
          <SelectTrigger id="import-bank-account" className="w-full sm:w-72">
            <SelectValue placeholder="Select account…" />
          </SelectTrigger>
          <SelectContent>
            {paymentAccounts.map((a) => (
              <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {parsed?.autoMatched && (
          <span className="rounded-full bg-success/10 px-2 py-0.5 text-xs text-success">Auto-matched from file</span>
        )}
      </div>
    </div>
  )

  const suffix = parsed?.accountSuffix

  // aria-disabled (not disabled) keeps Continue focusable so keyboard and
  // screen-reader users can discover why it is blocked via the hint below.
  const continueBlocked = !parsed || !paymentAccountId || uploading
  const continueHint = continueBlockedHint(uploading, !!parsed, !!paymentAccountId)

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h3">Upload your {cfg.label} file</CardTitle>
        <CardDescription>{cfg.exportHelp}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isQif && accountSelect}

        <label
          htmlFor="import-file"
          onDragEnter={(e) => { e.preventDefault(); dragDepth.current++; setDragging(true) }}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false) }}
          onDrop={(e) => { e.preventDefault(); dragDepth.current = 0; setDragging(false); accept(e.dataTransfer.files[0]) }}
          className={cn(
            "flex min-h-32 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed bg-background p-6 text-center has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2",
            dragging && "border-primary bg-secondary",
          )}
        >
          <Upload className="size-5 text-muted-foreground" aria-hidden />
          <span className="text-sm"><strong>Drop file here</strong> or <span className="underline">browse</span></span>
          <span className="text-xs text-muted-foreground">{cfg.acceptLabel} · max {MAX_UPLOAD_LABEL} · one file</span>
          {/* Deliberately a raw sr-only input, not the shared Input component: the styled
              label above is the drop zone and shows the focus ring (has-[:focus-visible]),
              so the native control must stay visually hidden but focusable inside it. */}
          <input
            ref={inputRef}
            id="import-file"
            aria-label="Statement file"
            type="file"
            accept={cfg.accept}
            className="sr-only"
            onChange={(e) => {
              accept(e.target.files?.[0])
              // Reset so picking the same file again still fires change.
              e.target.value = ""
            }}
          />
        </label>

        {uploading && <p className="text-sm text-muted-foreground">Reading file…</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

        {parsed && file && !uploading && (
          <div className="space-y-2 rounded-md border bg-card p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full bg-success/10 px-2 py-0.5 text-xs text-success">Read</span>
              <strong className="break-all">{file.name}</strong>
              <span className="text-muted-foreground">
                {parsed.rows.length} row{parsed.rows.length === 1 ? "" : "s"}
                {parsed.period?.from && ` · ${parsed.period.from} – ${parsed.period.to}`}
                {suffix && ` · acct ••• ${suffix}`}
              </span>
            </div>
            {parsed.statementBalances && (() => {
              const c = checkStatementBalances(parsed.rows, parsed.statementBalances)
              const money = (v: string | null) => (v === null ? "not read" : fmtAUD(centsToNumber(toCents(v))))
              return (
                <p className={c.reconciles === false ? "text-warning" : "text-muted-foreground"}>
                  Statement opening {money(c.opening)}, closing {money(c.closing)}. File in {fmtAUD(centsToNumber(c.inCents))}, out {fmtAUD(centsToNumber(c.outCents))}.
                  {c.reconciles === true && " Balances agree with the rows."}
                  {c.reconciles === false && " Opening + in − out does not equal closing: some rows may be missing."}
                </p>
              )
            })()}
            {parsed.errors.length > 0 && (
              <ul className="text-warning">
                {parsed.errors.map((e, i) => <li key={i}>{e}</li>)}
              </ul>
            )}
          </div>
        )}

        {/* Outside the summary so a failed re-read can still be retried or undone. */}
        {dateAmbiguous && file && (
          <div role="radiogroup" aria-label="Date format" onKeyDown={radioGroupKeyDown} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">Dates in this file could be either format:</span>
            {(["DMY", "MDY"] as const).map((o) => (
              <button
                key={o}
                type="button"
                role="radio"
                aria-checked={dateOrder === o}
                tabIndex={dateOrder === o ? 0 : -1}
                onClick={() => { setDateOrder(o); void read(file, { order: o }) }}
                className={cn("min-h-11 rounded-full border px-3", dateOrder === o && "border-primary bg-primary text-primary-foreground")}
              >
                {o === "DMY" ? "DD/MM" : "MM/DD"}
              </button>
            ))}
          </div>
        )}

        {!isQif && parsed && accountSelect}

        <div className="flex justify-between">
          <Button variant="outline" onClick={onBack}>Back</Button>
          <Button
            aria-disabled={continueBlocked ? "true" : undefined}
            aria-describedby={continueBlocked ? "import-continue-hint" : undefined}
            className={cn(continueBlocked && "opacity-50 aria-disabled:pointer-events-none")}
            onClick={() => !continueBlocked && parsed && paymentAccountId && onComplete({
              rows: parsed.rows,
              duplicateBankRefs: parsed.duplicateBankRefs,
              possibleDuplicateBankRefs: parsed.possibleDuplicateBankRefs,
              suggestions: parsed.suggestions,
              period: parsed.period,
              accountSuffix: parsed.accountSuffix,
              accountToken: parsed.accountToken,
              accountFingerprint: parsed.accountFingerprint,
              paymentAccountId,
              errors: parsed.errors,
            })}
          >
            Continue to review
          </Button>
        </div>
        {continueHint && (
          <p id="import-continue-hint" aria-live="polite" className="text-right text-xs text-muted-foreground">{continueHint}</p>
        )}
      </CardContent>
    </Card>
  )
}
