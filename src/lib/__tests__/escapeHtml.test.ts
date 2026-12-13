import { escapeHtml } from "@/lib/escapeHtml"

describe("escapeHtml", () => {
  it("escapes the five special characters", () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;")
  })

  it("escapes ampersands first so entities are not double-decoded", () => {
    expect(escapeHtml("&lt;")).toBe("&amp;lt;")
  })

  it("leaves plain text and the empty string unchanged", () => {
    expect(escapeHtml("Hello, world 1 2 3")).toBe("Hello, world 1 2 3")
    expect(escapeHtml("")).toBe("")
  })
})

describe("escapeHtml single-copy guard", () => {
  it("no other source file re-implements the five-entity escape", () => {
    const { execSync } = require("node:child_process") as typeof import("node:child_process")
    const out = execSync(`grep -rlF '&#39;' src --include=*.ts || true`, { encoding: "utf8" })
    const files = out.split("\n").filter((f) => f && !f.includes("__tests__") && !f.endsWith("src/lib/escapeHtml.ts"))
    expect(files).toEqual([])
  })
})
