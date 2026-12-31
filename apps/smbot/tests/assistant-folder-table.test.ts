import { it, expect } from "vitest"
import Papa from "papaparse"
import { safeSpreadsheet, summarizeTable } from "../src/personal-assistant/folder-table.js"

const path = "工单/本月.csv"
const options = { groupBy: "部门", sum: "金额" }

it("跨 CSV 和 TSV 按表头分组，精确处理小数、千分位、负数及带引号的换行", () => {
  const result = summarizeTable([
    { path, text: '\ufeff部门,金额,月份\r\n一部,0.1,本月\r\n"二部,销售","1,200.50",本月\r\n一部,3,上月\r\n' },
    { path: "工单/补录.tsv", text: '金额\t部门\t月份\n+0.2\t一部\t本月\n-1\t"三部\n值班"\t本月' },
  ], { ...options, filter: { column: "月份", value: "本月" } })
  expect(result).toMatchObject({ count: 4, scanned: 5, total: "1199.8" })
  expect(Papa.parse(result.csv, { delimiter: "," }).data).toEqual([
    ["部门", "行数", "金额合计"], ["一部", "2", "0.3"], ["二部,销售", "1", "1200.5"], ["三部\n值班", "1", "-1"],
  ])
})

it("按日期前缀筛选，文本列防公式，负数仍是数值", () => {
  const text = "日期,部门,金额\n2026-12-01, =SUM(A1),-12.6\n2026-11-30,一部,8"
  const result = summarizeTable([{ path, text }], { ...options, filter: { column: "日期", value: "2026-12", match: "prefix" } })
  expect(result.csv).toContain("' =SUM(A1),1,-12.6")
  expect(summarizeTable([{ path, text }], { sum: "金额" }).total).toBe("-4.6")
  expect(() => summarizeTable([{ path, text }], { ...options, filter: { column: "日期", value: "2026-12" } })).toThrow("没有符合")
  expect(safeSpreadsheet("x.tsv", "内容\t金额\n\u200B+CMD\t-1")).toContain("'\u200B+CMD\t-1")
  expect(safeSpreadsheet(path, "A,B\n普通,2")).toBe("A,B\n普通,2")
  expect(safeSpreadsheet("demo.md", "=1+1")).toBe("=1+1")
})

it.each([
  ["部门,金额, 金额\n一部,1,2", "列名"],
  ["部门,元\n一部,2", "缺少指定列"],
  ["部门,金额\n一部,1\n二部,", "第 3 行"],
  ["部门,金额\n一部,1\n\n二部,3", "列数"],
  ["部门,金额\n一部,=2*7", "第 2 行"],
  ['部门,金额\n一部,"12,34"', "第 2 行"],
  ['部门,金额\n一部,"1', "引号"],
])("不静默跳过无法汇总的行和列 %#", (text, message) => {
  expect(() => summarizeTable([{ path, text }], options)).toThrow(message)
})
