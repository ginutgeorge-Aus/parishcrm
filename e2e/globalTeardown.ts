import { execFileSync } from "node:child_process"

// Remove what the suite created (runs under tsx; see seedEvent.ts for why).
export default function globalTeardown() {
  execFileSync("npx", ["tsx", "e2e/cleanup.ts"], { stdio: "inherit" })
}
