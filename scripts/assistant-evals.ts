import { weeklyBenchmark } from "../apps/smbot/tests/fixtures/assistant-weeks.js"
import { attributionBenchmark, benchmark } from "../apps/smbot/tests/fixtures/assistant-evals.js"
const weeks = await weeklyBenchmark()
const rows = benchmark()
const attribution = attributionBenchmark()
if (process.argv.includes("--json"))
  console.log(JSON.stringify({ version: 2, scope: "synthetic-assistant", rows, attribution, weeks }, null, 2))
else {
  console.log("合成任务，评估上下文、模拟召回、字段顺序和跨周纠正。真实采用率需另测。")
  console.table(rows.map(({ failures, ...row }) => ({ ...row, failed: failures.length })))
  console.log("同稿顺序核对", attribution)
  console.log("双账号二十周模拟", weeks)
  for (const row of rows) if (row.failures.length) console.error(row.variant, row.failures.join(", "))
}
if (weeks.failures.length || attribution.failures.length || rows.some((row) => row.failures.length))
  process.exitCode = 1
