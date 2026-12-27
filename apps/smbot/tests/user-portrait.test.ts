import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import { expect, it, onTestFinished, vi } from "vitest"
import type { AuthService, AuthUser } from "../src/admin/auth.js"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { runtimeDataPath } from "../src/paths.js"
import { generate, sample, type Sample } from "../src/user-portrait/insights.js"
import { registerPortrait } from "../src/user-portrait/routes.js"
import { assistantPreviewFetch, seedAssistantModel } from "./fixtures/assistant-model.js"

const url = "/api/user-portrait"
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "portrait-"))
  const app = Fastify()
  const store = new DigitalEmployeeStore()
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
  registerPortrait(
    app,
    base,
    auth,
    "isolated",
    { portraitMessages: (id) => store.portraitMessages(id, agents) },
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
  return { app, user, spaces, space, infer, agents, say, read, send, base }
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
