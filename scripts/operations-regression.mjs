// Run isolated business regressions in the existing Windows check job. Only
// the tested checkout and passed topic IDs cross into the image build job.
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
const dir = mkdtempSync(join(tmpdir(), "operations-checks-"))
const output = join(dir, "result.json")
let report
try {
  execFileSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "apps/smbot/tests/digital-employee-routes.test.ts",
      "apps/smbot/tests/smart-routing-runtime.test.ts",
      "-t",
      "OPS-[A-F0-9]{16}",
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=" + output,
    ],
    { stdio: "inherit" },
  )
  report = JSON.parse(readFileSync(output, "utf8"))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
const passed = new Set()
for (const file of report.testResults) {
  for (const test of file.assertionResults) {
    const match = /^(OPS-[A-F0-9]{16}) /.exec(test.title)
    if (!match) continue
    if (test.status !== "passed") throw Error("Missing regression result " + match[1])
    passed.add(match[1])
  }
}
if (!report.success || !passed.size) throw Error("No verified operations regressions")
const line = "verified=" + [sha, ...[...passed].sort()].join(",")
console.log(line)
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line + "\n")
