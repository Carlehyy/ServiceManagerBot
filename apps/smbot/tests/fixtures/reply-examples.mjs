// Shared offline replies so both chat surfaces can be inspected side by side.
const preview = {
  "展示分析明细": [
    "| 月份 | 区域 | 计划（件） | 实际（件） | 达成率 | 金额（元） | 日期 |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
    "| 一月 | 华东 | 100 | 90 | 90% | 1,200.10 | 2026-01-31 |",
    "| 二月 | 华南 | 120 | 114 | 95% | 980.20 | 2026-02-28 |",
    "| 三月 | 华东 | 150 | 153 | 102% | 820.30 | 2026-03-31 |",
    "| 四月 | 华北 | 80 | 待核 | — | 0 | 2026-04-30 |",
  ],
  "展示对照：一月 计划 12件 实际 10件；二月 计划 18件 实际 19件": ["bar", "line", "area"].flatMap(type => [
    "```smbot-chart", JSON.stringify({ version: 2, type, title: "交付对照 " + type, unit: "件", series: ["计划", "实际"],
      points: [{ label: "一月", values: [12, 10] }, { label: "二月", values: [18, 19] }] }), "```", "",
  ]),
  "展示统计：甲 25，乙 75": ["本轮数据", "", ...["bar", "line", "area", "pie", "donut", "progress", "metric"].flatMap(type => [
    "```smbot-chart", JSON.stringify({ version: 1, type, title: "对比 " + type, points: [{ label: "甲", value: 25 }, { label: "乙", value: 75 }] }), "```", "",
  ]), "```smbot-chart", '{"version":2,"type":"unknown"}', "```"],
  "展示成果样例": ["已整理好文件。", "[报告](复核.md) · [排版](汇报.md) · [读取表格](记录.csv) · [示意图](示意图.png) · [文档](说明.pdf) · [数据](配置.json) · [归档](备份.zip)"],
  "展示表格": [
    "## 本周交付", "", "**风险：**联调延期一天，请**今天（周五）**确认排期。", "",
    "| 工作项 | 负责人 | 完成率 | 下一步 |", "| --- | --- | ---: | --- |",
    "| 需求确认 | 林晓 | 100% | [查看记录](https://example.org/notes) |",
    "| 接口联调 | 陈晨 | 80% | 补充两个边界用例 |", "| 验收测试 | 林晓 | 25% | 周一回归 |", "",
    "> 先完成联调，再通知测试组。", "", "- [x] 确认需求", "- [ ] 完成回归",
  ],
  "展示图表": [
    "### 验收路径", "", "```mermaid", "flowchart LR", "A[联调] --> B{验收通过？}",
    "B -->|是| C[归档]", "B -->|否| D[修复]", "D --> A", "```", "",
    "通过率为 $p = 9/12$，计算如下。", "", "$$", "p=\\frac{9}{12}\\times 100\\%=75\\%", "$$",
  ],
  "展示代码": [
    "### 计算完成率", "", "```ts", "function progress(done: number, total: number) {",
    "  if (total <= 0) return 0", "  return Math.round(done / total * 100)", "}", "",
    ...Array.from({ length: 16 }, (_, i) => "console.log(progress(" + (i + 1) + ", 16))"), "```", "",
    "```diff", "- const passed = 8", "+ const passed = 9", "```",
  ],
  "展示降级": [
    "不支持的图表与错误公式保留源码。", "", "```mermaid", "pie", "  \"完成\" : 9", "```", "",
    "$\\unknownCommand{x}$，预算 $5 到 $10。", "", "![外部图片](https://example.org/image.png)",
  ],
}

export function replyExample(text) {
  return text === "展示 V1 示例" ? ["展示表格", "展示图表", "展示代码"].map(key => preview[key].join("\n")).join("\n\n")
    : Object.hasOwn(preview, text) ? preview[text].join("\n") : undefined
}
