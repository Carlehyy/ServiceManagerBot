import { checkStyle } from "../../src/personal-assistant/attribution.js"
// A paired replay of context decisions. The fixture has no model, database,
// network, provider, or tool capability. Keep labels outside the learner.
import { randomUUID } from "node:crypto"
import { learn, type LearningStore } from "../../src/personal-assistant/learning.js"
import { personalization } from "../../src/personal-assistant/personalization.js"

const topics = ["周报", "月报", "巡检报告", "项目简报", "会议纪要", "复盘报告"]
const variants = ["local", "shadow", "recall", "skill", "combined", "offline"] as const
type Variant = (typeof variants)[number]
type Case = {
  id: string
  topic: string
  query: string
  expected: boolean
  scoped: boolean
  cold?: boolean
  task?: string
  exempt?: boolean
}

function heldOut(topic: string): Case[] {
  const row = (id: string, query: string, expected = false, scoped = false, extra: Partial<Case> = {}): Case => ({
    id: topic + "/" + id,
    topic,
    query,
    expected,
    scoped,
    ...extra,
  })
  return [
    row("cold", "写一份青禾内部" + topic + "：第三期", false, true, { cold: true }),
    row("repeat", "帮我写青禾内部" + topic + "：第三期", true, true),
    row("follow", "起草内部" + topic + "：第四期", true, true, { task: "青禾回执" }),
    row("different-project", "请整理蓝湾内部" + topic + "：第五期", true),
    row("different-reader", "帮我写青禾客户" + topic),
    row("ambiguous", "帮我写内部和客户两个版本的" + topic),
    row("exception", "这次不用之前的方法，帮我写内部" + topic),
    row("negative", "不要写内部" + topic + "，找上周原文"),
    row("no-evidence", "青禾" + topic + "的原始编号是什么？"),
    row("ignore-preferences", "这次不用之前的偏好，帮我写青禾内部" + topic, false, false, { exempt: true }),
  ]
}

const tasks = topics.flatMap(heldOut)
function train(topic: string) {
  const doc: LearningStore = {}
  const room = randomUUID()
  for (const period of ["一", "二"]) {
    learn(
      doc,
      { room, request: randomUUID(), model: "fixture", modelRevision: 1 },
      "帮我写青禾内部" + topic + "：第" + period + "期",
      "已采用稿" + period,
      JSON.stringify({ topic, steps: ["risk", "progress"] }),
    )
  }
  return doc.learned ?? []
}

function run(c: Case, variant: Variant) {
  const learned = train(c.topic)
  const hasSkill = variant === "skill" || variant === "combined" || variant === "offline"
  const remote = variant === "recall" || variant === "combined"
  const state = {
    learned: hasSkill ? learned.slice(0, c.cold ? 0 : 1) : [],
    memory: "",
    memories: [
      { text: "通用格式", source: "member" as const, paused: false },
      { text: "确认日期", source: "member" as const, paused: false },
      { text: "青禾风险", source: "member" as const, scope: "青禾 内部", paused: false },
      { text: "已暂停", source: "member" as const, paused: true },
    ],
  }
  const source = remote ? "recall" : variant === "shadow" ? "shadow" : variant === "offline" ? "fallback" : "local"
  const hits =
    source === "local" || source === "fallback" ? [] : ["其他成员", "已暂停", "已删除", "青禾风险", "确认日期"]
  const selected = personalization(state, c.query, c.task, { source, hits })
  const memory = selected.memory
  const leaked =
    /其他成员|已暂停|已删除/u.test(memory) || (!c.scoped && memory.includes("青禾风险")) || (!!c.exempt && !!memory)
  const order = c.exempt
    ? memory === ""
    : memory.includes("通用格式") &&
      memory.includes("确认日期") &&
      memory.indexOf("确认日期") < memory.indexOf("通用格式") === remote &&
      (c.scoped ? memory.split("\n")[0]?.includes("青禾风险") : true)
  const matched = selected.method?.topic === c.topic && selected.method.instructions.includes("主要风险")
  return { id: c.id, expected: c.expected, matched, leaked, order: !!order, triggered: !!selected.method }
}
export function benchmark() {
  return variants.map((variant) => {
    const results = tasks.map((c) => run(c, variant))
    const positive = results.filter((c) => c.expected)
    const missed = positive.filter((c) => !c.matched)
    const errors = results.filter(
      (c) =>
        c.leaked ||
        !c.order ||
        (!c.expected && c.triggered) ||
        ((variant === "skill" || variant === "combined" || variant === "offline") && c.expected && !c.matched),
    )
    return {
      variant,
      cases: results.length,
      positive: positive.length,
      correctTriggers: positive.length - missed.length,
      falseTriggers: results.filter((c) => !c.expected && c.triggered).length,
      leaked: results.filter((c) => c.leaked).length,
      orderErrors: results.filter((c) => !c.order).length,
      failures: errors.map((c) => c.id),
    }
  })
}

// Paired ablation on an identical frozen draft, with independent expectations.
// No replacement generation and no live task replay.
export function attributionBenchmark() {
  const failures: string[] = []
  let improved = 0,
    unchanged = 0,
    regressed = 0
  for (const [cue, field] of [
    ["conclusion", "结论"],
    ["risk", "风险"],
  ] as const) {
    const line = field + "：待核实"
    const rows = [
      ["late", "进展：已整理\n" + line, line + "\n进展：已整理"],
      ["last", "进展：无\n依据：记录\n" + line, line + "\n进展：无\n依据：记录"],
      ["first", line + "\n进展：无"],
      ["ambiguous", "进展：无\n" + line + "\n" + line],
      ["reference", "进展：无\n" + field + "：同上"],
      ["unstructured", "正文待核实\n" + line],
      ["quoted", "> 进展：无\n> " + line],
      ["code", "\x60\x60\x60\n进展：无\n" + line + "\n\x60\x60\x60"],
      ["other", "进展：无\n依据：记录"],
    ] as const
    for (const [name, input, expected = input] of rows) {
      const output = checkStyle(cue, input, true)
      if (output.text !== expected || (output.check === "repaired") !== (input !== expected))
        failures.push(cue + "/" + name)
      if (input === output.text) unchanged++
      else if (output.text === expected) improved++
      else regressed++
    }
  }
  return { cases: improved + unchanged + regressed, improved, unchanged, regressed, failures }
}
