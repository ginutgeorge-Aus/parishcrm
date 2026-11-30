/**
 * @jest-environment node
 */
import { readFileSync } from "node:fs"
import path from "node:path"

const yml = readFileSync(path.join(process.cwd(), ".github/workflows/publish-image.yml"), "utf8")

describe("publish-image.yml tag guard (#949)", () => {
  it("checks the registry HTTP status, not Docker CLI message text", () => {
    expect(yml).not.toMatch(/docker manifest inspect/)
    expect(yml).not.toMatch(/no such manifest|manifest unknown/i)
    expect(yml).toMatch(/https:\/\/ghcr\.io\/v2\/\$\{name\}\/manifests\/\$\{TAG\}/)
    expect(yml).toMatch(/404\)\s*\n\s*echo "mode=publish"/)
    expect(yml).toMatch(/registry returned HTTP/)
  })

  it("re-attests an unattested same-commit image instead of stopping at the guard", () => {
    expect(yml).toContain('echo "mode=attest"')
    expect(yml).toContain("gh attestation verify")
    expect(yml).toContain("NEXT_PUBLIC_GIT_SHA=${GIT_SHA}")
    expect(yml).toContain("steps.push.outputs.digest || steps.guard.outputs.digest")
  })

  it("only builds, scans and pushes in publish mode", () => {
    const gated = (yml.match(/steps\.guard\.outputs\.mode == 'publish'/g) ?? []).length
    expect(gated).toBe(6)
  })
})
