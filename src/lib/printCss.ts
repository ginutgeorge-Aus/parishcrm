/**
 * Shared print rules for every /print route (audit AUD-9-13): A4 paper, and a
 * footer on each page with the page number and the date it was generated.
 * Page-level rules on a route (e.g. landscape) are emitted later and still win.
 * @param generated display date, e.g. "21 Dec 2026"
 */
export function printCss(generated: string): string {
  return `
    :root { --print-generated: "${generated}"; }
    @page {
      size: A4;
      @bottom-left { content: "Generated " var(--print-generated); font: 9px sans-serif; color: #595959; }
      @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 9px sans-serif; color: #595959; }
    }
  `
}
