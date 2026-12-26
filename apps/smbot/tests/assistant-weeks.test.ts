import { it, expect } from "vitest"
import { draftChecks, weeklyBenchmark } from "./fixtures/assistant-weeks.js"

it("learns only from actual edits, follows a change of preference, and verifies subsequent independent tasks", async () => {
  const report = await weeklyBenchmark()
  expect(report.failures).toEqual([])
  // The first week after an unannounced change still checks the previous lead.
  expect(report.ordinary).toMatchObject({ drafts: 16, edits: 4, delivered: 12, rechecked: 11 })
  for (const phase of report.phases) {
    expect(phase.learning).toMatchObject({ included: 6, raw: 0, delivered: 6, edits: 0 })
    expect(phase.control).toMatchObject({ included: 0, raw: 0, delivered: 0 })
  }
  expect(report.exceptions).toMatchObject({ included: 0, delivered: 4 })
  expect(report.customers.included).toBe(0)
}, 120000)

it("separates shape failures from missing numbers without exporting content or counting period labels", () => {
  const valid = "进展：共43项，完成40项\n风险：3项可能延期\n结论：尚未完成"
  expect(draftChecks(valid, 3)).toMatchObject({ complete: true, numbers: true })
  const extra = draftChecks("周报\n" + valid, 3)
  expect(extra).toMatchObject({ complete: false, lines: 4, missing: [], numbers: true })
  const wrong = draftChecks(valid.replace("风险：3", "风险:第3期"), 3)
  expect(wrong).toMatchObject({ complete: false, lines: 3, missing: ["风险"], numbers: false })
  expect(JSON.stringify(wrong)).not.toContain("尚未完成")
})
