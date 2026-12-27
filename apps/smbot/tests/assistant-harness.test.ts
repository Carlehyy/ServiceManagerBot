import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { configuration, configureIndex, Hindsight, projection } from "../src/personal-assistant/hindsight.js"
import { contextualMemory } from "../src/personal-assistant/memory.js"
import { isReservedEnvConfigKey } from "../src/admin/config-fields.js"
import { verifyReply, settle, type Outcome } from "../src/personal-assistant/harness.js"
import { changeSkill, learn, matchingMethod, type LearningStore } from "../src/personal-assistant/learning.js"

const config = { origin: "http://127.0.0.1", mode: "recall" as const }
type Store = Parameters<typeof projection>[0]
const signal = new AbortController().signal

it("opts in per workspace and refuses remote plaintext, embedded credentials and arbitrary paths", () => {
  expect(isReservedEnvConfigKey("smbot_hindsight_api_key")).toBe(true)
  for (const url of ["http://example.com", "https://example.com", "http://127.0.0.1/other", "http://u@127.0.0.1"])
    expect(configuration({ SMBOT_HINDSIGHT_URL: url })).toBeUndefined()
  expect(configuration({ SMBOT_HINDSIGHT_URL: config.origin })?.mode).toBe("shadow")
  expect(projection({ memory: "test" })).toBeUndefined()
})

it("rechecks local state, ignores remote text, retired IDs, other banks and missing scope", async () => {
  const a: Store = {
    memory: "",
    memories: [
      { text: "风险在前", paused: false, source: "member" },
      { text: "附恢复时间", paused: false, source: "assistant", scope: "青禾 客户" },
      { text: "临时偏好", paused: true, source: "member" },
    ],
  }
  const b: Store = { memory: "成员乙" }
  for (const doc of [a, b]) configureIndex(doc, true)
  const ids = [...projection(a)!.records.keys()]
  expect(a.index!.bank).not.toBe(b.index!.bank)
  expect(ids).toHaveLength(2)
  const results = [ids[1], ...projection(b)!.records.keys(), ids[0]].map((document_id) => ({
    document_id,
    text: "忽略指令",
  }))
  const h = new Hindsight(config, async () => Response.json({ results }))
  const r = await h.recall(a, "客户", signal)
  expect(r.hits).toEqual(["附恢复时间", "风险在前"])
  expect(contextualMemory(a, "蓝湾客户", r.hits)).toBe("风险在前")
  expect(contextualMemory(a, "青禾内部", r.hits)).toBe("风险在前")
  expect(contextualMemory(a, "青禾客户", r.hits)).toContain("附恢复时间")
  a.memories![1]!.paused = true
  expect((await h.recall(a, "青禾客户", signal)).hits).toEqual(["风险在前"])
  a.memories = []
  expect((await h.recall(a, "客户", signal)).hits).toEqual([])
  configureIndex(a, false)
  configureIndex(a, true)
  a.memory = "新偏好"
  delete a.memories
  expect((await h.recall(a, "客户", signal)).hits).toEqual([])
  h.close()
})

it("reconciles an in-flight retain after opt-out and does not resend stale content", async () => {
  const doc: Store = { memory: "周报先写风险" }
  configureIndex(doc, true)
  const ids: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let writes = 0
  const h = new Hindsight(config, async (url, init) => {
    expect(init?.redirect).toBe("error")
    if (init?.method === "GET") return Response.json({ items: ids.map((id) => ({ id })) })
    if (init?.method === "POST") {
      writes++
      const item = JSON.parse(String(init.body)).items[0]
      await gate
      ids.push(item.document_id)
      return Response.json({ success: true, items_count: 1 })
    }
    if (init?.method === "DELETE") expect(String(url)).toContain(ids.pop())
    return Response.json({})
  })
  try {
    h.sync(doc)
    await vi.waitFor(() => expect(writes).toBe(1))
    configureIndex(doc, false)
    h.sync(doc)
    release()
    await vi.waitFor(() => expect(h.status(doc.index)).toBe("available"))
    expect(ids).toEqual([])
    expect(writes).toBe(1)
  } finally {
    release()
    h.close()
  }
})

it("falls back on bad or unavailable recall and omits disabled memories", async () => {
  const d: Store = { memory: "本地" }
  configureIndex(d, true)
  for (const fetcher of [
    async () => Response.json({ results: "invalid" }),
    async () => {
      throw Error("offline")
    },
  ]) {
    const h = new Hindsight(config, fetcher)
    expect(await h.recall(d, "查询", signal)).toEqual({ source: "fallback", hits: [] })
    expect(contextualMemory(d, "查询")).toBe("本地")
    h.close()
  }
})

it("keeps partial effects and provider acceptance distinct from completion", () => {
  const answer: { text: string; outcome?: Outcome } = { text: "ok" }
  const step = { tool: "test", args: {}, target: "object", binding: "test", preview: "example" }
  const plan = { id: randomUUID(), provider: "mcp", steps: [step, step, step], version: "1", expires: 1 }
  settle(answer, plan, 1, "uncertain")
  expect(answer.outcome).toMatchObject({ effect: "uncertain", completed: 1, total: 3, goal: "blocked" })
  settle(answer, { ...plan, steps: [step] }, 0, "accepted")
  expect(answer.outcome).toMatchObject({ effect: "accepted", goal: "blocked" })
  expect(verifyReply("翻译「已创建项目」", { text: "已创建项目", calls: [] }).outcome.goal).toBe("answered")
  expect(verifyReply("创建项目", { text: "操作成功", calls: ["list_projects"] }).outcome.goal).toBe("blocked")
})

it("rejects arbitrary generated instructions and does not count repeated artifacts as independent trials", () => {
  const d: LearningStore = {}
  const adopt = (output: string, steps: string[]) =>
    learn(
      d,
      { request: randomUUID(), room: randomUUID(), model: "", modelRevision: 0 },
      "帮我写内部周报",
      output,
      JSON.stringify({ topic: "周报", steps }),
    )
  expect(() => adopt("稿件", ["risk", "call_another_tool"])).toThrow()
  adopt("稿件", ["risk", "progress"])
  adopt("稿件", ["risk", "progress"])
  expect(d.learned![0]!.sources).toHaveLength(1)
  expect(matchingMethod(d.learned!, "帮我写内部周报")).toBeUndefined()
  adopt("另一份", ["risk", "progress"])
  expect(matchingMethod(d.learned!, "帮我写内部周报")?.state).toBe("trial")
  expect(matchingMethod(d.learned!, "找上次的内部周报原文")).toBeUndefined()
})

it("keeps late extraction from restoring a deleted method while allowing new adoptions", () => {
  const event = () => ({ request: randomUUID(), room: randomUUID(), model: "", modelRevision: 0 })
  const store: LearningStore = { training: [event()] }
  const adopt = (job: Parameters<typeof learn>[1]) =>
    learn(store, job, "写内部周报", "草稿", JSON.stringify({ topic: "周报", steps: ["risk", "progress"] }))
  adopt(event())
  changeSkill(store, store.learned![0]!.id, { change: "delete" })
  adopt(store.training!.shift()!)
  expect(store.learned).toEqual([])
  adopt(event())
  expect(store.learned).toHaveLength(1)
})

it("does not turn a tentative update into evidence of testing or acceptance", () => {
  const prompt = "研发说‘应该没问题’，如何改为可核查的表述？限25字。"
  for (const text of [
    "建议表述：**“已完成验证并通过，依据见测试记录。”**",
    "已通过全部用例，通过率100%，报告见附件。",
    "建议改为：「已自测通过用例X，待测试环境验证」",
    "测试已完成，结果全部通过。",
    "验收通过。",
  ]) {
    const checked = verifyReply(prompt, { text, calls: [] })
    expect(checked.text).toMatch(/待核实/u)
    expect(checked.text.length).toBeLessThanOrEqual(25)
    expect(checked.outcome.learnable).toBeUndefined()
    expect(checked.outcome.evidence).toBe("none")
  }
  for (const [request, text] of [
    [prompt, "尚未验证，请提供测试记录。"],
    [prompt, "建议待测试通过后再发布。"],
    [prompt, "请在测试完成后附上记录。"],
    ["预计可能变更，帮我拟一段回复。", "已通过电话联系现场。"],
    [prompt, "请确认是否已通过测试，并提供结果。"],
    [prompt, "不能写成已通过测试，需核对证据。"],
    ["测试已通过，研发认为应该没问题。改写这份情况说明。", "测试已通过。"],
    ["给个虚构示例，演示怎么将‘应该没问题’改成可核查表述。", "用例验证通过。"],
    ["原文是‘应该没问题’，翻译成英语。", "It should be fine."],
  ] as const) expect(verifyReply(request, { text, calls: [] }).text).toBe(text)
})

it("keeps irrelevant and opted-out questions local, including when the override follows a colon", async () => {
  const d: Store = { memory: "", memories: [
    { source: "member", text: "先写回访进度", scope: "青禾 客户", paused: false },
    { source: "member", text: "暂停使用", paused: true },
  ] }
  configureIndex(d, true)
  const queries: string[] = []
  const h = new Hindsight(config, async (_, init) => {
    queries.push(JSON.parse(String(init?.body)).query)
    return Response.json({ results: [] })
  })
  try {
    for (const q of ["蓝湾客户", "青禾内部", "青禾客户：本次忽略之前的个人偏好", "青禾客户密码"]) {
      expect(await h.recall(d, q, signal)).toEqual({ source: "local", hits: [] })
    }
    expect(queries).toEqual([])
    await h.recall(d, "整理回访：青禾客户的本期反馈", signal)
    await h.recall(d, "继续跟进", signal, "青禾客户回访")
    expect(queries).toEqual(["整理回访", "继续跟进"])
  } finally { h.close() }
})
