/**
 * @jest-environment node
 */
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = process.cwd()
const script = path.join(root, ".github/scripts/ghcr-tag-guard.sh")
const workflow = readFileSync(path.join(root, ".github/workflows/publish-image.yml"), "utf8")
const DIGEST = `sha256:${"a".repeat(64)}`

/**
 * Run the guard script with stub curl/jq on PATH.
 * @param status HTTP status the stubbed manifest request returns
 * @param opts overrides for the digest header and env vars
 */
function run(status: string, opts: { digest?: string; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "guard-"))
  const bin = path.join(dir, "bin")
  spawnSync("mkdir", ["-p", bin])
  // curl stub: token call prints JSON; manifest call writes headers (-D file) and prints the status.
  writeFileSync(
    path.join(bin, "curl"),
    `#!/bin/bash
hdr=""
while [ $# -gt 0 ]; do
  case "$1" in -D) hdr="$2"; shift 2 ;; *) last="$1"; shift ;; esac
done
if [[ "$last" == *"/token?"* ]]; then echo '{"token":"t"}'; exit 0; fi
printf 'HTTP/2 ${status}\\r\\nDocker-Content-Digest: ${opts.digest ?? DIGEST}\\r\\n' > "$hdr"
printf '${status}'
`,
  )
  writeFileSync(path.join(bin, "jq"), `#!/bin/bash\ncat > /dev/null\necho t\n`)
  chmodSync(path.join(bin, "curl"), 0o755)
  chmodSync(path.join(bin, "jq"), 0o755)
  const out = path.join(dir, "output.txt")
  writeFileSync(out, "")
  const r = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      IMAGE: "ghcr.io/owner/parishcrm",
      TAG: "v1.2.3",
      GH_TOKEN: "x",
      GITHUB_ACTOR: "bot",
      GITHUB_OUTPUT: out,
      RUNNER_TEMP: dir,
      ...opts.env,
    },
  })
  return { code: r.status, stdout: r.stdout, output: readFileSync(out, "utf8") }
}

describe("ghcr-tag-guard.sh (#949)", () => {
  it("404 -> publish mode, exit 0", () => {
    const r = run("404")
    expect(r.code).toBe(0)
    expect(r.output).toBe("mode=publish\n")
  })

  it("200 -> fail closed, names the digest and manual recovery", () => {
    const r = run("200")
    expect(r.code).toBe(1)
    expect(r.output).toBe("")
    expect(r.stdout).toContain("already exists")
    expect(r.stdout).toContain(DIGEST)
    expect(r.stdout).toContain("gh attestation verify")
  })

  it.each(["429", "500", "401"])("HTTP %s -> fail closed", (status) => {
    const r = run(status)
    expect(r.code).toBe(1)
    expect(r.output).toBe("")
    expect(r.stdout).toContain(`HTTP ${status}`)
  })

  it("200 with a malformed digest -> fail closed", () => {
    const r = run("200", { digest: "sha256:zzz" })
    expect(r.code).toBe(1)
    expect(r.output).toBe("")
    expect(r.stdout).toContain("no valid digest")
  })

  it.each([
    ["TAG", "latest"],
    ["TAG", "v1.2.3; rm -rf /"],
    ["IMAGE", "docker.io/owner/parishcrm"],
  ])("invalid %s %p -> exit 1 before any request", (key, value) => {
    const r = run("404", { env: { [key]: value } })
    expect(r.code).toBe(1)
    expect(r.output).toBe("")
  })
})

describe("publish-image.yml wiring", () => {
  it("calls the guard script and has no Docker CLI message matching or attest-mode wiring", () => {
    expect(workflow).toContain("bash guard-scripts/.github/scripts/ghcr-tag-guard.sh")
    expect(workflow).toContain("path: guard-scripts")
    expect(workflow).not.toMatch(/docker manifest inspect|manifest unknown/i)
    expect(workflow).not.toMatch(/steps\.guard|mode=attest/)
    expect(workflow).toContain("subject-digest: ${{ steps.push.outputs.digest }}")
  })
})
