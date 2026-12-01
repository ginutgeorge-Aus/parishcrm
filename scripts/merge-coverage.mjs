// Merge per-shard Jest coverage (coverage-final.json) into one lcov + summary,
// then enforce the floor in coverage-floor.json (same values jest.config.ts uses).
// Usage: node scripts/merge-coverage.mjs <out-dir> <shard-dir>...
import fs from "node:fs"
import path from "node:path"
import libCoverage from "istanbul-lib-coverage"
import libReport from "istanbul-lib-report"
import reports from "istanbul-reports"

const [outDir, ...shardDirs] = process.argv.slice(2)
if (!outDir || shardDirs.length === 0) {
  console.error("usage: merge-coverage.mjs <out-dir> <shard-dir>...")
  process.exit(2)
}

const map = libCoverage.createCoverageMap({})
for (const dir of shardDirs) {
  const file = path.join(dir, "coverage-final.json")
  if (!fs.existsSync(file)) {
    console.error(`missing ${file}`)
    process.exit(1)
  }
  map.merge(JSON.parse(fs.readFileSync(file, "utf8")))
}

fs.mkdirSync(outDir, { recursive: true })
const context = libReport.createContext({
  dir: outDir,
  coverageMap: map,
  defaultSummarizer: "flat",
})
for (const name of ["lcovonly", "text-summary"]) {
  reports.create(name).execute(context)
}

const floor = JSON.parse(fs.readFileSync("coverage-floor.json", "utf8"))
const summary = map.getCoverageSummary().toJSON()
let failed = false
for (const [metric, min] of Object.entries(floor)) {
  const pct = summary[metric].pct
  if (pct < min) {
    console.error(`coverage ${metric} ${pct}% is below the ${min}% floor`)
    failed = true
  }
}
process.exit(failed ? 1 : 0)
