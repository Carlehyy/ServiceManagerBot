import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import Fastify from "fastify"
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { probeModel, listModels } from "../src/model-config/probe.js"
import { runtimeDataPath } from "../src/paths.js"

vi.mock("../src/model-config/probe.js", () => ({
  probeModel: vi.fn(async () => ({ ok: true, message: "连接成功" })),
  listModels: vi.fn(async () => ["example"]),
}))
const baseDir = mkdtempSync(path.join(tmpdir(), "models-test-"))
const app = Fastify()
const url = "/api/models"
const token = randomUUID()
const secret = randomUUID()
let owner = "",
  other = "",
  admin = "",
  pending = "",
  ownerId = 0
const provider = {
  name: "test",
  kind: "chat",
  protocol: "openai",
  endpoint: "https://example.com/v1",
  enabled: true,
  models: [
    { slot: "chat", name: "first", preferred: false },
    { slot: "chat", name: "second", preferred: false },
  ],
}
const create = { action: "save", revision: 0, provider, apiKey: secret }
const put = (payload: object, cookie = owner) => app.inject({ url, method: "PUT", headers: { cookie }, payload })
const get = (cookie: string) => app.inject({ url, headers: { cookie } })
beforeAll(async () => {
  const dir = path.join(baseDir, "eabot_config")
  mkdirSync(dir)
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ bot_display_name: "测试", admin_acct: "t00900001" }))
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const pass = randomUUID()
  const env = { [ADMIN_PASSWORD_ENV]: pass }
  const auth = new AuthService({ dir, env })
  await registerAdminRoutes(app, {
    auth,
    loader,
    env,
    token,
    baseDir,
    dataMode: "isolated",
    hostDiagnostics: false,
    ports: {
      host: "127.0.0.1",
      callback: 4181,
      admin: 4182,
      ui: 3111,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
  })
  async function login(username: string) {
    let password: string = pass
    if (username !== "admin") {
      const c = auth.createPlatformUser({ username, name: "合成账号", email: username + "@example.com" })
      if (!c.ok) throw Error(c.code)
      if (username === "t00900011") ownerId = c.user.id
      if (username === "t00900013") password = c.initialPassword
      else expect(auth.changePassword(c.user.id, c.initialPassword, pass)).toBe("ok")
    }
    const result = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } })
    expect(result.statusCode).toBe(200)
    return SESSION_COOKIE + "=" + result.cookies.find((c) => c.name === SESSION_COOKIE)!.value
  }
  owner = await login("t00900011")
  other = await login("t00900012")
  pending = await login("t00900013")
  admin = await login("admin")
})
afterAll(async () => {
  await app.close()
  rmSync(baseDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
  rmSync(path.join(runtimeDataPath(baseDir, "modelConfig", "isolated"), ownerId + ".enc"), { force: true })
})

it("requires a changed-password member session, same origin writes and safe errors", async () => {
  expect((await app.inject({ url })).statusCode).toBe(401)
  for (const cookie of [pending, admin]) expect((await get(cookie)).statusCode).toBe(403)
  expect((await app.inject({ url, headers: { authorization: "Bearer " + token } })).statusCode).toBe(403)
  expect(
    (
      await app.inject({
        method: "PUT",
        url,
        headers: { cookie: owner, origin: "https://other.invalid" },
        payload: create,
      })
    ).statusCode,
  ).toBe(403)
  const bad = await app.inject({
    method: "PUT",
    url,
    headers: { cookie: owner, "content-type": "application/json" },
    payload: secret,
  })
  expect(bad.statusCode).toBe(400)
  expect(bad.body).not.toContain(secret)
  expect((await get(owner)).headers["cache-control"]).toBe("no-store")
})
it("isolates secrets, rejects stale writes and never forwards a saved key to another endpoint", async () => {
  const results = await Promise.all([put(create), put(create)])
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409])
  const read = await get(owner)
  expect(read.body).not.toContain(secret)
  expect(read.json().providers[0].hasKey).toBe(true)
  const id = read.json().providers[0].id
  expect((await get(other)).json().providers).toEqual([])
  expect((await put({ action: "delete", id, revision: 0 }, other)).statusCode).toBe(404)
  expect(probeModel).not.toHaveBeenCalled()
  const probe = (endpoint: string, action = "test") =>
    app.inject({
      method: "POST",
      url: url + "/probe",
      headers: { cookie: owner },
      payload: { id, kind: "chat", revision: 1, model: "first", protocol: "openai", endpoint, action },
    })
  expect((await probe("https://elsewhere.invalid")).statusCode).toBe(400)
  expect(probeModel).not.toHaveBeenCalled()
  expect((await probe(provider.endpoint)).json().ok).toBe(true)
  expect(probeModel).toHaveBeenCalledWith(expect.objectContaining({ apiKey: secret }))
  expect((await probe(provider.endpoint, "list")).json().models).toEqual(["example"])
  expect(listModels).toHaveBeenCalledOnce()
  const edit = { action: "save", revision: 1, provider: { ...provider, id, endpoint: "https://elsewhere.invalid" } }
  expect((await put(edit)).statusCode).toBe(400)
  expect((await put({ ...edit, apiKey: "" })).json().providers[0].hasKey).toBe(false)
  for (const [i, name] of ["first", "second"].entries()) {
    const r = await put({ action: "prefer", slot: "chat", id, name, revision: 2 + i })
    expect(r.json().providers[0].models.map((m: { preferred: boolean }) => m.preferred)).toEqual([i === 0, i === 1])
  }
  expect((await put({ action: "delete", id, revision: 4 })).json().providers).toEqual([])
})
it("rejects invalid providers and handles category-specific options, clearing and secret retention", async () => {
  for (const changes of [
    { ownerId: 1 },
    { endpoint: "https://user:pwd@example.com" },
    { endpoint: "https://example.com?key=x" },
    { kind: "decision" },
    { models: [] },
    { models: [provider.models[0], provider.models[0]] },
    { models: [{ slot: "voice", name: "example", preferred: false }] },
  ]) {
    expect((await put({ ...create, provider: { ...provider, ...changes } }, other)).statusCode).toBe(400)
  }
  let revision = 0
  for (const [kind, slot, fields] of [
    ["embedding", "embedding", {}],
    ["generation", "video", {}],
    ["decision", "decision", { threshold: 0.6, minTools: 8 }],
    ["search", "search", {}],
    ["voice", "tts", { appId: "account" }],
  ] as const) {
    const p = { ...provider, kind, ...fields, models: [{ slot, name: "example", preferred: false }] }
    const r = await put({ ...create, provider: p, revision: revision++ }, other)
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain(secret)
    if (kind === "voice") {
      const id = r.json().providers.at(-1).id
      const edit = await put({ action: "save", revision: revision++, provider: { ...p, id, appId: undefined } }, other)
      expect(edit.json().providers.at(-1).appId).toBeUndefined()
      expect(edit.json().providers.at(-1).hasKey).toBe(true)
    }
  }
})
it("validates context limits and clears preference when a model is disabled", async () => {
  const m = {
    ...provider.models[0],
    alias: "测试模型",
    maxTokens: 100,
    reasoning: "high",
    contextWindow: 99,
    apiMode: "responses",
    images: true,
  }
  const save = (model: object, revision = 0, id?: string) =>
    put({ ...create, revision, provider: { ...provider, id, models: [model] } })
  expect((await save(m)).statusCode).toBe(400)
  expect((await save({ ...m, contextWindow: 100 })).statusCode).toBe(400)
  expect((await save({ ...m, contextWindow: undefined, maxTokens: 32768 })).statusCode).toBe(400)
  expect((await save({ ...m, maxTokens: 15 })).statusCode).toBe(400)
  m.contextWindow = 2048
  const saved = (await save(m)).json().providers[0]
  expect(saved.models[0]).toMatchObject(m)
  const prefer = { action: "prefer", id: saved.id, name: m.name, slot: m.slot }
  expect((await put({ ...prefer, revision: 1 })).json().providers[0].models[0].preferred).toBe(true)
  expect((await save({ ...m, enabled: false }, 2, saved.id)).json().providers[0].models[0].preferred).toBe(false)
  expect((await put({ ...prefer, revision: 3 })).statusCode).toBe(400)
})
it("fails closed on damaged storage", async () => {
  expect((await put(create)).statusCode).toBe(200)
  writeFileSync(path.join(runtimeDataPath(baseDir, "modelConfig", "isolated"), ownerId + ".enc"), "bad")
  expect((await get(owner)).statusCode).toBe(503)
  expect((await put(create)).statusCode).toBe(503)
})

it("treats whitespace as an omitted credential and requires explicit clearing on target changes", async () => {
  const first = (await put(create)).json().providers[0]
  const edit = { action: "save", revision: 1, provider: { ...provider, id: first.id }, apiKey: "   " }
  expect((await put({ ...edit, provider: { ...edit.provider, endpoint: "https://new.invalid" } })).statusCode).toBe(400)
  expect((await put(edit)).json().providers[0].hasKey).toBe(true)
  const probe = { action: "test", id: first.id, revision: 2, kind: "chat", protocol: "openai",
    endpoint: provider.endpoint, model: "first", apiKey: " " }
  expect((await app.inject({ method: "POST", url: url + "/probe", headers: { cookie: owner }, payload: probe })).json().ok).toBe(true)
  expect(probeModel).toHaveBeenCalledWith(expect.objectContaining({ apiKey: secret }))
  expect((await put({ ...edit, revision: 2, apiKey: "" })).json().providers[0].hasKey).toBe(false)
})

it("rejects unavailable GLM thinking levels before saving or probing", async () => {
  const endpoint = "https://open.bigmodel.cn/api/paas/v4"
  const model = { slot: "chat", name: "glm-5.4", reasoning: "medium", preferred: false }
  const save = { ...create, provider: { ...provider, endpoint, models: [model] } }
  expect((await put(save)).json().error).toContain("仅支持")
  const test = { action: "test", revision: 0, kind: "chat", protocol: "openai", endpoint,
    model: model.name, reasoning: "off" }
  const result = await app.inject({ method: "POST", url: url + "/probe", headers: { cookie: owner }, payload: test })
  expect(result.json().error).toContain("仅支持")
  expect(probeModel).not.toHaveBeenCalled()
  model.reasoning = "low"
  expect((await put(save)).statusCode).toBe(200)
})

it("saves a local registration but cannot make it the cloud chat default", async () => {
  const local = { ...provider, endpoint: "http://localhost:11434/v1", protocol: "ollama" }
  const saved = (await put({ action: "save", revision: 0, provider: local })).json().providers[0]
  expect(saved.endpoint).toBe(local.endpoint)
  const result = await put({ action: "prefer", revision: 1, id: saved.id, name: "first", slot: "chat" })
  expect(result.statusCode).toBe(400)
  expect(result.json().error).toContain("公网")
})
