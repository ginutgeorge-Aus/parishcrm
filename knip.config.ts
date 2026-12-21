import type { KnipConfig } from "knip"

const config: KnipConfig = {
  // Ops scripts are entry points in their own right. Without this, a script's
  // imports only count when a workflow YAML happens to reference it (knip's
  // GitHub Actions plugin) — the OSS snapshot drops private workflows, so
  // exports used only by scripts (e.g. MAINTENANCE_KEY) would read as unused.
  // e2e/seedEvent.ts and cleanup.ts are spawned by the e2e specs / teardown through tsx, not imported.
  entry: ["scripts/**/*.{ts,mjs}", "e2e/seedEvent.ts", "e2e/cleanup.ts"],
  // Next.js plugin auto-discovers pages, API routes, and middleware
  ignoreDependencies: [
    // CSS / tooling — not JS imports
    "tw-animate-css",
    // Imported by postcss.config.mjs; peer of the PostCSS toolchain, not a direct app dep.
    "postcss-load-config",
    // CLI tools that appear in package.json but aren't imported
    "shadcn",
    // Type packages that provide ambient types, not explicit imports
    "@types/bcryptjs",
    // Script runner used for one-off scripts
    "ts-node",
    // Type-only import in telemetry-redact.ts; resolved transitively via the
    // installed @opentelemetry stack, not a direct runtime dependency.
    "@opentelemetry/sdk-trace-base",
  ],
  ignore: [
    // shadcn/ui generated components — intentional re-export surface, not consumed internally
    "src/components/ui/**",
    // Project website — own package.json/deps, built by .github/workflows/pages.yml.
    "website/**",
  ],
}

export default config
