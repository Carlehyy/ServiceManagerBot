import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import { expect, it, onTestFinished, vi } from "vitest"
import type { AuthService, AuthUser } from "../src/admin/auth.js"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import { choices, extractMethod } from "../src/personal-assistant/agent.js"
import { documentSchema } from "../src/model-config/contract.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { runtimeDataPath } from "../src/paths.js"
import { generate, sample, type Sample } from "../src/user-portrait/insights.js"
import { batch, budget, due, mergeItems } from "../src/user-portrait/automatic.js"
import { registerPortrait } from "../src/user-portrait/routes.js"
import { assistantPreviewFetch, seedAssistantModel } from "./fixtures/assistant-model.js"

const url = "/api/user-portrait"
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "portrait-"))
  const app = Fastify()
  let clock = Date.now() - 60000
  const store = new DigitalEmployeeStore(null, () => (clock += 1000) / 1000)
  const spaces = new ModelStorage(runtimeDataPath(base, "personalAssistant", "isolated"))
  const user: AuthUser = { id: 1, username: "person", role: "user", displayName: "会员", mustChangePassword: false }
  const auth = {
    pluginIdentity: (id: number) => ({ owner: "owner" + id }),
    userBySession: () => user,
  } as unknown as AuthService
  app.addHook("preHandler", async (req) => {
    req.sessionToken = "session"
    req.authUser = user
  })
  const infer = vi.fn(assistantPreviewFetch)
  const agents = ["visible"]
  const worker = registerPortrait(
    app,
    base,
    auth,
    "isolated",
    { store, portraitMessages: (id) => store.portraitMessages(id, agents) },
    { mode: "isolated", allows: (id) => id === 1 },
    infer,
  )
  onTestFinished(async () => {
    await app.close()
    store.close()
    rmSync(base, { recursive: true, force: true })
  })
  const say = (id: number, agent: string, text: string) =>
    store.startTurn(store.create(id, agent).id, text, randomUUID())
  const room = {
    id: randomUUID(),
    title: "学习",
    messages: [
      { role: "user", text: "本周准备读书会的议程" },
      { role: "assistant", text: "未经用户证实的内容" },
    ],
  }
  const space = {
    version: 2,
    owner: "owner1",
    revision: 1,
    model: "",
    modelRevision: 0,
    memory: "",
    rooms: [room],
    files: [],
  }
  spaces.write(1, space)
  const read = async () => (await app.inject({ url })).json()
  const send = (payload: object) => app.inject({ url, method: "POST", payload })
  const enable = async (index: number | null = 1) => {
    const current = await read()
    const response = await send({
      action: "auto",
      username: user.username,
      revision: current.revision,
      modelKey: current.modelKey,
      model: index === null ? null : current.choices[index].id,
    })
    expect(response.statusCode, response.body).toBe(200)
    clock = Date.now()
    return response.json()
  }
  const status = async () => (await app.inject({ url: url + "/status" })).json()
  return { app, user, spaces, space, infer, agents, say, read, send, base, worker, enable, status }
}

it("only selects the account's visible original turns, and refuses other identities", async () => {
  const { app, user, say, read, spaces, space, send, infer } = fixture()
  say(1, "visible", "准备读书会")
  say(2, "visible", "另一位用户")
  say(1, "hidden", "取消分享")
  say(1, "visible", "> 引用 · 某人\n> 他人的话")
  say(1, "visible", "更新我的密码")
  const result = await read()
  expect(result.sources.map((s: Sample) => s.text)).toEqual(["本周准备读书会的议程", "准备读书会"])
  expect(result.model).toBeUndefined()
  spaces.write(1, { ...space, owner: "changed" })
  expect((await read()).sources).toHaveLength(1)
  expect(
    (await send({ username: "other", revision: 0, modelKey: result.modelKey, selection: [result.sources[0].id] }))
      .statusCode,
  ).toBe(409)
  for (const headers of [{ authorization: "Bearer test" }, { origin: "https://other.invalid" }])
    expect((await app.inject({ url, headers })).statusCode).toBe(403)
  user.role = "admin"
  expect((await app.inject({ url })).statusCode).toBe(403)
  expect(infer).not.toHaveBeenCalled()
})

it("uses two tool-free passes only on selection, saves independently, retains the prior result on failure and revokes invisible evidence", async () => {
  const { base, read, send, say, infer, agents, user, spaces, space } = fixture()
  seedAssistantModel(base, 1)
  say(1, "visible", "准备读书会主持稿")
  say(1, "visible", "不选这条发言")
  const { sources, modelKey } = await read()
  const payload = {
    username: user.username,
    modelKey,
    revision: 0,
    selection: sources.filter((s: Sample) => s.text.includes("读书会")).map((s: Sample) => s.id),
  }
  expect((await send({ ...payload, selection: ["a".repeat(64)] })).statusCode).toBe(409)
  expect(infer).not.toHaveBeenCalled()
  const result = await send(payload)
  expect(result.statusCode, result.body).toBe(200)
  expect(result.json().items.map((i: { category: string }) => i.category)).toEqual(["focus", "discovery"])
  expect(infer).toHaveBeenCalledTimes(2)
  for (const [, init] of infer.mock.calls) {
    expect(init?.body).not.toContain("不选这条发言")
    expect(init?.body).not.toContain("未经用户证实的内容")
    expect(JSON.parse(String(init?.body)).tools ?? []).toHaveLength(0)
  }
  expect(spaces.read(1)).toEqual(space)
  expect((await send(payload)).statusCode).toBe(409)
  infer.mockRejectedValueOnce(Error("sensitive provider information"))
  const failed = await send({ ...payload, revision: 1 })
  expect(failed.statusCode).toBe(503)
  expect(failed.body).not.toContain("sensitive")
  expect(failed.json().error).toContain("无法连接模型服务")
  infer.mockResolvedValueOnce(new Response("private upstream detail", { status: 429 }))
  const limited = await send({ ...payload, revision: 1 })
  expect(limited.json().error).toContain("模型请求受限")
  expect(limited.body).not.toContain("private upstream")
  expect((await read()).items).toEqual(result.json().items)
  agents.length = 0
  expect((await read()).hidden).toBeGreaterThan(0)
  user.id = 2
  expect((await read()).items).toEqual([])
}, 30000)

it("drops unsupported, duplicate, and rejected insights and respects review order", async () => {
  const messages = sample(
    ["周一", "周二", "校对", "周一"].map((text, i) => ({
      id: String(i),
      text,
      room: i === 2 ? "b" : "a",
      source: "数字员工",
    })),
  )
  expect(messages).toHaveLength(3)
  const items = [
    { category: "focus", text: "无来源", refs: [88] },
    { category: "discovery", text: "同一会话", refs: [1, 2] },
    { category: "preference", text: "需要更正", refs: [1] },
    { category: "discovery", text: "跨会话", refs: [1, 3] },
    { category: "fact", text: "有依据", refs: [2] },
  ]
  expect(
    await generate(messages, async (_system, _data, task) =>
      JSON.stringify(task === "生成用户画像" ? { items } : { keep: [3, 2, 3, 44] }),
    ),
  ).toEqual([
    { category: "fact", text: "有依据", refs: ["1"] },
    { category: "discovery", text: "跨会话", refs: ["0", "2"] },
  ])
})

const hour = 3600000
it("does not backfill, uses the opted-in non-default model, and only acknowledges the viewed version", async () => {
  const { user, worker, read, send, say, base, spaces, space, enable, status, infer } = fixture()
  seedAssistantModel(base, 1)
  const before = randomUUID(),
    after = randomUUID()
  const old = {
    ...space,
    completed: [before],
    rooms: space.rooms.map((room) => ({
      ...room,
      messages: [room.messages[0], { ...room.messages[1], requestId: before }],
    })),
  }
  spaces.write(1, old)
  say(1, "visible", "从前的读书会")
  const now = Date.now() + 5000
  await worker.sweep(now)
  expect((await read()).auto.enabled).toBe(false)
  const first = await enable()
  expect(first.auto.model).toContain("离线备用")
  await worker.sweep(now)
  await worker.sweep(now + 7 * hour)
  expect(infer).not.toHaveBeenCalled()
  say(1, "visible", "请整理读书会方案")
  say(2, "visible", "另一账号读书会")
  say(1, "hidden", "他人读书会")
  spaces.write(1, {
    ...old,
    completed: [before, after],
    rooms: [
      ...old.rooms,
      {
        id: randomUUID(),
        title: "新话题",
        messages: [
          { role: "user", text: "读书会的新安排" },
          { role: "assistant", text: "不能进入上下文", requestId: after },
        ],
      },
    ],
  })
  await worker.sweep(now)
  await worker.sweep(now + 20000)
  expect(infer).not.toHaveBeenCalled()
  await Promise.all([worker.sweep(now + 40000), worker.sweep(now + 40000)])
  expect(infer).toHaveBeenCalledTimes(2)
  for (const [, init] of infer.mock.calls) {
    const body = JSON.parse(String(init?.body))
    expect(body.model).toBe("离线备用")
    expect(body.max_tokens ?? body.max_completion_tokens).toBeLessThanOrEqual(3072)
    expect(init?.body).toContain("请整理读书会方案")
    expect(init?.body).toContain("读书会的新安排")
    expect(init?.body).not.toMatch(/从前的|本周准备|另一账号|他人读书会|不能进入/)
  }
  const saved = await read()
  expect(saved.items.map((i: { category: string }) => i.category)).toEqual(["focus", "discovery"])
  expect(await status()).toEqual({ username: user.username, unread: true, revision: saved.revision })
  const ack = { action: "seen", username: user.username, revision: saved.revision }
  expect((await send({ ...ack, revision: first.revision })).statusCode).toBe(409)
  expect((await status()).unread).toBe(true)
  expect((await send(ack)).statusCode).toBe(200)
  expect((await status()).unread).toBe(false)
  user.id = 2
  expect((await read()).auto.enabled).toBe(false)
  user.id = 1
  await worker.sweep(now + 9 * hour)
  await worker.sweep(now + 16 * hour)
  expect(infer).toHaveBeenCalledTimes(2)
  expect((await read()).revision).toBe(saved.revision)
}, 30000)

it("persists the attempt budget, never silently changes provider, and stops on pause", async () => {
  const { base, worker, enable, say, read, infer } = fixture()
  seedAssistantModel(base, 1)
  await enable()
  say(1, "visible", "读书会进度")
  say(1, "visible", "读书会计划")
  const now = Date.now()
  await worker.sweep(now)
  infer.mockRejectedValue(Error("down"))
  await worker.sweep(now + 31000)
  expect((await read()).auto.failed).toBe(true)
  expect((await read()).auto.reason).toContain("无法连接模型服务")
  await worker.sweep(now + 2 * hour)
  expect(infer).toHaveBeenCalledTimes(1)
  await worker.sweep(now + 5 * hour)
  await worker.sweep(now + 10 * hour)
  await worker.sweep(now + 20 * hour)
  expect(infer).toHaveBeenCalledTimes(3)
  const disabled = await enable(null)
  expect(disabled.auto.enabled).toBe(false)
  await worker.sweep(now + 30 * hour)
  expect(infer).toHaveBeenCalledTimes(3)
  const enabled = await enable()
  expect(enabled.auto.next).toBeGreaterThan(now + 23 * hour)
  seedAssistantModel(base, 1)
  expect((await read()).auto.model).toBeUndefined()
  await worker.sweep(now + 31 * hour)
  await worker.sweep(now + 41 * hour)
  expect(infer).toHaveBeenCalledTimes(3)
}, 30000)

it("cancels the review when the member pauses during extraction", async () => {
  const { base, worker, enable, say, read, infer } = fixture()
  seedAssistantModel(base, 1)
  await enable()
  say(1, "visible", "本周读书会安排")
  say(1, "visible", "下周读书会安排")
  infer.mockImplementationOnce(async (...args) => {
    await enable(null)
    return assistantPreviewFetch(...args)
  })
  const now = Date.now()
  await worker.sweep(now)
  await worker.sweep(now + 60000)
  expect(infer).toHaveBeenCalledTimes(1)
  expect((await read()).auto.enabled).toBe(false)
  expect((await read()).generatedAt).toBe(0)
}, 30000)

it("bounds new and prior material and waits for quiet accounts without forgetting them", () => {
  const auto = { model: "choice", since: 1, processed: ["used"], attempts: [], pending: 2 }
  const rows = Array.from({ length: 60 }, (_, i) => ({
    room: String(i),
    source: "数字员工" as const,
    at: 20,
    id: String(i),
    text: "记录".repeat(120),
  }))
  const { selected, fresh } = batch([...rows, { ...rows[0]!, id: "used" }], auto)
  expect(fresh.size).toBe(16)
  expect(selected.length).toBe(17)
  expect(due(auto, 1, 50000)).toBe(false)
  expect(due(auto, 1, 6 * hour + 2)).toBe(true)
  expect(due(auto, 0, 7 * hour)).toBe(false)
  expect(budget({ ...auto, attempts: [0, 4 * hour, 8 * hour] }, 12 * hour).next).toBe(24 * hour)
  expect(budget({ ...auto, attempts: [0, 4 * hour, 8 * hour] }, 25 * hour).attempts).toHaveLength(2)
  const fact = { category: "fact" as const, text: "事实", refs: ["f"] }
  const old = { category: "discovery" as const, text: "准备备选", refs: ["a", "b"] }
  const same = mergeItems([old, fact], [{ ...old, refs: ["b", "a"], text: "准备备用" }], [])
  expect(same.unread).toEqual([])
  expect(same.items).toContainEqual(fact)
  expect(mergeItems(same.items, [{ ...old, refs: ["c", "d"], text: "其他发现" }], []).unread).toHaveLength(1)
})

it("manual analysis keeps its explicit scope and prevents reprocessing the same messages in the background", async () => {
  const { base, read, send, say, infer, worker, enable } = fixture()
  seedAssistantModel(base, 1)
  await enable()
  say(1, "visible", "读书会准备提纲")
  // A manual selection can be larger than a single automatic batch.
  for (let i = 0; i < 26; i++) say(1, "visible", "读书会准备场地清单" + i)
  const now = Date.now()
  await worker.sweep(now)
  const data = await read()
  const selection = data.sources.filter((s: Sample) => s.source === "数字员工").map((s: Sample) => s.id)
  const result = await send({ username: data.username, revision: data.revision, modelKey: data.modelKey, selection })
  expect(result.statusCode).toBe(200)
  expect(result.json().auto.enabled).toBe(true)
  expect(result.json().unread).toBe(false)
  await worker.sweep(now + 60000)
  await worker.sweep(now + 8 * hour)
  expect(infer).toHaveBeenCalledTimes(2)
  expect(infer.mock.calls[0]?.[1]?.body).not.toContain("本周准备读书会的议程")
}, 30000)

it("accepts a delimited reasoning prefix but rejects ambiguous or incomplete JSON without using it as evidence", async () => {
  const rows = [{ source: "数字员工" as const, id: "example", room: "room", text: "本周我正在筹备读书会" }]
  const answer = '{"items":[{"category":"focus","text":"本周筹备读书会","refs":[1]}]}'
  const infer = vi
    .fn()
    .mockResolvedValueOnce('<think>{"items":[]}</think>\n' + answer)
    .mockResolvedValueOnce('{"keep":[1]}')
  expect(await generate(rows, infer)).toEqual([{ category: "focus", text: "本周筹备读书会", refs: ["example"] }])
  expect(infer).toHaveBeenCalledTimes(2)
  for (const bad of ["<think>" + answer, answer + answer, "private upstream detail"]) {
    await expect(generate(rows, async () => bad)).rejects.toThrow("invalid_portrait_format")
  }
})

it("requests provider-enforced JSON on both GLM portrait passes without changing other assistant tasks", async () => {
  const { base, worker, infer, say, enable, read } = fixture()
  const models = new ModelStorage(runtimeDataPath(base, "modelConfig", "isolated"))
  seedAssistantModel(base, 1)
  const config = documentSchema.parse(models.read(1))
  const provider = config.providers[0]!
  provider.endpoint = "https://open.bigmodel.cn/api/coding/paas/v4"
  provider.models[1]!.name = "glm-5.4"
  models.write(1, config)
  await enable()
  say(1, "visible", "读书会分组")
  say(1, "visible", "读书会排期")
  const now = Date.now()
  await worker.sweep(now)
  await worker.sweep(now + 31000)
  expect((await read()).items).toHaveLength(2)
  expect(infer).toHaveBeenCalledTimes(2)
  for (const [, init] of infer.mock.calls) {
    expect(JSON.parse(String(init?.body)).response_format).toEqual({ type: "json_object" })
  }
  await extractMethod(
    choices(config)[1]!,
    "仅测试",
    JSON.stringify({ utterance: "整理" }),
    new AbortController().signal,
    infer,
    "反思表达偏好",
  )
  expect(JSON.parse(String(infer.mock.calls[2]?.[1]?.body)).response_format).toBeUndefined()
}, 30000)

it("allows numeric text IDs without treating malformed review IDs as approval", async () => {
  const rows = [{ source: "数字员工" as const, id: "example", room: "room", text: "本周我正在筹备读书会" }]
  const draft = '{"items":[{"category":"focus","text":"本周筹备读书会","refs":["1"]}]}'
  const run = (value: unknown) =>
    generate(
      rows,
      vi
        .fn()
        .mockResolvedValueOnce(draft)
        .mockResolvedValueOnce(JSON.stringify({ keep: [value] })),
    )
  expect(await run("1")).toEqual([{ category: "focus", text: "本周筹备读书会", refs: ["example"] }])
  for (const bad of ["1.0", "1:拟通过", true, null, "01"])
    await expect(run(bad)).rejects.toThrow("invalid_portrait_format")
})
