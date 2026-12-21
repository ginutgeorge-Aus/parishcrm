/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/headers", () => ({ headers: jest.fn() }))

import PrintLayout from "@/app/(print)/layout"
import { printCss } from "@/lib/printCss"
import { headers } from "next/headers"

describe("print layout", () => {
  it("sets A4 and a footer with page number and generated date", () => {
    const css = printCss("21 Dec 2026")
    expect(css).toContain("size: A4")
    // margin boxes only render inside a page margin; Chrome's "Margins: None" would hide the footer
    expect(css).toMatch(/margin: 10mm/)
    expect(css).toContain('--print-generated: "21 Dec 2026"')
    expect(css).toContain('"Generated " var(--print-generated)')
    expect(css).toContain('"Page " counter(page) " of " counter(pages)')
  })

  it("injects the stylesheet with the request nonce and renders children", async () => {
    ;(headers as jest.Mock).mockResolvedValue(new Headers({ "x-nonce": "abc" }))
    const html = renderToStaticMarkup(await PrintLayout({ children: <p>body</p> }))
    expect(html).toMatch(/<style[^>]*nonce="abc"[^>]*>[\s\S]*size: A4[\s\S]*<\/style>/)
    expect(html).toContain("<p>body</p>")
    expect(html).toMatch(/--print-generated: (&quot;|")\d{1,2} [A-Za-z]{3} \d{4}/)
  })
})
