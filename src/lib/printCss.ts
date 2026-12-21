/**
 * Shared print rules for every /print route (audit AUD-9-13): A4 paper, and a
 * footer on each page with the page number and the date it was generated.
 * The footer sits in the page margin, so @page sets one (10mm, about Chrome's default)
 * rather than relying on the print dialog. Firefox/Safari skip margin boxes.
 * Page-level rules on a route (e.g. landscape) are emitted later and still win.
 * @param generated display date, e.g. "21 Dec 2026"
 */
export function printCss(generated: string): string {
  return `
    :root { --print-generated: "${generated}"; }
    @page {
      size: A4;
      margin: 10mm;
      @bottom-left { content: "Generated " var(--print-generated); font: 9px sans-serif; color: #595959; }
      @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 9px sans-serif; color: #595959; }
    }
  `
}
