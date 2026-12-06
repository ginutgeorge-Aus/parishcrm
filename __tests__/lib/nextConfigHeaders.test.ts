/**
 * @jest-environment node
 */
// ZAP DAST #3299: static-asset header rules in next.config.mjs.

type HeaderRule = { source: string; headers: { key: string; value: string }[] }

async function loadRules(): Promise<HeaderRule[]> {
  const mod = await import("../../next.config.mjs")
  const headers = mod.default.headers as () => Promise<HeaderRule[]>
  return headers()
}

const find = (rules: HeaderRule[], source: string, key: string) =>
  rules.find((r) => r.source === source)?.headers.find((h) => h.key === key)?.value

describe("next.config headers()", () => {
  it("gives robots.txt an explicit public cache lifetime", async () => {
    const rules = await loadRules()
    expect(find(rules, "/robots.txt", "Cache-Control")).toBe("public, max-age=3600")
  })

  it.each(["/_next/static/:path*", "/_next/image/:path*", "/favicon.ico"])(
    "keeps nosniff + HSTS on %s",
    async (source) => {
      const rules = await loadRules()
      expect(find(rules, source, "X-Content-Type-Options")).toBe("nosniff")
      expect(find(rules, source, "Strict-Transport-Security")).toContain("max-age=63072000")
    },
  )
})
