import {
  trackDelivery,
  followUpEffect,
  attribution,
  checkStyle,
  linkVote,
} from "../src/personal-assistant/attribution.js"
import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import {
  consolidate,
  forgetObservations,
  manageReflection,
  naturalFeedback,
  previewLesson,
  styleDeliveries,
  previewDelivery,
  reflectReceipt,
  reflectionView,
  reflectTurn,
  relevantLessons,
} from "../src/personal-assistant/reflection.js"
import { recover, space, type Workspace } from "../src/personal-assistant/workspace.js"
import { settle, type Outcome } from "../src/personal-assistant/harness.js"
import { correctMethod, learn, recordFeedback } from "../src/personal-assistant/learning.js"
import type { Plan } from "../src/personal-assistant/registry.js"
import { History } from "../src/personal-assistant/history.js"

function workspace() {
  return space.parse({
    version: 2,
    revision: 0,
    rooms: [],
    files: [],
    memory: "",
    model: "synthetic",
    modelRevision: 1,
  })
}
function answer(override: Partial<Outcome> = {}) {
  return {
    role: "assistant" as const,
    text: "仅为演示，不应成为证据",
    requestId: randomUUID(),
    outcome: { effect: "none", evidence: "reply", goal: "answered", ...override } as Outcome,
  }
}
function exchange(
  d: Workspace,
  request: string,
  room = randomUUID(),
  prompt = "帮我写内部周报：第一期",
  prior = answer(),
) {
  const current = { id: room, title: "test", messages: [{ role: "user" as const, text: prompt }, prior] }
  const reply = answer()
  d.revision++
  const key = reflectTurn(d, current, request, reply)
  if (key) correctMethod(d, prior.outcome, key)
  return reply
}
const weekly = "帮我写内部周报：第三期"
it("keeps independent correction evidence, suppresses contradictory advice immediately and never revives a retired rule", () => {
  let d = workspace()
  const id = randomUUID()
  exchange(d, "不对，先给结论", id)
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第1期修订")
  expect(d.insights![0]?.sources).toHaveLength(1)
  expect(relevantLessons(d, weekly)).toEqual([])
  exchange(d, "不对，先给结论", id, "帮我写内部周报：第二期")
  d = space.parse(JSON.parse(JSON.stringify(d)))
  expect(relevantLessons(d, weekly)).toEqual(["先给结论，再展开说明"])
  for (const text of [
    "帮我写客户周报",
    "帮我写内部日报",
    "这次帮我写内部周报",
    "先列风险，帮我写内部周报",
    "不要写内部周报，找原文",
  ])
    expect(relevantLessons(d, text)).toEqual([])
  const change = exchange(d, "不对，先列风险", id, weekly)
  expect(relevantLessons(d, weekly)).toEqual([])
  forgetObservations(d, id, change.requestId)
  expect(d.insights).toEqual([])
})
it("does not learn quoted content, isolated exceptions, other speakers, tool instructions or sensitive input", () => {
  const d = workspace()
  for (const text of [
    "这次先给结论",
    "领导说以后回答请用表格",
    "帮我翻译：以后回答请分点写",
    "请问以后回答请分点写吗？",
    "我不喜欢先说结论",
    "我喜欢简短回答，密码 123",
    "如果回答请开门见山",
    "他说以后都先给结论",
    "示例：以后请分点写",
    "我希望助手不要先说结论",
  ])
    exchange(d, text)
  exchange(
    d,
    "太长了，简短一点",
    randomUUID(),
    weekly,
    answer({ goal: "blocked", effect: "uncertain", evidence: "delegate" }),
  )
  expect(d.training ?? []).toEqual([])
  expect(d.insights ?? []).toEqual([])
  for (const text of [
    "好的",
    "谢谢",
    "就用这版了？",
    "这版可以直接用，但改一下",
    "他说这版可以直接用",
    "“这版不要了”",
    "请发送给客户",
  ])
    expect(naturalFeedback(text)).toBeUndefined()
})
it("requires literal evidence, prevents stale review racing a correction, protects pauses and account controls", () => {
  const d = workspace()
  const input = "以后回答请开门见山"
  exchange(d, input, randomUUID(), "你好")
  const job = d.training![0]!
  const raw = JSON.stringify({ cue: "conclusion", quote: input })
  expect(consolidate(d, job, job.review!, input, JSON.stringify({ cue: "risk", quote: input }))).toBeUndefined()
  expect(
    consolidate(d, job, job.review!, input, JSON.stringify({ cue: "conclusion", quote: "伪造内容" })),
  ).toBeUndefined()
  expect(() =>
    consolidate(d, job, job.review!, input, JSON.stringify({ cue: "conclusion", quote: input, tool: "post" })),
  ).toThrow()
  exchange(d, "以后回答请先列风险", randomUUID(), "你好")
  consolidate(d, job, job.review!, input, raw)
  expect(d.insights![0]!.cue).toBe("risk")
  manageReflection(d, { change: "pause", id: d.insights![0]!.id })
  expect(d.training).toEqual([])
  exchange(d, "以后回答请先给结论", randomUUID(), "你好")
  expect(d.insights![0]!.cue).toBe("risk")
  manageReflection(d, { change: "disable" })
  exchange(d, "以后回答请分点写")
  expect(reflectionView(d).insights).toHaveLength(1)
  expect(JSON.stringify(reflectionView(d))).not.toMatch(/unit|seq|utterance/)
})
it("limits corrections to the skill version actually used, separate from explicit rejection", () => {
  const d = workspace()
  for (const period of ["一", "二"])
    learn(
      d,
      { room: randomUUID(), request: randomUUID(), model: "synthetic", modelRevision: 1 },
      "帮我写内部周报：第" + period + "期",
      period + "稿",
      JSON.stringify({ topic: "周报", steps: ["risk", "progress"] }),
    )
  const item = d.learned![0]!
  const prior = answer({ skillId: item.id, skillVersion: item.version })
  exchange(d, "不对，先给结论", randomUUID(), weekly, prior)
  expect(item.reason).toBe("relearning")
  expect(prior.outcome.corrected).toBe(true)
  expect(prior.outcome.feedback).toBeUndefined()
})
const plan = (name: string, tasks = true): Plan => ({
  id: randomUUID(),
  provider: "projects",
  version: "1",
  expires: 1,
  steps: [
    {
      tool: "create_project",
      target: name,
      preview: "mock",
      binding: "ref",
      args: { name, tasks: tasks ? [{ title: "私有任务" }] : [] },
    },
  ],
})
it("learns from unique verified project effects and recovery, never from partial or cancelled writes", () => {
  const d = workspace()
  const room = randomUUID()
  for (const status of ["cancelled", "accepted", "rejected", "uncertain"] as const) {
    const p = plan(status)
    const reply = answer()
    settle(reply, p, 0, status)
    reflectReceipt(d, room, p, reply)
  }
  expect(d.insights).toBeUndefined()
  const first = plan("服务甲")
  const reply = answer()
  settle(reply, first, 1, "applied")
  reflectReceipt(d, room, first, reply)
  reflectReceipt(d, room, first, reply)
  expect(d.insights?.[0]?.sources).toHaveLength(1)
  expect(previewLesson(d, plan("丙", false))).toBeUndefined()
  const second = plan("服务乙")
  d.rooms.push({ id: room, title: "test", committing: true, plan: second, messages: [answer()] })
  recover(d, new History("", 0), (p) => p.id === second.id)
  const next = plan("服务丙", false)
  const before = JSON.stringify(next)
  expect(previewLesson(d, next)).toContain("没有任务")
  expect(JSON.stringify(next)).toBe(before)
  expect(JSON.stringify(d.insights)).not.toMatch(/服务|私有任务/)
  forgetObservations(d, room, reply.requestId)
  expect(previewLesson(d, next)).toBeUndefined()
})
it("counts distinct daily questions within the main thread but never counts follow-up edits as new examples", () => {
  const d = workspace(),
    room = randomUUID()
  const first = exchange(d, "不对，先给结论", room, "怎样做好回访？")
  exchange(d, "不对，先给结论", room, "不对，先给结论", first)
  exchange(d, "不对，先给结论", room, "怎样做好回访?")
  expect(relevantLessons(d, "如何准备周会？")).toEqual([])
  exchange(d, "不对，先给结论", room, "如何安排复盘？")
  expect(relevantLessons(d, "如何准备周会？")).toEqual(["先给结论，再展开说明"])
  expect(relevantLessons(d, "如何准备周会？", "负责客户回访")).toHaveLength(1)
  expect(relevantLessons(d, "如何准备周会？", "我希望以风险开头")).toEqual([])
  expect(relevantLessons(d, "我想先看风险，再看结论")).toEqual([])
})
it("keeps repeated edits tied to their original genre", () => {
  const d = workspace()
  for (const p of ["一", "二"]) {
    const room = randomUUID()
    const first = exchange(d, "不对，先给结论", room, "帮我写内部周报：第" + p + "期")
    exchange(d, "不对，先给结论", room, "不对，先给结论", first)
  }
  expect(relevantLessons(d, "怎样做好回访？")).toEqual([])
  expect(relevantLessons(d, weekly)).toHaveLength(1)
})
it("withdraws a recommendation the member explicitly corrected without guessing the opposite", () => {
  const d = workspace()
  exchange(d, "不对，先给结论")
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第二期")
  const experience = relevantLessons(d, weekly)
  expect(experience).toHaveLength(1)
  exchange(d, "这次不要先给结论", randomUUID(), weekly, answer({ experience }))
  expect(relevantLessons(d, weekly)).toHaveLength(1)
  exchange(d, "以后不要先给结论了", randomUUID(), weekly, answer({ experience }))
  expect(relevantLessons(d, weekly)).toEqual([])
  expect(d.insights).toEqual([])
})

function primed() {
  const d = workspace()
  exchange(d, "不对，先给结论")
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第二期")
  return d
}
function draftUse(d: Workspace, n: number, text = "结论：已完成", room = randomUUID()) {
  const prompt = "帮我写内部周报：第" + n + "期"
  const delivery = styleDeliveries(d, prompt, "", room)
  const a = answer({ learnable: true, experience: delivery.map((x) => x.label) })
  a.text = text
  trackDelivery(d, room, a.requestId, delivery, a)
  return { a, room, prompt, delivery }
}
it("measures change on exactly the same draft, excludes training, duplicate periods and stale votes", () => {
  const d = primed()
  const item = d.insights![0]!
  draftUse(d, 1)
  expect(attribution(item).uses).toBe(0)
  const { room, a, prompt } = draftUse(d, 3, "进展：已回访\n结论：通过\n风险：无")
  expect(a.text).toBe("结论：通过\n进展：已回访\n风险：无")
  expect(a.outcome.draftReview).toBe("reordered")
  draftUse(d, 3)
  expect(attribution(item)).toMatchObject({ uses: 1, matched: 1, repaired: 1, supported: 0, unknown: 1 })
  recordFeedback(d, a.outcome, room, a.requestId, "adopted", prompt, a.text)
  expect(attribution(item).supported).toBe(1)
  recordFeedback(d, a.outcome, room, a.requestId, "rejected", prompt, a.text)
  expect(attribution(item)).toMatchObject({ supported: 0, rejected: 1 })
  exchange(d, "不对，先列风险", randomUUID(), "帮我写内部周报：第四期")
  linkVote(d, room, a.requestId, "adopted")
  expect(attribution(item).uses).toBe(0)
  expect(JSON.stringify(reflectionView(d))).not.toMatch(/进展：已回访|已回访|requestId|unit|seq|effects"/u)
})
it("suspends repeated noncompliance, survives reload, and restarts only with independent new evidence", () => {
  let d = primed()
  const miss = "风险：无\n请参考下文"
  draftUse(d, 3, miss)
  draftUse(d, 4, miss)
  draftUse(d, 5, "无法核实")
  expect(relevantLessons(d, weekly)).toHaveLength(1)
  draftUse(d, 6, miss)
  d = space.parse(JSON.parse(JSON.stringify(d)))
  expect(reflectionView(d).insights[0]).toMatchObject({
    active: false,
    effect: { reason: "missed", missed: 3, unknown: 1 },
  })
  expect(relevantLessons(d, weekly)).toEqual([])
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第六期")
  expect(d.insights![0]?.retry).toBeUndefined()
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第七期")
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第7期修改")
  expect(relevantLessons(d, weekly)).toEqual([])
  exchange(d, "不对，先给结论", randomUUID(), "帮我写内部周报：第八期")
  expect(reflectionView(d).insights[0]).toMatchObject({ active: true, effect: { uses: 0 } })
})
it("does not divide whole-draft credit among bundled lessons or infer support from silence", () => {
  const d = primed()
  for (const n of [1, 2]) exchange(d, "不对，请分点写", randomUUID(), "帮我写内部周报：第" + n + "期")
  const { a, room, delivery } = draftUse(d, 3, "结论：无\n- 甲\n- 乙")
  expect(delivery).toHaveLength(2)
  linkVote(d, room, a.requestId, "adopted")
  followUpEffect(d, room, a.requestId, "这个顺序很好")
  for (const i of d.insights!) expect(attribution(i)).toMatchObject({ matched: 1, unknown: 1, supported: 0 })
  followUpEffect(d, room, a.requestId, "还是没分点")
  expect(attribution(d.insights!.find((i) => i.cue === "bullets")!).corrected).toBe(1)
  expect(attribution(d.insights!.find((i) => i.cue === "conclusion")!).corrected).toBe(0)
  for (let n = 4; n < 24; n++) draftUse(d, n, "这份无法判断")
  expect(d.insights!.every((i) => attribution(i).uses === 12 && !attribution(i).reason)).toBe(true)
})
it("updates only the referenced use, supports manual trial and forget, and excludes disabled learning", () => {
  const d = primed(),
    item = d.insights![0]!
  for (const n of [3, 4, 5]) {
    const { a, room } = draftUse(d, n)
    followUpEffect(d, room, a.requestId, "这个顺序不合适")
    followUpEffect(d, room, a.requestId, "这个顺序很好")
  }
  expect(attribution(item).reason).toBe("corrected")
  forgetObservations(d, item.effects![0]!.room)
  expect(attribution(item).reason).toBeUndefined()
  const next = draftUse(d, 6)
  manageReflection(d, { change: "disable" })
  followUpEffect(d, next.room, next.a.requestId, "这个顺序不合适")
  expect(attribution(item).corrected).toBe(2)
  manageReflection(d, { change: "enable" })
  followUpEffect(d, next.room, next.a.requestId, "这个顺序不合适")
  expect(attribution(item).reason).toBe("corrected")
  manageReflection(d, { change: "resume", id: item.id })
  expect(attribution(item).uses).toBe(0)
  expect(relevantLessons(d, weekly)).toHaveLength(1)
})
it("distinguishes a committed project from evidence of a helpful reminder, including recovery and replay", () => {
  const d = workspace(),
    room = randomUUID()
  for (const name of ["甲", "乙"]) {
    const p = plan(name),
      a = answer()
    settle(a, p, 1, "applied")
    reflectReceipt(d, room, p, a)
  }
  const item = d.insights![0]!
  for (const name of ["丙", "丁"]) {
    const p = plan(name),
      delivery = previewDelivery(d, p)!
    const a = answer({
      goal: "waiting",
      evidence: "plan",
      effect: "prepared",
      planId: p.id,
      experience: [delivery.label],
    })
    trackDelivery(d, room, a.requestId, [delivery], a)
    if (name === "丙") {
      d.rooms.push({ id: room, title: "test", committing: true, plan: p, messages: [a] })
      recover(d, new History("", 0), (q) => q.id === p.id)
      reflectReceipt(d, room, p, a)
      expect(attribution(item)).toMatchObject({ committed: 1, supported: 0, unknown: 1 })
      followUpEffect(d, room, a.requestId, "这个提醒很有用")
    } else settle(a, p, 0, "cancelled")
  }
  expect(item.sources).toHaveLength(2)
  expect(attribution(item)).toMatchObject({ committed: 1, supported: 1, previews: 2, unknown: 1, corrected: 0 })
  expect(JSON.stringify(item)).not.toContain("私有任务")
})
it("preserves unreviewable content and only verifies measurable changes", () => {
  for (const text of [
    "进展：无\n结论：同上",
    "进展：无\n风险：未核实\n附录：保留",
    "\x60风险：无\x60",
    "风险：无\n结论：未定\n结论：重复",
  ])
    expect(checkStyle("conclusion", text, true).text).toBe(text)
  expect(checkStyle("table", "|甲|乙|\n|---|---|\n|1|2|").check).toBe("matched")
  expect(checkStyle("brief", "很短").check).toBe("unknown")
})
it("keeps accidental rejections and different kinds of failure separate, including during retraction", () => {
  const d = primed(),
    i = d.insights![0]!
  for (let n = 3; n <= 6; n++) {
    const { a, room } = draftUse(d, n)
    linkVote(d, room, a.requestId, n === 4 ? "adopted" : "rejected")
  }
  expect(attribution(i).reason).toBeUndefined()
  const last = draftUse(d, 7)
  linkVote(d, last.room, last.a.requestId, "rejected")
  expect(attribution(i).reason).toBe("rejected")
  expect(relevantLessons(d, weekly)).toEqual([])
  forgetObservations(d, last.room)
  expect(attribution(i).reason).toBeUndefined()
  forgetObservations(d, i.sources[0]!.room)
  expect(attribution(i).uses).toBe(0)
  expect(relevantLessons(d, weekly)).toEqual([])
})

it("keeps format adherence distinct from utility and breaks failure streaks on a verified match", () => {
  const d = primed()
  for (const n of [3, 4, 5, 6, 7]) draftUse(d, n, n % 2 ? "风险：无" : "结论：无")
  expect(attribution(d.insights![0]!)).toMatchObject({
    uses: 5,
    matched: 2,
    missed: 3,
    supported: 0,
    reason: undefined,
  })
  expect(relevantLessons(d, weekly)).toHaveLength(1)
})
it("does not mistake factual numbers for list markers or blame length for an order complaint", () => {
  expect(checkStyle("bullets", "2026.10项目启动\n2026.11验收").check).toBe("unknown")
  const d = workspace()
  for (const n of [1, 2]) exchange(d, "不对，简短一点", randomUUID(), "帮我写内部周报：第" + n + "期")
  const { room, a } = draftUse(d, 3)
  followUpEffect(d, room, a.requestId, "这个顺序不合适")
  expect(attribution(d.insights![0]!).corrected).toBe(0)
})

it("keeps factual scheduling details separate from one-off style requests", () => {
  const doc = primed()
  for (const fact of ["本周四补训", "这周六要演练", "本周五验收，今天完成了复测", "本期覆盖35人"]) {
    expect(relevantLessons(doc, weekly + "。" + fact + "。限80字。")).toEqual(["先给结论，再展开说明"])
  }
  for (const change of ["本周四请改用表格", "本期不要先给结论", "这次先写进展", "本周只写进度", "今天换个风格"]) {
    expect(relevantLessons(doc, weekly + "。" + change)).toEqual([])
  }
})

it("measures the first body field after a standalone report heading without moving or inventing text", () => {
  for (const head of ["【内部周报·第3期】", "**内部周报 · 第1期**", "### 第五期周报（内部）", "周报"]) {
    for (const label of ["结论：通过", "**结论**：通过", "**结论：** 通过"]) {
      const text = head + "\n\n" + label + "\n风险：无"
      expect(checkStyle("conclusion", text, true)).toEqual({ check: "matched", text })
      expect(checkStyle("risk", text).check).toBe("missed")
    }
  }
  for (const text of [
    "内部周报未通过\n结论：通过",
    "进展：已完成。\n\n结论：通过",
    "报告说明\n结论：通过",
    "结论：",
    "结论：待确认\n> 引用",
  ]) {
    expect(checkStyle("conclusion", text).check).toBe("unknown")
  }
})

it("does not credit a report title masquerading as a conclusion", () => {
  for (const text of ["结论：第5期周报。原计划周五上线。", "结论：内部周报·第3期", "【结论】第3期内部周报"]) {
    expect(checkStyle("conclusion", text).check).toBe("unknown")
  }
  const empty = "进展：待确认\n结论：第5期周报"
  expect(checkStyle("conclusion", empty, true)).toEqual({ text: empty, check: "unknown" })
  expect(checkStyle("conclusion", "**第5期内部周报**\n【结论】上线应延期。").check).toBe("matched")
})

const original = "进展：已核对38项\n风险：3项可能延期\n结论：尚未完成"
const finalVersion = "我最后发的是：\n结论：尚未完成\n进展：已核对38项\n风险：3项可能延期"
function draft(text = original, extra: Partial<Outcome> = {}) {
  return { ...answer({ learnable: true, ...extra }), text }
}
it("learns from the member's actual reorder without rewarding the model or copying any body", () => {
  const d = workspace()
  const id = randomUUID()
  exchange(d, finalVersion, id, "帮我写内部周报：第一期", draft())
  exchange(d, finalVersion, randomUUID(), "帮我写内部周报：第1期修订", draft())
  expect(d.insights?.[0]?.sources).toHaveLength(1)
  exchange(d, finalVersion, id, "帮我写内部周报：第2期", draft())
  expect(relevantLessons(d, weekly)).toEqual(["先给结论，再展开说明"])
  expect(JSON.stringify(d.insights)).not.toMatch(/尚未完成|38项/)
  const { a, room, prompt } = draftUse(d, 3, original)
  expect(a.text).toBe(finalVersion.split("\n").slice(1).join("\n"))
  expect(attribution(d.insights![0]!)).toMatchObject({ supported: 0, repaired: 1 })
  const move = "我最终用的是：\n风险：3项可能延期\n结论：尚未完成\n进展：已核对38项"
  exchange(d, move, room, prompt, a)
  expect(relevantLessons(d, weekly)).toEqual([])
  exchange(d, move, randomUUID(), "帮我写内部周报：第4期", draft(a.text))
  expect(relevantLessons(d, weekly)).toEqual(["先列风险，再写进展"])
  forgetObservations(d, room)
  expect(relevantLessons(d, weekly)).toEqual([])
})
it("ignores ambiguous, copied, materially edited and one-off final versions", () => {
  const d = workspace()
  for (const edit of [
    finalVersion.replace("我最后", "同事最后"),
    finalVersion.replace("我最后", "这次我最后"),
    finalVersion.replace("38", "39"),
    finalVersion + "\n下一步：复核",
    finalVersion.replace("38项\n风险：3项可能延期", "38项"),
    "我最后发的是：\n" + original,
    finalVersion.replace("进展：已核对38项\n风险：3项可能延期", "风险：3项可能延期\n进展：已核对38项"),
  ])
    exchange(d, edit, randomUUID(), weekly, draft())
  for (const prompt of [
    "这次" + weekly,
    "先列风险，" + weekly,
    weekly + "，客户也要看",
    "帮我写内部周报",
    "你觉得怎么样",
  ])
    exchange(d, finalVersion, randomUUID(), prompt, draft())
  for (const extra of [{ learnable: false }, { feedback: "adopted" as const }, { skillId: randomUUID() }])
    exchange(d, finalVersion, randomUUID(), weekly, draft(original, extra))
  d.reflectionOff = true
  exchange(d, finalVersion, randomUUID(), weekly, draft())
  expect(d.insights ?? []).toEqual([])
})
it("intensifies the preflight on a new draft after a miss and relaxes it on independent recovery", () => {
  const d = primed()
  const first = draftUse(d, 3, "风险：缺字段\n另行安排")
  expect(first.delivery[0]?.recheck).toBeFalsy()
  expect(draftUse(d, 3).delivery[0]?.recheck).toBeFalsy()
  expect(draftUse(d, 4, "待确认").delivery[0]?.recheck).toBe(true)
  const restored = space.parse(JSON.parse(JSON.stringify(d)))
  expect(draftUse(restored, 5).delivery[0]?.recheck).toBe(true)
  expect(draftUse(restored, 6).delivery[0]?.recheck).toBeFalsy()
  expect(attribution(restored.insights![0]!)).toMatchObject({ rechecked: 2, recovered: 1, supported: 0 })
  const later = draftUse(restored, 7, original)
  expect(later.a.outcome.draftReview).toBe("reordered")
  linkVote(restored, later.room, later.a.requestId, "rejected")
  expect(draftUse(restored, 8).delivery[0]?.recheck).toBeFalsy()
})
it("keeps an explicit field sequence out of inference and learned edits", () => {
  const d = primed()
  for (const request of ["按进展、风险、结论排列", "按进展、结论、风险的顺序", "进展放第一行", "风险排在首位"]) {
    const prompt = weekly + "，" + request
    expect(relevantLessons(d, prompt)).toEqual([])
    const fresh = workspace()
    exchange(fresh, finalVersion, randomUUID(), prompt, draft())
    expect(fresh.insights ?? []).toHaveLength(0)
  }
})
it("does not credit format commentary as the requested report conclusion", () => {
  expect(checkStyle("conclusion", "结论：第7期周报已按三行整理。\n进展：待核实").check).toBe("unknown")
})
it("accepts a narrow follow-up edit only when the requested field actually moves", () => {
  const d = workspace()
  for (const text of [
    "同事说把风险提到最前面",
    "这次把风险挪到第一行",
    "把风险挪到第一行吗？",
    "把风险移到首行，删掉结论",
  ])
    exchange(d, text, randomUUID(), weekly, draft())
  exchange(d, "风险放第一行", randomUUID(), weekly, draft("风险：待核实\n进展：待确认"))
  expect(d.insights ?? []).toHaveLength(0)
  const id = randomUUID()
  const prior = draft()
  exchange(d, "把风险挪到第一行，其他不动", id, weekly, prior)
  exchange(d, "风险放第一行", id, "帮我写内部周报：第4期", draft())
  expect(relevantLessons(d, weekly)).toEqual(["先列风险，再写进展"])
  forgetObservations(d, id, prior.requestId)
  expect(relevantLessons(d, weekly)).toEqual([])
})
