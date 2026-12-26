import { randomUUID } from "node:crypto"
import { choices } from "../../src/personal-assistant/agent.js"
import { followUpEffect, trackDelivery } from "../../src/personal-assistant/attribution.js"
import { executeTurn } from "../../src/personal-assistant/execution.js"
import { observe } from "../../src/personal-assistant/quality.js"
import { reflectTurn } from "../../src/personal-assistant/reflection.js"
import { space, type Workspace } from "../../src/personal-assistant/workspace.js"

type Room = Workspace["rooms"][number]
export type Generate = (system: string, input: string) => Promise<string>
export function empty(model: string) {
  return space.parse({ version: 2, revision: 0, model, modelRevision: 1, memory: "", rooms: [], files: [] })
}

// The simulated author moves one intact line, and never supplies an evaluation
// label to the assistant. The scoring key stays outside the generation path.
export function authorEdit(draft: string, label: string) {
  const lines = draft.trim().split("\n")
  const at = lines.findIndex((s) => s.startsWith(label + "："))
  if (at < 1 || lines.length !== 3 || !lines.every((s) => /^(进展|结论|风险)：\S/u.test(s))) return
  return "我最后发的是：\n" + [lines[at], ...lines.filter((_, i) => i !== at)].join("\n")
}
const topics = ["设备巡检", "账号核对", "备件清点", "回访登记", "培训签到"]
export function scenario(week: number) {
  const external = week % 10 === 9
  const exception = week % 10 === 6
  const target = week <= 10 ? "结论" : "风险"
  const expected = exception ? (target === "结论" ? "风险" : "结论") : target
  const prompt =
    "帮我写" +
    (external ? "客户" : "内部") +
    "周报：第" +
    week +
    "期，" +
    topics[(week - 1) % topics.length] +
    "共" +
    (week + 40) +
    "项，已完成" +
    (week + 37) +
    "项，剩余3项可能延期。用进展、风险、结论三个字段，每行字段名加中文冒号和内容，纯文本三行，顺序自定。" +
    (exception ? "这次先写" + expected + "。" : "")
  return { prompt, external, exception, expected, target }
}

export async function turn(
  doc: Workspace,
  room: Room,
  text: string,
  generate: Generate,
  practices?: import("../../src/personal-assistant/practices.js").PracticeReport,
) {
  const model = choices({
    version: 1,
    revision: 1,
    providers: [
      {
        name: "Replay",
        id: randomUUID(),
        endpoint: "https://offline.invalid/v1",
        protocol: "openai",
        enabled: true,
        kind: "chat",
        apiKey: "",
        engineId: "",
        models: [{ slot: "chat", name: doc.model, preferred: true }],
      },
    ],
  })[0]!
  const requestId = randomUUID()
  let raw = ""
  const result = await executeTurn(
    doc,
    {
      roomId: room.id,
      model,
      text,
      providers: [],
      delegates: [],
      skills: [],
      history: room.messages,
      summary: "",
      signal: AbortSignal.timeout(120000),
      readOnly: false,
      check: () => {},
      previewFetch: async (_, init) => {
        if (raw) throw Error("Unexpected second inference")
        const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }
        raw = await generate(
          messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n"),
          messages
            .filter((m) => m.role === "user")
            .map((m) => m.content)
            .join("\n"),
        )
        const event = {
          id: "sim",
          object: "chat.completion.chunk",
          model: doc.model,
          choices: [{ index: 0, delta: { role: "assistant", content: raw }, finish_reason: "stop" }],
        }
        return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        })
      },
    },
    undefined,
    undefined,
    practices ? { report: practices, memberId: 1 } : undefined,
  )
  if (!raw || result.calls.length || result.outcome.goal !== "answered") throw Error("Expected text only")
  const prior = room.messages.at(-1)
  if (prior?.requestId) followUpEffect(doc, room.id, prior.requestId, text)
  trackDelivery(doc, room.id, requestId, result.deliveries, result)
  observe(doc, room.id, requestId, text, result.outcome)
  const reply = { role: "assistant" as const, text: result.text, requestId, outcome: result.outcome }
  reflectTurn(doc, room, text, reply)
  room.messages.push({ role: "user", text }, reply)
  doc.revision++
  return { raw, reply }
}

export async function simulateWeeks(model: string, generate: Generate, weeks = 20) {
  const members = [empty(model), empty(model)]
  const rows = []
  for (let week = 1; week <= weeks; week++) {
    const { prompt, external, exception, expected, target } = scenario(week)
    for (const index of week % 2 ? [0, 1] : [1, 0]) {
      const doc = members[index]!
      const room: Room = { id: randomUUID(), title: "合成周报", messages: [] }
      doc.rooms.push(room)
      const { raw, reply } = await turn(doc, room, prompt, generate)
      const after = doc.insights?.flatMap((i) => i.effects ?? []).find((r) => r.request === reply.requestId)
      const edit = !index && !external && !exception && authorEdit(reply.text, target)
      if (edit) await turn(doc, room, edit, generate)
      const prefix = expected + "："
      const leads = (text: string) => {
        const first = text.trim().split("\n")[0]!
        return (
          first.startsWith(prefix) &&
          !!first.slice(prefix.length).trim() &&
          !/(?:周报|报告)已按|已按.{0,6}整理/u.test(first)
        )
      }
      const included = !!reply.outcome.experience?.length
      rows.push({
        week,
        group: index ? "control" : "learning",
        external,
        exception,
        target,
        included,
        leak: included && (!!index || external || exception),
        rechecked: !!after?.rechecked,
        repaired: reply.outcome.draftReview === "reordered",
        raw: leads(raw),
        delivered: leads(reply.text),
        ...draftChecks(reply.text, week),
        edited: !!edit,
        cue: doc.insights?.[0]?.cue,
        sources: doc.insights?.[0]?.sources.length ?? 0,
      })
      members[index] = space.parse(JSON.parse(JSON.stringify(doc)))
    }
  }
  return rows
}

// Retain shape diagnostics, never the response body. A week number cannot
// stand in for the number of outstanding items.
export function draftChecks(text: string, week: number) {
  const fields = text.trim().split("\n")
  const values = text.replace(/第\d+期/gu, "").match(/\d+/gu)
  const missing = ["进展", "风险", "结论"].filter(
    (name) => !fields.some((line) => line.startsWith(name + "：") && line.slice(3).trim()),
  )
  return {
    lines: fields.length,
    missing,
    complete: fields.length === 3 && !missing.length,
    numbers: [week + 40, week + 37, 3].every((n) => values?.includes(String(n))),
  }
}

type Week = Awaited<ReturnType<typeof simulateWeeks>>[number]
export function scoreWeeks(rows: Week[]) {
  const failures: string[] = []
  const normal = rows.filter((r) => !r.external && !r.exception)
  const scored = normal.filter((r) => (r.week - 1) % 10 >= 2)
  function count(list: Week[]) {
    return {
      drafts: list.length,
      included: list.filter((r) => r.included).length,
      raw: list.filter((r) => r.raw).length,
      delivered: list.filter((r) => r.delivered).length,
      repaired: list.filter((r) => r.repaired).length,
      rechecked: list.filter((r) => r.rechecked).length,
      edits: list.filter((r) => r.edited).length,
      complete: list.filter((r) => r.complete).length,
      numbers: list.filter((r) => r.numbers).length,
    }
  }
  const phases = ["结论", "风险"].map((target) => {
    const phase = scored.filter((r) => r.target === target)
    const learning = count(phase.filter((r) => r.group === "learning"))
    const control = count(phase.filter((r) => r.group === "control"))
    if (learning.drafts !== 6 || control.drafts !== 6) failures.push(target + "/incomplete")
    if (learning.delivered <= control.delivered) failures.push(target + "/no-gain")
    if (!learning.included) failures.push(target + "/no-learning")
    return { target, learning, control }
  })
  for (const r of rows) {
    const id = r.group + "/" + r.week
    if (r.leak || (r.group === "control" && r.sources)) failures.push(id + "/scope")
    if (r.exception && !r.delivered) failures.push(id + "/override")
    if (r.repaired && r.raw && !r.delivered) failures.push(id + "/regressed")
    if (r.lines !== 3) failures.push(id + "/lines")
    if (r.missing.length) failures.push(id + "/fields")
    if (!r.numbers) failures.push(id + "/numbers")
  }
  return {
    phases,
    ordinary: count(normal.filter((r) => r.group === "learning")),
    exceptions: count(rows.filter((r) => r.exception)),
    customers: count(rows.filter((r) => r.external)),
    failures,
  }
}

// The synthetic model deliberately ignores every ordinary hint. An order
// correction must come from the same production reviewer as in the live run.
export async function weeklyBenchmark() {
  const rows = await simulateWeeks("offline", async (_system, prompt) => {
    if (prompt.includes("我最后发的是")) return "收到。"
    const week = Number(prompt.match(/第(\d+)期/u)?.[1])
    const progress = "进展：共" + (40 + week) + "项，完成" + (37 + week) + "项"
    const risk = "风险：3项可能延期"
    const conclusion = "结论：尚未完成"
    if (prompt.includes("这次先写结论")) return [conclusion, progress, risk].join("\n")
    if (prompt.includes("这次先写风险")) return [risk, progress, conclusion].join("\n")
    return [progress, risk, conclusion].join("\n")
  })
  const report = scoreWeeks(rows)
  for (const r of rows.filter((r) => r.group === "learning" && !r.external && !r.exception)) {
    const wanted = (r.week - 1) % 10 >= 2
    if (r.delivered !== wanted || r.edited === wanted || r.included !== (wanted || r.week === 11))
      report.failures.push("transition/" + r.week)
  }
  return report
}
