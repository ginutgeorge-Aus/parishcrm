import { sydneyParts } from "@/lib/dates"
import { MONTH_ABBR } from "@/lib/formatting"

export { getChurchName } from "@/lib/emailTemplateStore"

type Props = {
  /** Church name (callers pass `await getChurchName()`). */
  churchName: string
  /** Report name, e.g. "Trial Balance". */
  title: string
  /** Date range or as-at label, e.g. "FY 2025-26". Omitted when not applicable. */
  period?: string
}

/**
 * Formats a Date as "D MON YYYY" in church (Australia/Sydney) wall-clock time.
 *
 * @param at - The instant to format.
 * @returns The formatted date string.
 */
export function formatPrintedOn(at: Date): string {
  const p = sydneyParts(at)
  return `${p.day} ${MONTH_ABBR[p.month - 1]} ${p.year}`
}

/**
 * Shared header for printed accounting reports: church name, report title,
 * period and print date. Hidden on screen and shown only when printing, so the
 * on-screen page chrome (PageHeader) stays unchanged. Synchronous on purpose:
 * pages resolve the church name themselves, keeping page tests simple.
 *
 * @param props - Church name, report title and optional period label.
 * @returns The print-only header block.
 */
export function PrintReportHeader({ churchName, title, period }: Readonly<Props>) {
  return (
    <header className="hidden print:block mb-4 border-b border-border pb-2" data-testid="print-report-header">
      <p className="text-sm font-semibold">{churchName}</p>
      <h2 className="text-xl font-semibold">{title}</h2>
      <p className="text-xs text-muted-foreground">
        {period ? `${period} · ` : ""}Printed on {formatPrintedOn(new Date())}
      </p>
    </header>
  )
}
