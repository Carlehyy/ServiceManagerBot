import { expect, it } from "vitest"
import { stepCollector, type EmployeeStep } from "../src/agent/acp/employee-steps.js"

it.each(["C:\\work", "/work"])("执行过程只展示目录内文件名，按工具合并更新和去重 %s", cwd => {
  const history: EmployeeStep[][] = []
  const update = stepCollector(cwd, steps => history.push(steps))
  update({
    toolCallId: "a", kind: "edit", status: "pending", rawInput: { command: "private" },
    locations: ["../outside", cwd + "/docs/报告.md", "https://example.org/private", "other?query", "docs/报告.md"].map(path => ({ path })),
  })
  update({ toolCallId: "a", status: "completed", content: ["private"] })
  update({ toolCallId: "a", status: "completed" })
  expect(history).toEqual([
    [{ kind: "edit", status: "pending", files: ["报告.md"] }],
    [{ kind: "edit", status: "completed", files: ["报告.md"] }],
  ])
})

it("限制记录条数，达到上限后仍可完成已有步骤", () => {
  let last: EmployeeStep[] = []
  const update = stepCollector("/work", steps => { last = steps })
  for (let i = 0; i < 100; i++) update({ toolCallId: String(i), kind: "invalid" })
  update({ toolCallId: "0", status: "completed" })
  expect(last).toHaveLength(50)
  expect(last[0]).toEqual({ kind: "other", status: "completed", files: [] })
})

it("只收集工作目录内的结构化差异，过滤敏感路径与内容，保留更新前后的行", () => {
  let steps: EmployeeStep[] = []
  const update = stepCollector("/work", value => { steps = value })
  const diff = { type: "diff", path: "docs/report.md", oldText: "a\nb\n", newText: "a\nc\n" }
  update({ toolCallId: "edit", kind: "edit", content: [
    { ...diff, path: ".env.local" }, { ...diff, path: "/other/x" }, { ...diff, newText: "password=" }, diff,
  ] })
  update({ toolCallId: "edit", status: "completed" })
  expect(steps[0]?.changes).toEqual([{ name: "report.md", patch: expect.stringContaining("-b\n+c"), truncated: false }])
  expect(steps[0]?.status).toBe("completed")
  update({ toolCallId: "add", kind: "edit", content: [{ ...diff, oldText: null, newText: "行\n".repeat(160) }] })
  expect(steps[1]?.changes?.[0]?.truncated).toBe(true)
})
