import { verifyReply } from "../src/personal-assistant/harness.js"
import { limitedDraft, reviewDraft } from "../src/personal-assistant/draft-review.js"
import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { benchmark } from "./fixtures/assistant-evals.js"
import { learn, changeSkill, matchingMethod, recordFeedback, withdraw } from "../src/personal-assistant/learning.js"
import { observe, report, type Vote } from "../src/personal-assistant/quality.js"
import { space, type Workspace } from "../src/personal-assistant/workspace.js"
import type { Outcome } from "../src/personal-assistant/harness.js"

const make = (): Workspace =>
  space.parse({ version: 2, revision: 0, rooms: [], files: [], memory: "", model: "preview", modelRevision: 1 })
const room = randomUUID()
const oldRecipe = JSON.stringify({ topic: "周报", steps: ["risk", "progress"] })
const better = JSON.stringify({ topic: "周报", steps: ["conclusion", "progress"] })

function draft(doc: Workspace, n: number, extra = "", source: string = room, overrides: Partial<Outcome> = {}) {
  const text = "帮我写内部周报：第" + n + "期" + extra
  const answer = "成稿" + n + extra
  const request = randomUUID()
  const method = matchingMethod(doc.learned ?? [], text)
  const outcome: Outcome = {
    goal: "answered",
    effect: "none",
    evidence: "reply",
    learnable: true,
    skillId: method?.id,
    skillVersion: method?.version,
    ...overrides,
  }
  observe(doc, source, request, text, outcome)
  const vote = (v: Vote) => recordFeedback(doc, outcome, source, request, v, text, answer)
  function train(raw = oldRecipe) {
    vote("adopted")
    const job = doc.training!.shift()!
    learn(doc, job, text, answer, raw)
  }
  return { vote, train, outcome, request, text, answer }
}
function trial() {
  const d = make()
  draft(d, 1).train()
  draft(d, 2).train()
  expect(d.learned![0]!.state).toBe("trial")
  return d
}

it("counts eligible opportunities before skill selection, keeps unknowns and does not infer direct adoption", () => {
  const doc = make()
  expect(() => draft(doc, 1).vote("direct")).toThrow()
  draft(doc, 1, "修订").vote("adopted")
  const next = draft(doc, 2)
  next.vote("direct")
  next.vote("direct")
  draft(doc, 3)
  draft(doc, 4).vote("rejected")
  expect(report(doc).repeat).toEqual({ total: 3, direct: 1, adopted: 1, rejected: 1, unknown: 1 })
  expect(report(doc).revisions).toBe(1)
  next.vote("rejected")
  expect(report(doc).withoutSkill).toMatchObject({ total: 3, direct: 0, rejected: 2 })
  expect(() => next.vote("adopted")).toThrow()
  expect(JSON.stringify(doc.samples)).not.toMatch(/成稿|内部|周报/)
  withdraw(doc, room)
  expect(report(doc).drafts.total).toBe(0)
})

it("validates on fresh work only, then demotes when validation evidence disappears", () => {
  const d = trial()
  const first = draft(d, 3)
  first.vote("direct")
  draft(d, 3, "修订").vote("adopted")
  expect(d.learned![0]!.wins).toHaveLength(1)
  expect(d.training).toHaveLength(0)
  expect(d.learned![0]!.sources).toHaveLength(2)
  draft(d, 4).vote("adopted")
  expect(d.learned![0]).toMatchObject({ state: "active", reason: "validated" })
  first.vote("rejected")
  expect(d.learned![0]).toMatchObject({ state: "paused", reason: "lost" })
  expect(d.learned![0]!.repair).toBeUndefined()
})

it("does not recycle a rejected procedure, bridges restart and discards stale votes against its successor", () => {
  let d = trial()
  const late = draft(d, 3)
  draft(d, 4).vote("rejected")
  draft(d, 5).train()
  expect(d.learned![0]!.candidate).toBeUndefined()
  draft(d, 6).train(better)
  draft(d, 6, "二改").train(better)
  expect(d.learned![0]!.version).toBe(1)
  d = space.parse(JSON.parse(JSON.stringify(d)))
  draft(d, 7).train(better)
  const item = d.learned![0]!
  expect(item).toMatchObject({ version: 2, state: "trial", reason: "revised" })
  expect(item.instructions).toContain("结论")
  recordFeedback(d, late.outcome, room, late.request, "rejected", late.text, late.answer)
  expect(item.state).toBe("trial")
  expect(item.wins).toBeUndefined()
  draft(d, 8).vote("rejected")
  draft(d, 9).train(oldRecipe)
  draft(d, 10).train(oldRecipe)
  expect(item.version).toBe(2)
  expect(item.state).toBe("paused")
})

it("cancels stale repair after manual stop or withdrawal and keeps user edits in control", () => {
  const d = trial()
  const item = d.learned![0]!
  draft(d, 3).vote("rejected")
  const candidate = draft(d, 4)
  candidate.train(better)
  candidate.vote("rejected")
  expect(item.candidate).toBeUndefined()
  draft(d, 5).train(better)
  const pending = draft(d, 6)
  pending.vote("adopted")
  changeSkill(d, item.id, { change: "pause" })
  learn(d, d.training!.shift()!, pending.text, pending.answer, better)
  expect(item).toMatchObject({ state: "paused", reason: "manual", version: 1 })
  changeSkill(d, item.id, { change: "edit", instructions: "按负责人排序" })
  draft(d, 7).train(better)
  expect(item.instructions).toBe("按负责人排序")
  expect(item.candidate).toBeUndefined()
})

it("bounds the feedback window, excludes tool outcomes, and measures filtered retrieval separately from ranking", () => {
  const doc = make()
  for (let i = 1; i < 110; i++) draft(doc, i)
  draft(doc, 110, "", room, { retrieval: "shadow", matched: 1, recallMs: 3 })
  draft(doc, 111, "", room, { retrieval: "fallback", recallMs: 301 })
  draft(doc, 112, "", room, { retrieval: "recall", matched: 2, ranked: true, recallMs: 23 })
  draft(doc, 113, "", room, { evidence: "transaction", goal: "fulfilled", retrieval: "fallback" })
  expect(doc.samples).toHaveLength(96)
  expect(report(doc).retrieval).toMatchObject({ calls: 3, hits: 2, reordered: 1, fallback: 1, p95: 301 })
})

it("replays independent holdouts through the live context picker across six configurations", () => {
  const rows = benchmark()
  expect(rows).toHaveLength(6)
  for (const r of rows) {
    expect(r.failures).toEqual([])
    expect(r.cases).toBeGreaterThanOrEqual(30)
    expect(r.correctTriggers).toBe(["skill", "combined", "offline"].includes(r.variant) ? r.positive : 0)
  }
})

it("can replace a noisy first extraction and separates prior approvals from the trial", () => {
  const d = make()
  draft(d, 1).train()
  draft(d, 2).train(better)
  expect(d.learned![0]!.state).toBe("draft")
  draft(d, 3).train(better)
  const item = d.learned![0]!
  expect(item.instructions).toContain("结论")
  expect(item.state).toBe("trial")
  expect(item.wins).toBeUndefined()
  expect(matchingMethod([item], "这次先列风险，帮我写内部周报")).toBeUndefined()
  expect(matchingMethod([item], "帮我写内部周报")).toBe(item)
})

it("corrects only unambiguous labelled summaries and preserves every field verbatim", () => {
  const input = "进展：完成 60%\n风险：等待配件\n结论：需延期"
  expect(reviewDraft(input, "risk")?.text).toBe("风险：等待配件\n进展：完成 60%\n结论：需延期")
  expect(reviewDraft(input, undefined)).toBeUndefined()
  for (const text of ["进展：见下\n风险：无", "风险：甲\n风险：乙", "进展：甲\n续行\n风险：乙", "进展：甲\n依据：乙"]) {
    expect(reviewDraft(text, "risk")).toBeUndefined()
  }
})

it("does not certify the same reporting period twice across rooms or numeral conventions", () => {
  const d = trial()
  const item = d.learned![0]!
  draft(d, 3).vote("adopted")
  const otherRoom = randomUUID()
  const outcome: Outcome = {
    goal: "answered",
    effect: "none",
    evidence: "reply",
    learnable: true,
    skillId: item.id,
    skillVersion: item.version,
  }
  const request = randomUUID()
  observe(d, otherRoom, request, "帮我写内部周报：第三期修订", outcome)
  expect(outcome.canConfirm).toBeUndefined()
  recordFeedback(d, outcome, otherRoom, request, "adopted", "帮我写内部周报：第三期修订", "修改稿")
  expect(item.wins).toHaveLength(1)
  withdraw(d, room)
  expect(report(d).repeat.total).toBe(0)
})

it("does not treat a delegation request without an executor as a personal draft", () => {
  expect(verifyReply("委派助手整理会议纪要", { text: "未找到助手", calls: [] }).outcome.learnable).toBeFalsy()
})

it("unwraps a short draft only when it fits intact and all other text is presentation metadata", () => {
  const request = "替我拟一条内部同步，25字以内。"
  const body = "因测试环境维护推迟一天，请知悉。"
  const decorated =
    '建议表述：**"' + body + '"**（17字，含标点，未超25字限）\n\n仅在本会话提供文案，未执行任何工单操作。'
  expect(limitedDraft(request, decorated)).toBe(body)
  expect(limitedDraft(request, "建议表述：**“" + body + "”**")).toBe(body)
  expect(limitedDraft(request, decorated + "还需要确认负责人。")).toBe(decorated + "还需要确认负责人。")
  for (const input of [
    "请解释这段文字，25字以内，保留引号。",
    "简述情况。",
    "拟一段，限5字。",
    "限25字，另附操作说明。",
  ])
    expect(limitedDraft(input, decorated)).toBe(decorated)
  for (const raw of [
    body,
    "建议表述：**“" + body + "”**\n风险待确认。",
    "甲".repeat(26),
    "建议表述：**“延期”**\n\n未执行发送。",
  ])
    expect(limitedDraft(request, raw)).toBe(raw)
})

it("collapses blank separators only for an explicitly line-based plain field draft", () => {
  const input = "帮我写内部周报，三个字段，每行一个，纯文本三行"
  const spaced = "进展：已核对\n\n风险：可能延期\n\n结论：未完成"
  expect(limitedDraft(input, spaced)).toBe(spaced.replaceAll("\n\n", "\n"))
  for (const extra of ["\n\n请核对", "\n\n进展：复核中", "\n\n依据：等待回复"])
    expect(limitedDraft(input, spaced + extra)).toBe(spaced + extra)
  for (const other of ["帮我写内部周报", input + "，保留空行", input + "，分段"])
    expect(limitedDraft(other, spaced)).toBe(spaced)
})

it("counts ordinary memory queries without counting the same draft twice or changing the adoption cohort", () => {
  const d = make()
  const answer = { goal: "answered", effect: "none", evidence: "reply", retrieval: "recall" } as const
  const requestId = randomUUID()
  const writing = { ...answer, learnable: true, recallMs: 40, matched: 0 }
  observe(d, room, requestId, "帮我写内部周报：第1期", writing)
  d.rooms.push({ id: room, title: "检索", messages: [
    { role: "assistant", requestId, text: "稿件", outcome: writing },
    { role: "assistant", requestId: randomUUID(), text: "值班代号", outcome: { ...answer, matched: 2, ranked: true, recallMs: 90 } },
    { role: "assistant", requestId: randomUUID(), text: "其他项目", outcome: { ...answer, retrieval: "local" } },
  ] })
  expect(report(d).retrieval).toMatchObject({ calls: 2, hits: 1, reordered: 1, p95: 90 })
  expect(report(d).drafts.total).toBe(1)
  expect(report(d).repeat.total).toBe(0)
  d.rooms[0]!.messages.pop()
  d.rooms[0]!.messages.pop()
  expect(report(d).retrieval).toMatchObject({ calls: 1, hits: 0, p95: 40 })
})
