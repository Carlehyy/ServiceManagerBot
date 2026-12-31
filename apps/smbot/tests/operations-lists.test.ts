import { expect, it } from "vitest"
import { consistency } from "../src/operations/consistency.js"
import type { Observation } from "../src/operations/checks.js"

const table = (values: string, head = "名称") =>
  ["| " + head + " |", "|---|", ...[...values].map((x) => "| " + x + " |")].join("\n")
const pair = (a: number, b: number) =>
  "共 " + a + " 个风险\n" + table("甲乙") + "\n\n共 " + b + " 个行动\n" + table("丙丁戊")
function check(text: string, previous?: string) {
  const issues: Observation[] = [],
    flags: string[] = [],
    checks: string[] = []
  consistency("汇总清单", text, previous, checks, flags, issues)
  return { issues, flags, checks, message: issues.map((x) => x.result).join("") }
}

it("separates independent totals with identical headers, including cancellation of a real error", () => {
  expect(check(pair(2, 3)).issues).toHaveLength(0)
  expect(check(pair(5, 3)).message).toMatch(/第 1 段.*5 项.*2 项/)
  const second = check(pair(2, 4))
  expect(second.message).toMatch(/第 2 段.*4 项.*3 项/)
  expect(second.message).not.toMatch(/第 1 段|甲|乙|行动/)
  const both = check(pair(4, 4))
  expect(both.issues).toHaveLength(1)
  expect(both.message).toMatch(/第 1 段.*4 项.*2 项.*第 2 段.*4 项.*3 项/)
  expect(check("更正第 2 段，实际有 3 项", pair(4, 4)).checks.join("")).toContain("第 2 段")
  expect(check("更正第 1 段，实际有 3 项", pair(4, 4)).flags).not.toContain("主动更正")
})
it("retains true positives across groups and abstains on nested and partial totals", () => {
  const grouped = "共 2 个风险\n首组\n" + table("甲乙") + "\n次组\n" + table("丙丁戊")
  expect(check(grouped).message).toMatch(/2 项.*5 项/)
  expect(check(grouped.replace("2", "5")).issues).toEqual([])
  expect(check(grouped.replace("次组", "次组小计共 2 项")).issues).toEqual([])
  expect(check(pair(2, 3) + "\n仅列部分").issues).toEqual([])
  expect(check("共 3 个风险\n" + table("甲乙") + "\n" + table("丙丁", "属性")).issues).toEqual([])
  expect(check("共 3 项\n1. 甲\n2. 乙").message).toMatch(/3 项.*2 项/)
  expect(check("共 3 项\n" + table("甲乙") + "\n".repeat(65000)).issues).toEqual([])
})
