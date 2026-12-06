/**
 * @jest-environment node
 */
// ZAP DAST #3299: static-asset header rules in next.config.mjs.
// Reads the config as text: importing the .mjs breaks under jest --coverage
// (instrumented ESM fails with "exports is not defined").
import { readFileSync } from "node:fs"
import { join } from "node:path"

const config = readFileSync(join(__dirname, "../../next.config.mjs"), "utf8")

describe("next.config headers()", () => {
  it("gives robots.txt an explicit public cache lifetime", () => {
    expect(config).toMatch(
      /source:\s*"\/robots\.txt"[\s\S]*?key:\s*"Cache-Control",\s*value:\s*"public, max-age=3600"/,
    )
  })

  it.each(["/_next/static/:path*", "/_next/image/:path*", "/favicon.ico"])(
    "applies nosniff + HSTS asset headers to %s",
    (source) => {
      expect(config).toContain(`source: "${source}", headers: assetHeaders`)
      expect(config).toMatch(/key: "X-Content-Type-Options", value: "nosniff"/)
      expect(config).toMatch(/key: "Strict-Transport-Security", value: "max-age=63072000/)
    },
  )
})
