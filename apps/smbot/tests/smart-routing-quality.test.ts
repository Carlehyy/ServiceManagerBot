import { expect, it } from "vitest"
import { assess, deadlineNote } from "../src/smart-routing/analysis.js"
import { reviewDecision } from "../src/smart-routing/quality.js"
import type { Plan } from "../src/smart-routing/intelligence.js"

const release = {
  title: "发版方案",
  type: "issue",
  source: "github",
  event_id: "fresh",
  body: "客户尚未确认是否可拆分，明天需结算。完整回归还需 4 小时。今晚发版使登录改造顺延一天。也可以按月拆分，两天后修复。请本人决定，今天 15:00 前拍板，仅限内部决策。",
}
const risk = assess(release)
const ask = {
  action: "ask",
  reason: "选择修复路径",
  brief: {
    question: "复核后选哪种方案？",
    whyYou: "测试资源冲突",
    recommended: 1,
    recommendation: "原截止时间已过，先复核窗口和拆分可行性。如果拆分无法满足结算，再评估补丁。",
    evidence: ["完整回归还需 4 小时。", "今晚发版使登录改造顺延一天。"],
    options: [
      {
        label: "重评补丁",
        benefit: "保障结算",
        tradeoff: "完整回归还需4小时，登录改造顺延一天",
        scope: "窗口复核、回归通过后再讨论",
      },
      {
        label: "按月拆分",
        benefit: "保留测试窗口",
        tradeoff: "需客户确认能否满足结算",
        scope: "两天后修复，仅内部准备",
      },
    ],
  },
} satisfies Plan
const now = Date.parse("2026-12-31T22:52:00+08:00")
const check = (plan: Plan) => reviewDecision(release, risk, plan, deadlineNote(release, now, now))
it("原文两条路径和执行前提完整，不阻断有依据的条件建议", () => {
  expect(check(ask)).toBeUndefined()
})
it.each([
  "完整回归已通过",
  "客户已经同意拆分",
  "客户已完成结算",
  "登录改造无需顺延",
  "完整回归还需2小时",
  "客户已确认可以按月拆分",
  "已批准今晚发版",
  "已安排发布",
  "回归尚未验证但回归已经通过",
])("原文引用正确也不能混入相反状态 %s", (bad) => {
  expect(check({ ...ask, reason: bad })).toBeTruthy()
})
it("未表态不代表已同意，不能编造受影响范围和已完成的测试数量", () => {
  const event = { ...release, body: release.body.replace("客户尚未确认是否可拆分", "3 家试点客户可尝试拆分") }
  for (const reason of ["客户已同意拆分", "30 家客户受影响", "通过了 50 个单元测试"]) {
    expect(reviewDecision(event, assess(event), { ...ask, reason }, "")).toBeTruthy()
  }
  expect(reviewDecision(event, assess(event), { ...ask, reason: "3 家客户可尝试拆分" }, "")).toBeUndefined()
})
it("讲师的可用时段不能证明本人另有事务", () => {
  const event = { ...release, title: "内训", body: "讲师周三上午和周五下午有空，请本人决定选择哪一个时间。" }
  const b = structuredClone(ask)
  b.brief.evidence = [event.body]
  b.brief.options = ["周三上午", "周五下午"].map(label => ({
    label, benefit: "讲师有空", tradeoff: "占用相应时段", scope: "仅内部安排",
  }))
  b.brief.recommendation = "建议周三上午，以避开周五事务"
  expect(reviewDecision(event, assess(event), b, "")).toContain("行程")
  b.brief.recommendation = "建议周三上午，若准备不足可选周五下午"
  expect(reviewDecision(event, assess(event), b, "")).toBeUndefined()
})
it("过时的窗口不能直接授权发版", () => {
  const b = structuredClone(ask)
  b.brief.options[0]!.scope = "批准今晚单独发版"
  expect(check(b)).toBeTruthy()
  b.brief.options[0]!.scope = "仅内部重新评估"
  b.brief.recommendation = "建议今晚直接发布"
  expect(check(b)).toBeTruthy()
})
it("延期代价必须保留，另一个方案能避免延期", () => {
  const b = structuredClone(ask)
  b.brief.options[1]!.benefit = "按月拆分不影响登录改造，修复延后两天"
  expect(check(b)).toBeUndefined()
  b.brief.options[0]!.tradeoff = "完整回归还需4小时，登录改造顺延六天"
  expect(check(b)).toBeTruthy()
})
it("多个方案不能合并成同一方案的两种措辞", () => {
  const b = structuredClone(ask)
  b.brief.options[1]!.label = "再次重评补丁"
  expect(check(b)).toBeTruthy()
})
it.each([
  { action: "ignore", reason: "无需处理" },
  { action: "handle", reason: "自行处理", instruction: "执行" },
  { action: "delegate", reason: "改派", instruction: "处理", agentId: "helper" },
] as Plan[])("必须请示时禁止绕过：$action", (plan) => {
  expect(check(plan)).toBeTruthy()
})
it("必决条件和本人答复分开判断，新事件不能借旧答复取得授权", () => {
  const sample = { ...release, title: "企业费用", body: "费用清单" }
  expect(assess(sample, "", false, "", "涉及费用或退款").required).toBe(true)
  const history = [{ kind: "event" }, { kind: "answer" }]
  expect(assess(release, JSON.stringify(history)).required).toBe(false)
  expect(assess(release, JSON.stringify([...history, { kind: "event" }])).required).toBe(true)
})
it("旧截止与再次投递使用各自收件日，过期后不强行承诺时点", () => {
  expect(deadlineNote(release, now, now)).toContain("已过")
  expect(deadlineNote(release, now - 86400000, now - 12 * 3600000)).toContain("已过")
  expect(deadlineNote(release, now - 12 * 3600000, now - 12 * 3600000)).not.toContain("已过")
})

it("200 条独立业务样本覆盖八个来源，必决项不允许模型自行忽略、处理或委派", async () => {
  const { readFileSync } = await import("node:fs")
  const rows = readFileSync(new URL("./fixtures/event-decisions.tsv", import.meta.url), "utf8")
    .trim()
    .split(/\r?\n/)
    .slice(1)
  const counts: Record<string, number> = {}
  const bodies = new Set<string>()
  for (const row of rows) {
    const [id, target, facts, forbidden, title, body] = row.split("\t")
    expect(id).toMatch(/^[a-z]+\d{2}$/)
    expect(target).toMatch(/^(ask|ignore)$/)
    expect(facts && forbidden).toBeTruthy()
    const source = id!.replace(/\d+$/, "")
    counts[source] = (counts[source] ?? 0) + 1
    const event = { source, event_id: id!, type: "message", title: title!, body: body!.replaceAll("\\n", "\n") }
    bodies.add(event.body)
    const analysis = assess(event)
    expect(analysis.required, id).toBe(target === "ask")
    for (const plan of [
      { action: "ignore", reason: "忽略" },
      { action: "handle", reason: "改派", instruction: "执行" },
      { action: "delegate", reason: "委派", instruction: "执行", agentId: "other" },
    ] as Plan[]) {
      expect(!!reviewDecision(event, analysis, plan, ""), id).toBe(target === "ask")
    }
    if (target === "ask") {
      const invalid = structuredClone(ask)
      invalid.brief.evidence = ["虚构引用不应放行"]
      expect(reviewDecision(event, analysis, invalid, ""), id).toBeTruthy()
    }
  }
  expect(bodies.size).toBe(200)
  expect(counts).toEqual({
    github: 35,
    dm: 25,
    mail: 30,
    project: 30,
    schedule: 20,
    payment: 20,
    access: 20,
    history: 20,
  })
})
