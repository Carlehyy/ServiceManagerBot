import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"

// Only identifiers and revisions enter the image. A later Operations-Revert trailer cancels a fix.
const commits = execFileSync(
  "git",
  ["log", "--topo-order", "--format=%H%x00%(trailers:only,unfold)%x00", "HEAD"],
  {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  },
).split("\0")
const map = new Map()
for (let i = 0; i + 1 < commits.length; i += 2) {
  const sha = commits[i].trim()
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("Invalid revision")
  for (const line of commits[i + 1].split("\n")) {
    const match = /^Operations-(Fix|Revert):\s*(OPS-[A-F0-9]{16})\s*$/.exec(line)
    if (match && !map.has(match[2])) map.set(match[2], match[1] === "Fix" ? sha : null)
  }
}
const fixes = Object.fromEntries([...map].filter(([, sha]) => sha))
const [tested, ...ids] = (process.env.SMBOT_VERIFIED_REGRESSIONS ?? "").split(",")
const verified =
  tested && tested === commits[0].trim()
    ? Object.fromEntries(ids.filter((id) => Object.hasOwn(fixes, id)).map((id) => [id, tested]))
    : {}
const module =
  "export const operationsRelease: Record<string, string> | undefined = " +
  JSON.stringify(fixes) +
  "\n" +
  "export const operationsRegression: Record<string, string> = " +
  JSON.stringify(verified) +
  "\n"
if (process.argv.includes("--print")) process.stdout.write(module)
else writeFileSync("apps/smbot/src/operations/release-info.ts", module)
