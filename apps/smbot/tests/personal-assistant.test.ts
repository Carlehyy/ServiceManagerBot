import { randomBytes, randomUUID, scryptSync } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import Fastify from "fastify"
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { documentSchema } from "../src/model-config/contract.js"
import { AssistantActivity, calendar } from "../src/personal-assistant/activity.js"
import { History, type room } from "../src/personal-assistant/history.js"
import type { z } from "zod"
import { assistantAccess, personalLead } from "../src/personal-assistant/routing.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"
import { createSmartRoutingRuntime } from "../src/smart-routing/runtime.js"
import { registerAssistant } from "../src/personal-assistant/routes.js"
import { breakdown } from "../src/personal-assistant/context.js"
import { runScript } from "../src/personal-assistant/agent.js"
import { seedAssistantModel, assistantPreviewFetch } from "./fixtures/assistant-model.js"
import { runtimeDataPath } from "../src/paths.js"

const baseDir = mkdtempSync(path.join(tmpdir(), "assistant-test-"))
const app = Fastify()
const url = "/api/personal-assistant"
const token = randomUUID()
const phrase = randomUUID()
let owner = "",
  other = "",
  admin = "",
  pending = "",
  ownerId = 0
let auth: AuthService
const execute = vi.fn(async (_text: string) => "受托助手的原始回复")
const transport = vi.fn(assistantPreviewFetch)
const post = (payload: object, cookie = owner) =>
  app.inject({
    url,
    method: "POST",
    headers: { cookie },
    payload: { username: cookie === other ? "t00900012" : "t00900011", ...payload },
  })
const openSpace = (cookie = owner) => post({ action: "open" }, cookie)

beforeAll(async () => {
  const dir = path.join(baseDir, "eabot_config")
  mkdirSync(dir)
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ bot_display_name: "测试", admin_acct: "t00900001" }))
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const pass = randomUUID()
  const env = { [ADMIN_PASSWORD_ENV]: pass }
  auth = new AuthService({ dir, env })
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
  await app.register(async (child) => {
    registerAssistant(child, baseDir, auth, transport, (id) =>
      id === ownerId ? [{ name: "共享测试助手", kind: "通用", shared: true, execute }] : [],
    )
  })
  async function login(username: string) {
    let password: string = pass
    if (username !== "admin") {
      const c = auth.createPlatformUser({ username, name: "合成账号", email: username + "@example.com" })
      if (!c.ok) throw Error(c.code)
      seedAssistantModel(baseDir, c.user.id)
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

it("enrolls only listed members and keeps shared model and workspace data separate", async () => {
  for (const raw of [undefined, "", "1,*", "0", "1,", "2.5", "9007199254740992"]) {
    expect(assistantAccess("shared", raw)).toBeUndefined()
  }
  const access = assistantAccess("shared", String(ownerId))!
  const pilot = Fastify()
  const routing = createSmartRoutingRuntime(new SmartRoutingStore(), {
    registry: { catalog: () => ({ status: "ready", agents: new Map() }), open() { throw Error("unexpected_acp") } },
  })
  onTestFinished(async () => { await pilot.close(); await routing.close(); routing.store.close() })
  pilot.addHook("onRequest", async req => {
    req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
    req.authUser = auth.userBySession(req.sessionToken)
  })
  registerAssistant(pilot, baseDir, auth, assistantPreviewFetch, undefined, {}, undefined, routing, access)
  const report = (cookie: string, username: string, change?: object) => pilot.inject({
    method: "POST", url, headers: { cookie }, payload: { action: "briefs", username, change },
  })
  expect((await report(other, "t00900012")).statusCode).toBe(403)
  expect((await report(owner, "t00900012")).statusCode).toBe(403)
  const change = { action: "settings", mine: true, automatic: false, revision: 0 }
  expect((await report(owner, "t00900011", { ...change, member: ownerId })).statusCode).toBe(400)
  const view = (await report(owner, "t00900011", change)).json()
  expect(view).toMatchObject({ mine: true, automatic: false, revision: 1 })
  expect((await report(owner, "t00900011", change)).statusCode).toBe(409)
  const saved = await report(owner, "t00900011", { action: "save", day: view.today, kind: "evening", revision: 1 })
  expect(saved.json()).toMatchObject({ evening: { rows: [] } })
  expect(saved.headers["cache-control"]).toBe("no-store")
  const lead = personalLead(baseDir, auth, assistantPreviewFetch, access)
  expect(lead(ownerId)).toBeUndefined()
  expect((await pilot.inject({ url, headers: { cookie: other } })).statusCode).toBe(403)
  const models = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "shared"))
  models.write(ownerId, new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated")).read(ownerId))
  const opened = await pilot.inject({ method: "POST", url, headers: { cookie: owner },
    payload: { username: "t00900011", action: "open" } })
  expect(opened.statusCode).toBe(200)
  const missing = await pilot.inject({ method: "POST", url, headers: { cookie: owner },
    payload: { ...send(opened.json()), username: "t00900011", text: "请解读昨天的晚报，昨日有哪些进展？" } })
  expect(missing.json().rooms[0].messages.at(-1).text).toContain("没有找到")
  expect(lead(ownerId)?.id).toBe("@personal")
  expect(new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "shared")).read(ownerId)).toBeDefined()
  expect(new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated")).read(ownerId)).toBeUndefined()
})

it("denies non-member sessions, mixed bearer and cross-origin requests", async () => {
  for (const headers of [
    { cookie: admin },
    { cookie: pending },
    { cookie: owner, authorization: "Bearer " + token },
    { cookie: owner, origin: "https://other.invalid" },
  ]) {
    expect((await app.inject({ url, headers })).statusCode).toBe(403)
  }
  expect((await app.inject({ url })).statusCode).toBe(401)
})

it("keeps binary attachments private, immutable and separate from chat bodies", async () => {
  const { revision } = (await openSpace()).json()
  await openSpace(other)
  const raw = Buffer.from("%PDF-1.7\n" + "x".repeat(1100000) + "\n%%EOF")
  const attach = (name: string, data: Buffer, rev = revision, others?: { name: string; data: string }[]) => app.inject({
    url: url + "/attachments", method: "POST", headers: { cookie: owner },
    payload: { action: "attach", revision: rev, username: "t00900011", name, data: data.toString("base64"), others },
  })
  for (const name of ["invalid.jpg", "invalid.xlsx", "../demo.pdf", "bad.exe"]) {
    expect([400,422]).toContain((await attach(name, Buffer.from("not a file"))).statusCode)
  }
  const invalid = await attach("文档.pdf", raw, revision, [{ name: "损坏.png", data: "AAAA" }])
  expect(invalid.statusCode).toBe(422)
  expect((await openSpace()).json().revision).toBe(revision)
  const response = await attach("文档.pdf", raw)
  expect(response.statusCode).toBe(200)
  expect(response.body).not.toContain(raw.toString("base64").slice(0, 64))
  const item = response.json().media.at(-1)
  expect(item).toEqual({ id: expect.any(String), name: "文档.pdf", size: raw.length })
  const get = (cookie: string) => app.inject({ url: url + "?media=" + item.id + "&download=1", headers: { cookie } })
  expect((await get(other)).statusCode).toBe(404)
  expect((await get(admin)).statusCode).toBe(403)
  expect((await get(owner)).rawPayload.equals(raw)).toBe(true)
  expect((await attach("另一个.pdf", raw)).statusCode).toBe(409)
  const attached = { ...send(response.json()), documents: [{ id: item.id }] }
  const calls = transport.mock.calls.length
  expect((await post({ ...attached, file: "demo.txt" })).statusCode).toBe(409)
  for (const documents of [
    [{ id: randomUUID() }], [attached.documents[0], attached.documents[0]],
    [{ id: item.id, pages: [{ page: 2, text: "B" }, { page: 1, text: "A" }] }],
    [{ id: item.id, pages: [{ page: 1, text: "界".repeat(22000) }] }],
  ]) expect((await post({ ...attached, documents })).statusCode).toBe(422)
  expect((await post({ ...attached, documents: Array(6).fill({ id: item.id }) })).statusCode).toBe(400)
  expect(transport.mock.calls.length).toBe(calls)
  expect((await post({ action: "detach", revision: response.json().revision, id: item.id })).statusCode).toBe(200)
  expect((await get(owner)).statusCode).toBe(404)
})

it("shares only the active conversion between automatic reading and immediate Office preview", async () => {
  const { zipSync } = await import("fflate")
  const { OfficePreview } = await import("../src/admin/employee-preview.js")
  const doc = zipSync({ "[Content_Types].xml": new Uint8Array(), "word/document.xml": new Uint8Array() })
  const upload = await app.inject({ url: url + "/attachments", method: "POST", headers: { cookie: owner },
    payload: { action: "attach", revision: (await openSpace()).json().revision, username: "t00900011",
      name: "report.docx", data: Buffer.from(doc).toString("base64") } })
  expect(upload.statusCode).toBe(200)
  const item = upload.json().media.at(-1)
  const get = (cookie: string) => app.inject({ url: url + "?media=" + item.id + "&preview=1", headers: { cookie } })
  const convert = vi.spyOn(OfficePreview.prototype, "convert")
  onTestFinished(() => { convert.mockRestore() })
  convert.mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 80))
    return Buffer.from("%PDF-shared")
  })
  const [auto, preview, denied] = await Promise.all([get(owner), get(owner), get(other)])
  expect(denied.statusCode).toBe(404)
  expect([auto.body, preview.body]).toEqual(["%PDF-shared", "%PDF-shared"])
  expect(convert).toHaveBeenCalledTimes(1)
  convert.mockRejectedValueOnce(Error("busy"))
  expect((await get(owner)).statusCode).toBe(422)
  expect((await get(owner)).body).toBe("%PDF-shared")
  expect(convert).toHaveBeenCalledTimes(3)
  expect((await post({ action: "detach", revision: upload.json().revision, id: item.id })).statusCode).toBe(200)
})

it("opens with the platform session, scopes files and revisions to the member and rejects paths and overrides", async () => {
  const [first, second] = await Promise.all([openSpace(), openSpace(other)])
  expect([first.statusCode, second.statusCode]).toEqual([200, 200])
  expect(first.body).not.toMatch(/verifier|salt|apiKey|engineId/)
  const { revision } = first.json()
  const payload = { revision, username: "t00900011", action: "upload", file: { name: "数据.csv", text: "1,2,3" } }
  expect((await post(payload, other)).statusCode).toBe(403)
  expect((await post({ ...payload, ownerId })).statusCode).toBe(400)
  for (const name of ["../x.txt", "C:\\x.txt", "foo:bar.txt", "a.js"]) {
    expect((await post({ ...payload, file: { name, text: "" } })).statusCode).toBe(400)
  }
  expect((await post({ ...payload, file: { name: "a.txt", text: "界".repeat(22000) } })).statusCode).toBe(400)
  expect((await post(payload)).statusCode).toBe(200)
  expect((await post(payload)).statusCode).toBe(409)
  expect((await post({ ...payload, revision: revision + 1 })).statusCode).toBe(422)
  const b = await post({ ...payload, revision: second.json().revision, username: "t00900012", file: { ...payload.file, text: "8" } }, other)
  expect(b.json().files).toEqual([{ name: "数据.csv", text: "8" }])
  expect((await openSpace()).json().files).toEqual([payload.file])
  expect((await post({ action: "open", username: "t00900011" }, other)).statusCode).toBe(403)
})

it("keeps a nickname per member, including in the status card, and rejects stale or invalid edits", async () => {
  const status = async (cookie: string) => (await app.inject({ url, headers: { cookie } })).json()
  const { revision, memory } = (await openSpace()).json()
  expect((await status(owner)).assistantName).toBe("")
  const change = { action: "memory", revision, memory, assistantName: "  元宝  " }
  for (const assistantName of ["猫".repeat(17), "跨\n行", "a\u202eb", 42]) {
    expect((await post({ ...change, assistantName })).statusCode).toBe(400)
  }
  expect((await post({ ...change, username: "t00900011" }, other)).statusCode).toBe(403)
  const renamed = (await post(change)).json()
  expect(renamed.assistantName).toBe("元宝")
  expect((await post({ ...change, assistantName: "旧版本" })).statusCode).toBe(409)
  expect(await status(owner)).toEqual({ username: "t00900011", assistantName: "元宝", activity: { today: expect.any(String), counts: Array(28).fill(0) } })
  expect((await openSpace()).json().assistantName).toBe("元宝")
  expect((await status(other)).assistantName).toBe("")
  const reset = await post({ ...change, revision: renamed.revision, assistantName: "  " })
  expect(reset.json().assistantName).toBe("")
  expect((await status(owner)).assistantName).toBe("")
})

type View = { revision: number; models: { id: string }[]; modelRevision: number }
function send(s: View, file?: string) {
  return {
    action: "send",
    revision: s.revision,
    modelRevision: s.modelRevision,
    model: s.models[0]!.id,
    text: "算合计",
    file,
  }
}

it("rolls the heatmap across midnight in Beijing and drops dates outside four weeks", () => {
  const before = calendar(undefined, Date.parse("2026-12-31T15:59:59Z"))
  before.counts[0] = 4
  before.counts[27] = 2
  const next = calendar(before, Date.parse("2026-12-31T16:00:00Z"))
  expect(next.today).toBe("2027-01-01")
  expect(next.counts).toEqual([...Array(26).fill(0), 2, 0])
  expect(calendar(before, Date.parse("2027-01-31T16:00:00Z")).counts).toEqual(Array(28).fill(0))
  expect(() => calendar({ ...before, counts: [-1] }, Date.parse("2027-01-01"))).toThrow()
})

const activityOf = async (cookie: string) => (await app.inject({ url, headers: { cookie } })).json().activity
it("serializes one member while allowing another and discards a cancelled reply", async () => {
  const a = (await openSpace()).json(),
    b = (await openSpace(other)).json()
  let resume!: () => void
  const block = new Promise<void>((resolve) => {
    resume = resolve
  })
  transport.mockImplementationOnce(async (...args) => {
    await block
    return assistantPreviewFetch(...args)
  })
  transport.mockClear()
  const running = post(send(a)).then((result) => result.statusCode)
  // The worker starts a child process. Always release the gate, even on a slow CI host.
  onTestFinished(async () => { resume(); await running })
  await vi.waitFor(() => expect(transport).toHaveBeenCalled(), { timeout: 5000 })
  expect((await post(send(a))).statusCode).toBe(429)
  expect((await post(send(b), other)).statusCode).toBe(200)
  expect(String(transport.mock.calls[0]?.[1]?.body)).not.toContain("1,2,3")
  auth.destroySession(owner.slice(SESSION_COOKIE.length + 1))
  resume()
  expect(await running).toBe(403)
  owner = SESSION_COOKIE + "=" + auth.createSession(ownerId).token
  expect((await openSpace()).json().rooms).toEqual([])
  expect((await activityOf(owner)).counts.at(-1)).toBe(0)
  expect((await activityOf(other)).counts.at(-1)).toBe(1)
})

it("rejects an outdated model without calling it and masks transport failures", async () => {
  const a = (await openSpace()).json()
  transport.mockClear()
  expect((await post({ ...send(a), modelRevision: 0 })).statusCode).toBe(409)
  expect(transport).not.toHaveBeenCalled()
  transport.mockRejectedValueOnce(Error(phrase))
  const error = await post(send(a))
  expect(error.statusCode).toBe(502)
  expect(error.body).not.toContain(phrase)
  expect((await openSpace()).json().rooms).toEqual([])
})

const native = process.env.SMBOT_TEST_ASSISTANT_RUNTIME === "1"
it.runIf(native)("executes Pi tools for two members in parallel and never overwrites output", async () => {
  const a = (await openSpace()).json(),
    b = (await openSpace(other)).json()
  const [x, y] = await Promise.all([post(send(a, "数据.csv")), post(send(b, "数据.csv"), other)])
  expect(x.json().files.at(-1)).toEqual({ name: "合计.txt", text: "6" })
  expect(y.json().files.at(-1)).toEqual({ name: "合计.txt", text: "8" })
  expect((await post(send(x.json(), "数据.csv"))).statusCode).toBe(422)
  expect((await openSpace()).json().rooms).toHaveLength(1)
})
it.runIf(native)(
  "limits guest bindings, time, memory and output names",
  async () => {
    expect(await runScript("return {text:[typeof process,typeof require,typeof fetch].join()}")).toEqual({
      text: "undefined,undefined,undefined",
    })
    for (const code of [
      "while(true){}",
      'return {text:"a".repeat(80000000)}',
      'return {text:"",file:{name:"../x.txt",text:""}}',
    ]) {
      await expect(runScript(code)).rejects.toThrow("sandbox_failed")
    }
  },
  20000,
)

it("preserves an active chat and event binding across unrelated edits, without authorizing a replacement", async () => {
  const models = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated"))
  const spaces = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  const previous = models.read(ownerId)
  const space = (await openSpace()).json()
  const saved = spaces.read(ownerId)
  onTestFinished(() => { models.write(ownerId, previous); spaces.write(ownerId, saved) })
  const chosen = (await post({ action: "choose", revision: space.revision, modelRevision: space.modelRevision,
    model: space.models[0].id, fallback: space.models[1].id })).json()
  const lead = personalLead(baseDir, auth, assistantPreviewFetch)
  const fingerprint = lead(ownerId)?.fingerprint
  expect(fingerprint).toBeTruthy()
  const put = (provider: object, revision: number) => app.inject({ method: "PUT", url: "/api/models",
    headers: { cookie: owner }, payload: { action: "save", revision, provider } })
  const search = { kind: "search", name: "search", protocol: "native", endpoint: "https://search.invalid",
    enabled: true, models: [{ slot: "search", name: "custom", preferred: false }] }
  let revision = chosen.modelRevision
  transport.mockClear()
  transport.mockImplementationOnce(async (url, init) => {
    const update = await put(search, revision++)
    expect(update.statusCode).toBe(200)
    return assistantPreviewFetch(url, init)
  })
  expect((await post({ ...send(chosen), readOnly: true })).statusCode).toBe(200)
  const raw = documentSchema.parse(models.read(ownerId)).providers[0]!
  const { apiKey: _key, engineId: _engine, ...provider } = raw
  expect((await put(provider, revision++)).statusCode).toBe(200)
  expect((await openSpace()).json()).toMatchObject({ model: chosen.model, fallback: chosen.fallback })
  expect(lead(ownerId)?.fingerprint).toBe(fingerprint)
  const other = { ...provider, id: undefined, name: "other", endpoint: "https://other.invalid" }
  expect((await put(other, revision++)).statusCode).toBe(200)
  expect((await openSpace()).json()).toMatchObject({ model: chosen.model, fallback: chosen.fallback })
  // Revoking just the backup before a reset must block any data going to its replacement.
  const current = (await openSpace()).json()
  const updated = provider.models.map((m, i) => i ? { ...m, name: "replacement" } : m)
  transport.mockClear()
  transport.mockImplementationOnce(async () => {
    await put({ ...provider, models: updated }, revision++)
    throw Object.assign(Error("reset"), { code: "ECONNRESET" })
  })
  expect((await post({ ...send(current), readOnly: true })).statusCode).toBe(409)
  expect(transport).toHaveBeenCalledTimes(1)
  const refreshed = (await openSpace()).json()
  expect(refreshed.model).toBe(chosen.model)
  expect(refreshed.fallback).toBeUndefined()
  expect(lead(ownerId)?.fallback).toBeUndefined()
  expect((await put({ ...provider, models: provider.models.slice(1) }, revision++)).statusCode).toBe(200)
  expect((await openSpace()).json().model).toBe("")
  expect(lead(ownerId)).toBeUndefined()
  expect((await put(provider, revision++)).statusCode).toBe(200)
  expect((await openSpace()).json().model).toBe("")
}, 30000)

it("requires renewed member selection when the model target changes, even after reopening", async () => {
  const storage = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated"))
  const config = storage.read(ownerId) as { revision: number; providers: { endpoint: string }[] }
  config.revision++
  config.providers[0]!.endpoint = "https://changed.invalid/v1"
  storage.write(ownerId, config)
  const space = (await openSpace()).json()
  expect(space.model).toBe("")
  expect(space.models[0].label).toContain("changed.invalid")
  transport.mockClear()
  expect((await post(send(space))).statusCode).toBe(409)
  expect(transport).not.toHaveBeenCalled()
  const change = {
    action: "choose",
    revision: space.revision,
    modelRevision: space.modelRevision,
    model: space.models[0].id,
    memory: "按日期排序",
    assistantName: "小桔",
  }
  expect((await post({ ...change, modelRevision: 0 })).statusCode).toBe(409)
  expect((await post({ ...change, memory: "x".repeat(4097) })).statusCode).toBe(400)
  expect((await openSpace()).json()).toEqual(space)
  const chosen = await post(change)
  expect(chosen.json()).toMatchObject({ assistantName: "小桔", model: change.model, memory: change.memory, revision: space.revision + 1 })
  expect((await post({ ...change, memory: "" })).statusCode).toBe(409)
  expect((await openSpace()).json()).toEqual(chosen.json())
  expect((await openSpace(other)).json().memory).not.toBe(change.memory)
  expect((await post(send(chosen.json()))).statusCode).toBe(200)
})

it("lets Pi select a peer but sends only the original message once, with attribution and usage retained", async () => {
  const a = (await openSpace()).json(),
    b = (await openSpace(other)).json()
  expect(a.delegateCount).toBe(1)
  expect(b.delegateCount).toBe(0)
  const request = { ...send(a), room: a.rooms[0].id, text: "委派助手整理会议纪要" }
  transport.mockClear()
  transport.mockImplementationOnce(async (...args) => {
    const response = await assistantPreviewFetch(...args)
    return new Response(
      (await response.text()).replace(
        '"choices":',
        '"usage":{"prompt_tokens":120,"prompt_tokens_details":{"cached_tokens":90}},"choices":',
      ),
      { headers: response.headers },
    )
  })
  const result = await post(request)
  expect(result.statusCode).toBe(200)
  expect(transport).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0]?.[0]).toBe(request.text)
  const answer = (await openSpace()).json().rooms[0].messages.at(-1)
  expect(answer).toMatchObject({
    text: "受托助手的原始回复",
    executor: { name: "共享测试助手", shared: true },
    usage: { input: 120, cached: 90 },
  })
  expect((await post(request)).statusCode).toBe(409)
  expect((await post({ ...send(b), text: request.text }, other)).body).not.toContain("共享测试助手")
  expect(execute).toHaveBeenCalledTimes(1)
  const context = breakdown(a.context, a.memory, a.rooms[0].messages, request.text, a.files[0])
  expect(context.其他).toBeGreaterThan(0)
  expect(context.系统工具).toBeGreaterThan(a.fileContext.tools)
  const old = { role: "user", text: "旧消息".repeat(300) }
  const recent = Array(12).fill(answer)
  expect(breakdown(a.context, "", [old, answer, ...recent], "").消息).toBeGreaterThan(
    breakdown(a.context, "", recent, "").消息,
  )
})

it("exposes running attribution only to the caller and clears it at completion", async () => {
  const a = (await openSpace()).json()
  let resume!: (text: string) => void
  const gate = new Promise<string>((resolve) => {
    resume = resolve
  })
  execute.mockImplementationOnce(() => gate)
  const get = async (cookie: string) => (await app.inject({ url, headers: { cookie } })).json()
  const start = (await activityOf(owner)).counts.at(-1)
  const request = { ...send(a), requestId: randomUUID(), text: "委派共享助手慢回复" }
  const running = post(request).then((r) => r.statusCode)
  try {
    await vi.waitFor(async () =>
      expect((await get(owner)).executor).toMatchObject({ name: "共享测试助手", shared: true }),
      { timeout: 5000 },
    )
    expect((await get(other)).executor).toBeUndefined()
    expect((await activityOf(owner)).counts.at(-1)).toBe(start)
    expect((await post(request)).statusCode).toBe(200)
    expect((await post({ ...request, requestId: randomUUID() })).statusCode).toBe(429)
  } finally {
    resume("完成")
    // Even a failed assertion must release this member's in-flight request before the next test.
    await running
  }
  expect(await running).toBe(200)
  expect((await get(owner)).executor).toBeUndefined()
  expect((await post(request)).statusCode).toBe(200)
  const counter = new AssistantActivity(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  expect(counter.read(ownerId)?.counts.at(-1)).toBe(start + 1)
})

it("does not retry a failed delegate or expose its exception", async () => {
  const a = (await openSpace()).json()
  const before = await activityOf(owner)
  execute.mockRejectedValueOnce(Error(phrase))
  const request = { ...send(a), text: "委派助手处理" }
  const result = await post(request)
  expect(result.json().rooms[0].messages.at(-1).text).toContain("委派未完成")
  expect(result.body).not.toContain(phrase)
  expect(await activityOf(owner)).toEqual(before)
  expect((await post(request)).statusCode).toBe(409)
})

it("reads and writes the real project workspace through Pi and MCP, confirms first access and guards replay", async () => {
  const root = "/api/admin/projects"
  const list = async (cookie = owner) => (await app.inject({ url: root, headers: { cookie } })).json().projects
  async function run(text: string, cookie = owner, confirm = true) {
    const a = (await openSpace(cookie)).json()
    const payload = { ...send(a), text }
    const response = await post(payload, cookie)
    expect(response.statusCode, response.body).toBe(200)
    expect((await post(payload, cookie)).statusCode).toBe(409)
    const next = response.json()
    if (confirm && next.rooms[0].pending) {
      const saved = await post(
        { action: "assignment", room: next.rooms[0].id, revision: next.revision, accept: true },
        cookie,
      )
      expect(saved.statusCode).toBe(200)
      return saved.json()
    }
    return next
  }
  const first = await run("创建空项目：例会")
  expect(first.context.mcp).toBeGreaterThan(0)
  expect(first.fileContext.mcp).toBe(0)
  expect(await list()).toMatchObject([{ name: "例会", tasks: [] }])
  expect(await list(other)).toEqual([])
  await run("在「例会」新建任务「整理纪要」，截止2020-01-01")
  const found = await run("列出我负责的逾期任务，按截止日期排序")
  expect(found.rooms[0].messages.at(-1).text).toContain("整理纪要")
  expect(found.rooms[0].messages.at(-1).references.rows).toMatchObject([
    { title: "整理纪要", project: "例会", overdue: 1, progress: 0 },
  ])
  await run("把「整理纪要」进度更新为100%")
  expect((await list())[0].tasks[0].progress).toBe(100)
  const reopened = (await openSpace()).json()
  const updated = reopened.rooms.find((r: { id: string }) => r.id === found.rooms[0].id)
  expect(updated.messages.at(-1).references.rows[0]).toMatchObject({ overdue: 0, progress: 100 })
  const text = "在「例会」新建任务「回访」，截止2028-01-01，分派给t00900012"
  const pending = await run(text, owner, false)
  expect(pending.rooms[0].pending).toBe(true)
  expect(pending.rooms[0].messages.at(-1).text).toContain("查看项目中的全部任务")
  expect((await list())[0].tasks).toHaveLength(1)
  const confirm = { action: "assignment", room: pending.rooms[0].id, revision: pending.revision, accept: true }
  expect((await post({ ...confirm, assignee: "t00900011" })).statusCode).toBe(400)
  expect((await post({ ...confirm, revision: (await openSpace(other)).json().revision }, other)).statusCode).toBe(409)
  expect((await post({ ...confirm, accept: false })).statusCode).toBe(200)
  expect(await list(other)).toEqual([])
  const next = await run(text, owner, false)
  const approve = { ...confirm, room: next.rooms[0].id, revision: next.revision }
  expect((await post(approve)).json().projectChanged).toBe(true)
  expect((await post(approve)).statusCode).toBe(409)
  expect((await list(other))[0].tasks).toHaveLength(2)
  const again = await run("在「例会」新建任务「交付」，截止2028-02-01，分派给t00900012")
  expect(again.projectChanged).toBe(true)
  expect((await list())[0].tasks).toHaveLength(3)
  await run("把「回访」进度更新为60%", other)
  expect((await list())[0].tasks.find((t: { title: string }) => t.title === "回访").progress).toBe(60)
})

async function approvePreview(view: { revision: number; rooms: { id: string; pending: boolean }[] }) {
  expect(view.rooms[0]!.pending).toBe(true)
  return (await post({ action: "decision", room: view.rooms[0]!.id, revision: view.revision, accept: true })).json()
}

it("creates a project and its tasks together, then resolves a follow-up in the same room after reopening", async () => {
  const list = async () =>
    (await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } }))
      .json()
      .projects.filter((p: { name: string }) => p.name === "客户回访")
  const initial = { ...send((await openSpace()).json()), text: "创建项目：客户回访" }
  const created = await post(initial)
  expect(created.statusCode).toBe(200)
  expect(await list()).toEqual([])
  expect((await approvePreview(created.json())).projectChanged).toBe(true)
  expect((await list())[0].tasks).toHaveLength(3)
  expect((await post(initial)).statusCode).toBe(409)
  const latest = (await openSpace()).json()
  const text = "给刚才的项目补充任务：复核、归档"
  const extra = { ...send(latest), room: latest.rooms[0].id, text }
  expect((await approvePreview((await post(extra)).json())).projectChanged).toBe(true)
  expect((await post(extra)).statusCode).toBe(409)
  const projects = await list()
  expect(projects).toHaveLength(1)
  expect(projects[0].tasks.map((t: { title: string }) => t.title).sort()).toEqual(
    ["整理名单", "逐一回访", "汇总反馈", "复核", "归档"].sort(),
  )
  const fresh = await post({ ...send((await openSpace()).json()), text })
  expect(fresh.json().rooms[0].messages.at(-1).text).toBe("请提供项目名称")
})

it("lets Pi chain draft writes and reads beyond six model requests", async () => {
  const latest = (await openSpace()).json()
  const payload = { ...send(latest), text: "创建联动验收项目，添加任务、更新进度并复核" }
  transport.mockClear()
  const response = await post(payload)
  expect(response.statusCode, response.body).toBe(200)
  const result = response.json()
  expect(result.rooms[0].messages.at(-1).text).toContain("60%")
  expect(transport.mock.calls.length).toBeGreaterThan(6)
  expect((await approvePreview(result)).projectChanged).toBe(true)
  expect((await post(payload)).statusCode).toBe(409)
  const projects = (await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })).json().projects
  expect(projects[0].tasks).toHaveLength(3)
  expect(projects[0].tasks.find((t: { title: string }) => t.title === "收集需求").progress).toBe(60)
})

it("discards unconfirmed project drafts when the provider disconnects", async () => {
  const payload = { ...send((await openSpace()).json()), requestId: randomUUID(), text: "创建空项目：中途断开" }
  transport.mockImplementationOnce(assistantPreviewFetch).mockRejectedValueOnce(Error(phrase))
  transport.mockClear()
  const response = await post(payload)
  expect(response.statusCode).toBe(502)
  expect(response.body).not.toContain(phrase)
  const reopened = (await post(payload)).json()
  expect(reopened.rooms[0].pending).toBeFalsy()
  expect(reopened.rooms[0].messages.at(-1).text).toContain("任务未完成")
  expect(transport).toHaveBeenCalledTimes(2)
  expect((await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })).body).not.toContain("中途断开")
})

it("previews a batch returned in one model message, applies it once, and keeps memory personal", async () => {
  const root = "/api/admin/projects"
  for (const name of ["A", "B"]) {
    const result = await app.inject({ method: "POST", url: root, headers: { cookie: owner }, payload: { name } })
    const task = await app.inject({
      method: "POST",
      url: root + "/" + result.json().id + "/tasks",
      headers: { cookie: owner },
      payload: {
        title: "回访",
        description: "",
        assignee: "t00900011",
        start: "2020-01-01",
        due: "2020-01-01",
        priority: "normal",
      },
    })
    expect(task.statusCode).toBe(200)
  }
  const view = async () =>
    (await app.inject({ url: root, headers: { cookie: owner } }))
      .json()
      .projects.slice(0, 2)
      .map((p: any) => p.tasks[0].progress)
  const s = (await openSpace()).json()
  const request = { ...send(s), room: s.main, requestId: randomUUID(), text: "把我负责的逾期任务进度更新为90%" }
  const response = await post(request)
  expect(response.statusCode, response.body).toBe(200)
  const next = response.json()
  expect(next.rooms[0].pending).toBe(true)
  expect(next.rooms[0].messages.at(-1).text).toContain("2 项变更")
  expect(await view()).toEqual([0, 0])
  expect((await post(request)).json().revision).toBe(next.revision)
  const approve = { action: "assignment", room: s.main, revision: next.revision, accept: true }
  const saved = (await post(approve)).json()
  expect(saved.projectChanged).toBe(true)
  expect(await view()).toEqual([90, 90])
  expect((await post(approve)).statusCode).toBe(409)
  const mem = (await post({ ...send(saved), room: s.main, text: "记住：每周五汇总" })).json()
  expect(mem.memory).not.toContain("每周五汇总")
  const renamed = (await post({ action: "memory", revision: mem.revision, memory: mem.memory, assistantName: "小橘" })).json()
  expect(renamed.rooms[0].pending).toBe(true)
  const confirmed = (await post({ ...approve, revision: renamed.revision })).json()
  expect(confirmed.assistantName).toBe("小橘")
  expect(confirmed.memory).toContain("每周五汇总")
  expect((await openSpace(other)).json().memory).not.toContain("每周五汇总")
})
it("reconnects by member, rejects cross-account stops, and never invokes a cancelled task twice", async () => {
  const s = (await openSpace()).json()
  const request = { ...send(s), room: s.main, requestId: randomUUID(), text: "排队查询" }
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  transport.mockClear()
  transport.mockImplementationOnce(async (...args) => {
    await gate
    return assistantPreviewFetch(...args)
  })
  const running = post(request).then((response) => response.statusCode)
  try {
    await vi.waitFor(() => expect(transport).toHaveBeenCalled(), { timeout: 5000 })
    expect((await openSpace()).json().run).toMatchObject({ id: request.requestId, state: "running" })
    expect((await openSpace(other)).json().run).toBeUndefined()
    await post({ action: "stop", id: request.requestId }, other)
    expect((await post(request)).json().run.id).toBe(request.requestId)
    await post({ action: "stop", id: request.requestId })
    expect(await running).toBe(422)
    const after = await post(request)
    expect(after.json().run).toBeUndefined()
    expect(after.json().rooms[0].messages.at(-1).text).toContain("已停止")
    expect(transport).toHaveBeenCalledTimes(1)
  } finally {
    resume()
  }
})

it("requires a project receipt, rejects changed replays and keeps cancellations out of success", async () => {
  const s = (await openSpace()).json()
  const req = { ...send(s), requestId: randomUUID(), text: "创建空项目：星海" }
  transport.mockImplementationOnce(async (_url, init) => {
    const { model } = JSON.parse(String(init?.body))
    const chunk = { id: "msg", object: "chat.completion.chunk", model,
      choices: [{ index: 0, delta: { role: "assistant", content: "已创建项目「星海」。" }, finish_reason: "stop" }] }
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  })
  const first = (await post(req)).json()
  const reply = first.rooms[0].messages.at(-1)
  expect(reply.text).not.toContain("已创建")
  expect(reply.outcome).toMatchObject({ goal: "blocked", effect: "none" })
  expect((await post({ ...req, text: "创建空项目：另一项" })).statusCode).toBe(409)
  const preview = (await post({ ...send(first), requestId: randomUUID(), text: req.text })).json()
  expect(preview.rooms[0].messages.at(-1).outcome.effect).toBe("prepared")
  const cancel = (await post({ action: "decision", accept: false, room: preview.rooms[0].id, revision: preview.revision })).json()
  expect(cancel.rooms[0].messages.at(-1).outcome.goal).toBe("cancelled")
  expect((await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })).body).not.toContain("星海")
})

it("recovers a committed operation after a missing reply without replaying it", async () => {
  const store = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  const s = (await openSpace()).json()
  const pending = (await post({ ...send(s), room: s.main, text: "创建项目：断线测试" })).json()
  const snapshot = store.read(ownerId) as { rooms: { committing?: boolean }[]; revision: number }
  const answer = await post({ action: "decision", room: s.main, accept: true, revision: pending.revision })
  expect(answer.json().projectChanged).toBe(true)
  snapshot.rooms[0]!.committing = true
  snapshot.revision++
  store.write(ownerId, snapshot)
  const recovered = (await openSpace()).json()
  expect(recovered.rooms[0].messages.at(-1).text).toContain("已提交")
  expect(recovered.rooms[0].pending).toBeUndefined()
  const list = await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })
  expect(list.json().projects.filter((p: { name: string }) => p.name === "断线测试")).toHaveLength(1)
})

it("preserves partial external progress after restart and retires the confirmation", async () => {
  const store = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  await openSpace()
  const snapshot = store.read(ownerId) as { rooms: unknown[] }
  const total = 3
  const id = randomUUID()
  const steps = ["甲", "乙", "丙"].map(target => ({ tool: "save", args: {}, target, binding: target, preview: target }))
  snapshot.rooms.unshift({
    id: randomUUID(), title: "外部中断模拟", committing: true, applied: 1,
    plan: { id, provider: "external", version: "1", steps, expires: Date.now() + 60000 },
    messages: [
      { role: "user", text: "保存三项" },
      { role: "assistant", text: "预览", requestId: randomUUID(),
        outcome: { goal: "waiting", effect: "committing", evidence: "plan", completed: 1, total, planId: id } },
    ],
  })
  store.write(ownerId, snapshot)
  const recovered = (await openSpace()).json()
  const answer = recovered.rooms[0].messages.at(-1)
  expect(answer.outcome).toMatchObject({ goal: "blocked", effect: "uncertain", completed: 1, total })
  expect(answer.text).toContain("未自动重试")
  expect(recovered.rooms[0].pending).toBeFalsy()
  const again = await post({ action: "decision", room: recovered.rooms[0].id, accept: true, revision: recovered.revision })
  expect(again.statusCode).toBe(409)
  expect((await openSpace()).json().rooms[0].messages.at(-1)).toEqual(answer)
})

it("does not grant writes when the model attempts one in read-only mode", async () => {
  const s = (await openSpace()).json()
  transport.mockClear()
  const response = await post({ ...send(s), room: s.main, readOnly: true, text: "创建项目：只读测试" })
  expect(transport.mock.calls[0]![1]!.body).not.toContain('"name":"create_project"')
  expect(response.json().rooms?.[0]?.pending).toBeFalsy()
  const list = await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })
  expect(list.body).not.toContain("只读测试")
})

it.each(["rate", "reset", "partial"])("resumes a tool loop after %s without rerunning the tool, changing the primary or double counting", async failure => {
  const s = (await openSpace()).json()
  const choose = { action: "choose", model: s.model, modelRevision: s.modelRevision, revision: s.revision }
  const fallback = s.models[1].id
  for (const invalid of [s.model, randomUUID() + "/0", (await openSpace(other)).json().models[0].id]) {
    expect((await post({ ...choose, fallback: invalid })).statusCode).toBe(422)
  }
  transport.mockClear()
  const off = await post({ ...send(s), text: "模拟限流" })
  expect(off.json().error).toContain("限流")
  expect(transport).toHaveBeenCalledTimes(1)
  const saved = (await post({ ...choose, fallback })).json()
  expect((await openSpace()).json().fallback).toBe(fallback)
  expect((await openSpace(other)).json().fallback).toBeUndefined()
  const before = (await activityOf(owner)).counts.at(-1)
  transport.mockClear()
  transport.mockImplementationOnce(assistantPreviewFetch).mockImplementationOnce(async () => {
    if (failure === "reset") throw Object.assign(Error(phrase), { code: "ECONNRESET" })
    if (failure === "partial") return new Response('data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
    return new Response(phrase, { status: 429 })
  })
  const payload = { ...send(saved), requestId: randomUUID(), text: "创建空项目：备用模型接续" }
  const result = await post(payload)
  expect(result.statusCode, result.body).toBe(200)
  expect(result.body).not.toContain(phrase)
  const requests = transport.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))
  expect(requests.map(r => r.model)).toEqual(["离线演示", "离线演示", "离线备用"])
  expect(requests[2].messages.at(-1).role).toBe("tool")
  expect(requests[2].messages).toEqual(requests[1].messages)
  const room = result.json().rooms[0]
  expect(room.pending).toBe(true)
  expect(room.messages.at(-1)).toMatchObject({ calls: ["create_project"], fallbackLabel: "changed.invalid · 离线备用" })
  expect((await post(payload)).json().rooms[0]).toEqual(room)
  expect((await activityOf(owner)).counts.at(-1)).toBe(before + 1)
  expect(transport).toHaveBeenCalledTimes(3)
  const latest = (await openSpace()).json()
  expect(latest.model).toBe(s.model)
  transport.mockClear()
  transport.mockResolvedValueOnce(new Response(null, { status: 401 }))
  expect((await post(send(latest))).statusCode).toBe(502)
  expect(transport).toHaveBeenCalledTimes(1)
  transport.mockClear()
  transport.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 429 }))
  expect((await post(send(latest))).json().error).toContain("主用和备用")
  expect(transport).toHaveBeenCalledTimes(2)
  expect((await activityOf(owner)).counts.at(-1)).toBe(before + 1)
  expect((await post({ ...choose, revision: latest.revision })).json().fallback).toBeUndefined()
}, 20000)

it("limits a 429 drill to the first request of a new read-only room and proves primary recovery", async () => {
  const initial = (await openSpace()).json()
  const choose = { action: "choose", model: initial.model, modelRevision: initial.modelRevision }
  const options = { requestId: randomUUID(), readOnly: true, simulateRateLimit: true, text: "限流演练 · 15 加 8" }
  transport.mockClear()
  expect((await post({ ...send(initial), ...options })).statusCode).toBe(422)
  const s = (await post({ ...choose, revision: initial.revision, fallback: initial.models[1].id })).json()
  const payload = { ...send(s), ...options }
  for (const invalid of [{ readOnly: false }, { requestId: undefined }, { room: s.main }, { file: "数据.csv" }])
    expect((await post({ ...payload, ...invalid })).statusCode).toBe(422)
  expect((await post({ ...payload, installationId: randomUUID() })).statusCode).toBe(404)
  expect((await post({ ...payload, username: "t00900012" })).statusCode).toBe(403)
  expect(transport).not.toHaveBeenCalled()
  const before = (await activityOf(owner)).counts.at(-1)
  const first = (await post(payload)).json()
  const r = first.rooms[0]
  expect(r.messages[1]).toMatchObject({
    drill: { simulated: true, primary: s.models[0].label }, fallbackLabel: s.models[1].label, calls: [],
  })
  expect((await post(payload)).json().rooms[0]).toEqual(r)
  expect(transport).toHaveBeenCalledTimes(1)
  const sent = (i: number) => JSON.parse(String(transport.mock.calls[i]![1]!.body))
  expect(sent(0).model).toBe("离线备用")
  expect(sent(0).tools ?? []).toHaveLength(0)
  expect((await activityOf(owner)).counts.at(-1)).toBe(before + 1)
  const next = { ...send(first), room: r.id, readOnly: true, requestId: randomUUID(), text: "再减去 3" }
  const second = (await post(next)).json()
  expect(transport).toHaveBeenCalledTimes(2)
  expect(sent(1).model).toBe("离线演示")
  expect(JSON.stringify(sent(1).messages)).toContain(options.text)
  expect(second.model).toBe(s.model)
  expect(second.fallback).toBe(s.fallback)
  const messages = (await openSpace()).json().rooms[0].messages
  expect(messages[3].drill).toEqual({ simulated: false, primary: s.models[0].label })
  expect(messages[3].fallbackLabel).toBeUndefined()
  expect((await activityOf(owner)).counts.at(-1)).toBe(before + 2)
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
  const failed = await post({ ...payload, revision: second.revision, requestId: randomUUID() })
  expect(failed.statusCode).toBe(422)
  const latest = (await openSpace()).json()
  expect(latest.rooms[0].messages.at(-1).drill).toBeUndefined()
  expect((await activityOf(owner)).counts.at(-1)).toBe(before + 2)
  expect((await post({ ...choose, revision: latest.revision })).statusCode).toBe(200)
}, 20000)

it("rebuilds the inference request for another protocol and stops a switched run without retry", async () => {
  const storage = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated"))
  const config = documentSchema.parse(storage.read(ownerId))
  const p = config.providers[0]!
  const target = { ...p, id: randomUUID(), protocol: "anthropic" as const, endpoint: "https://alternate.invalid/v1",
    name: "离线跨协议", models: [{ ...p.models[0]!, name: "alternate", preferred: false, reasoning: "medium" as const, maxTokens: 12288 }] }
  storage.write(ownerId, { ...config, revision: config.revision + 1, providers: [p, target] })
  const s = (await openSpace()).json()
  expect(s.model).toBe("")
  expect(s.fallback).toBeUndefined()
  const choose = { action: "choose", model: s.models[0].id, modelRevision: s.modelRevision, revision: s.revision }
  const a = (await post({ ...choose, model: target.id + "/0", fallback: choose.model })).json()
  transport.mockClear()
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
  const result = await post({ ...send(a), model: a.model, readOnly: true })
  expect(result.statusCode, result.body).toBe(200)
  const [first, second] = transport.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))
  expect(first.model).toBe("alternate")
  expect(first.system).toBeTruthy()
  expect(first).toMatchObject({ max_tokens: 12288, thinking: { type: "enabled", budget_tokens: 8192 } })
  expect(second).not.toHaveProperty("reasoning_effort")
  expect(second).not.toHaveProperty("thinking")
  expect(second.max_completion_tokens).toBe(4096)
  expect(second.model).toBe("离线演示")
  expect(second.messages[0].role).toBe("system")
  expect(JSON.stringify(second)).not.toContain('"name":"create_project"')
  expect(second.messages.at(-1).content).toContain("算合计")

  transport.mockClear()
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(Error("stopped")), { once: true })
    }))
  const requestId = randomUUID()
  const before = await activityOf(owner)
  const running = post({ ...send(result.json()), model: a.model, requestId }).then(r => r.statusCode)
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2), { timeout: 5000 })
  const status = async () => (await app.inject({ url, headers: { cookie: owner } })).json()
  expect((await status()).fallbackLabel).toContain("离线演示")
  expect((await post({ action: "stop", id: requestId })).statusCode).toBe(200)
  expect(await running).toBe(422)
  expect((await status()).fallbackLabel).toBeUndefined()
  expect(transport).toHaveBeenCalledTimes(2)
  expect(await activityOf(owner)).toEqual(before)
  const latest = (await openSpace()).json()
  expect((await post({ ...choose, revision: latest.revision })).statusCode).toBe(200)
}, 15000)

it("uses the saved Responses budget and depth, then the fallback's own settings and persists a long answer", async () => {
  const storage = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated"))
  const config = documentSchema.parse(storage.read(ownerId))
  const spaces = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  await openSpace()
  const previous = spaces.read(ownerId)
  const original = structuredClone(config)
  onTestFinished(() => {
    storage.write(ownerId, original)
    spaces.write(ownerId, previous)
  })
  const [primary, fallback] = config.providers[0]!.models
  Object.assign(primary!, { contextWindow: 131072, maxTokens: 32768, reasoning: "high", apiMode: "responses" })
  Object.assign(fallback!, { contextWindow: 65536, maxTokens: 8192, reasoning: "low" })
  storage.write(ownerId, { ...config, revision: config.revision + 1 })
  const s = (await openSpace()).json()
  const a = (await post({ action: "choose", model: s.models[0].id, fallback: s.models[1].id,
    modelRevision: s.modelRevision, revision: s.revision })).json()
  const content = "长回复".repeat(6000)
  const chunk = { id: "long", model: fallback!.name, object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] }
  transport.mockClear()
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n"))
  const result = await post({ ...send(a), requestId: randomUUID(), readOnly: true })
  const requests = transport.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))
  expect(requests[0]).toMatchObject({ max_output_tokens: 32768, reasoning: { effort: "high" } })
  expect(requests[1]).toMatchObject({ max_completion_tokens: 8192, reasoning_effort: "low" })
  expect(requests[1]).not.toHaveProperty("reasoning")
  expect(a.models[0]).toMatchObject({ contextWindow: 131072, output: 32768 })
  expect(result.statusCode).toBe(200)
  expect((await openSpace()).json().rooms[0].messages.at(-1).text).toBe(content)

  Object.assign(primary!, { apiMode: "chat", reasoning: "off" })
  storage.write(ownerId, { ...config, revision: config.revision + 2 })
  const updated = (await openSpace()).json()
  const off = (await post({ action: "choose", model: updated.models[0].id,
    modelRevision: updated.modelRevision, revision: updated.revision })).json()
  transport.mockClear()
  chunk.choices[0]!.finish_reason = "length"
  chunk.choices[0]!.delta.content = "部分回复"
  transport.mockResolvedValueOnce(new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n"))
  const limited = await post(send(off))
  expect(limited.json().rooms[0].messages.at(-1).text).toContain("部分回复\n（已达到模型输出上限")
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body))).toMatchObject({
    max_completion_tokens: 32768, reasoning_effort: "none",
  })
})

it("opens a 41st room and searches older encrypted conversations without losing memory or history", async () => {
  const dir = runtimeDataPath(baseDir, "personalAssistant", "isolated")
  const spaces = new ModelStorage(dir)
  const s = (await openSpace()).json()
  const previous = spaces.read(ownerId) as object
  onTestFinished(() => spaces.write(ownerId, previous))
  const history = new History(dir, ownerId)
  const rooms: z.infer<typeof room>[] = Array.from({ length: 40 }, (_, i) => ({
    id: randomUUID(), title: "会话" + i, messages: [{ role: "user", text: "问" }, { role: "assistant", text: "答" }],
  }))
  const old = rooms[39]!
  old.messages = Array.from({ length: 66 }, (_, n) => ({
    role: n % 2 ? "assistant" : "user", text: n === 0 ? "早期SearchHit" : "旧消息" + n,
  }))
  old.messages[1]!.text = '```smbot-chart\n{"version":1,"type":"bar","title":"项目统计","points":[' +
    '{"label":"一月","value":12},{"label":"ChartNeedle","value":19}]}\n```'
  history.compact(old)
  const config = documentSchema.parse(new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated")).read(ownerId))
  spaces.write(ownerId, { ...previous, rooms, main: rooms[0]!.id, memory: "保留这条记忆", memories: undefined,
    model: s.models[0].id, modelRevision: config.revision, training: [], revision: s.revision })
  const created = await post({ ...send(s), readOnly: true, requestId: randomUUID(), focus: null })
  expect(created.statusCode).toBe(200)
  const first = created.json()
  expect(first.memory).toContain("保留这条记忆")
  expect(first.roomCount).toBe(41)
  expect(first.rooms.length).toBeLessThan(4)
  expect(first.rooms[0].id).not.toBe(old.id)
  const list = { action: "conversations", revision: first.revision }
  const head = (await post(list)).json()
  expect(head.items).toHaveLength(40)
  expect(head.items[0].id).toBe(rooms[0]!.id)
  expect(head.items.some((r: object) => "messages" in r)).toBe(false)
  const opened = (await post({ action: "open", focus: null, includeRecent: true })).json()
  expect(opened.recent).toEqual(head)
  expect(opened.rooms.length).toBeLessThan(4)
  expect((await post({ action: "open", focus: null })).json().recent).toBeUndefined()
  const tail = (await post({ ...list, cursor: opened.recent.next })).json()
  expect(tail.items.map((r: { id: string }) => r.id)).toEqual([old.id])
  expect(tail.next).toBeUndefined()
  const query = { ...list, query: "searchhit" }
  let found = (await post(query)).json()
  if (found.next) found = (await post({ ...query, cursor: found.next })).json()
  expect(found.items).toMatchObject([{ id: old.id, page: 1, match: 0, preview: "早期SearchHit" }])
  const chartHit = (await post({ ...list, query: "chartneedle", cursor: head.next })).json()
  expect(chartHit.items).toMatchObject([{ id: old.id, page: 1, match: 1, preview: "柱状图 · 项目统计" }])
  expect((await post({ ...list, revision: s.revision })).statusCode).toBe(409)
  expect((await post({ ...list, cursor: { offset: -1 } })).statusCode).toBe(400)
  const foreign = (await post({ action: "open", focus: old.id }, other)).json()
  expect(foreign.rooms.some((r: { id: string }) => r.id === old.id)).toBe(false)
  expect((await post({ action: "page", revision: foreign.revision, room: old.id, index: 1 }, other)).statusCode).toBe(404)
  const restored = (await post({ action: "open", focus: old.id })).json()
  expect(restored.rooms.find((r: { id: string }) => r.id === old.id).messages).toEqual(old.messages)
  const reply = await post({ ...send(restored), room: old.id, readOnly: true, requestId: randomUUID(), focus: old.id })
  expect(reply.statusCode).toBe(200)
  expect(reply.json().rooms[0].id).toBe(old.id)
  expect(reply.json().rooms[0].messages.slice(0, -2)).toEqual(old.messages)
  expect(reply.json().memory).toContain("保留这条记忆")
  expect(reply.json().roomCount).toBe(41)
  expect(history.page(old, 1)[0]?.text).toBe("早期SearchHit")
})

it("migrates protected preview data only after a single successful verification", async () => {
  const store = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  const salt = randomBytes(16).toString("hex")
  const previous = store.read(ownerId) as { revision: number }
  const legacy = {
    ...previous,
    version: 1,
    salt,
    verifier: scryptSync(phrase, salt, 32).toString("hex"),
    memory: "旧记忆",
  }
  // The old password-protected format only had the free-form field.
  Reflect.deleteProperty(legacy, "memories")
  store.write(ownerId, legacy)
  expect((await openSpace()).json()).toEqual({ requiresPhrase: true })
  expect((await post({ action: "memory", memory: "覆盖", revision: previous.revision })).statusCode).toBe(409)
  expect((await post({ action: "open", phrase: randomUUID() })).statusCode).toBe(403)
  expect(store.read(ownerId)).toEqual(legacy)
  const migrated = await post({ action: "open", phrase })
  expect(migrated.json().memory).toBe("旧记忆")
  expect(migrated.body).not.toMatch(/verifier|salt/)
  expect(store.read(ownerId)).not.toHaveProperty("verifier")
  expect((await openSpace()).json()).toEqual(migrated.json())
})

it("reviews inferred preferences before recall and keeps paused and deleted items out of new chats", async () => {
  const { revision } = (await openSpace()).json()
  const space = (await post({ action: "memory", revision, memories: [{ text: "明确偏好", paused: false }] })).json()
  const suggested = (await post({ ...send(space), text: "我平时喜欢先看结论" })).json()
  expect(suggested.rooms[0].pending).toBe(true)
  expect(suggested.memory).toBe("明确偏好")
  const confirm = { action: "decision", revision: suggested.revision, room: suggested.rooms[0].id, accept: true }
  const accepted = (await post(confirm)).json()
  expect(accepted.memories[1]).toEqual({ source: "assistant", text: "先看结论", paused: false })
  expect((await post(confirm)).statusCode).toBe(409)
  const ask = async (s: View) => (await post({ ...send(s), text: "查看已启用偏好" })).json()
  transport.mockClear()
  const next = await ask(accepted)
  const query = JSON.parse(String(transport.mock.calls.at(-1)![1]!.body))
  const names = query.tools.map((t:{function:{name:string}}) => t.function.name)
  expect(names).toContain("list_projects")
  expect(names).not.toContain("remember")
  expect(names).not.toContain("create_project")
  expect(next.rooms[0].messages[1].text).toContain("先看结论")
  const paused = { text: "先看结论", paused: true }
  const change = { action: "memory", revision: next.revision, memories: [paused, { text: "分点", paused: false }] }
  expect((await post({ ...change, memories: [paused, paused] })).statusCode).toBe(422)
  const saved = (await post(change)).json()
  expect(saved.memory).toBe("分点")
  expect((await ask(saved)).rooms[0].messages[1].text).toBe("分点")
  const reopened = (await openSpace()).json()
  expect(reopened.memories[0]).toEqual({ ...paused, source: "assistant" })
  expect((await openSpace(other)).body).not.toContain("先看结论")
  const forgotten = (await post({ ...change, revision: reopened.revision, memories: [] })).json()
  expect((await ask(forgotten)).rooms[0].messages[1].text).toBe("暂无偏好")
}, 20000)

it("recovers a decision beyond the old excerpt after 110 turns and reuses the checkpoint", async () => {
  const dir = runtimeDataPath(baseDir, "personalAssistant", "isolated")
  const store = new ModelStorage(dir)
  await openSpace()
  const initial = store.read(ownerId) as { rooms: z.infer<typeof room>[] }
  const r: z.infer<typeof room> = { id: randomUUID(), title: "项目", messages: [] }
  const history = new History(dir, ownerId)
  for (let i = 1; i <= 110; i++) {
    r.messages.push({ role: "user", text: i === 1 ? "资料".repeat(150) + "待确认事项：周五复核验收范围。" : "问题" + i },
      { role: "assistant", text: "答复" + i })
    history.compact(r)
  }
  store.write(ownerId, { ...initial, rooms: [r, ...initial.rooms] })
  const first = (await openSpace()).json()
  const ask = (s: View) => post({ ...send(s), room: r.id, text: "还有哪些待确认事项？" })
  transport.mockResolvedValueOnce(new Response("broken"))
  expect((await ask(first)).statusCode).toBe(422)
  expect((await openSpace()).json().rooms[0].summary).toBeUndefined()
  expect(new History(dir, ownerId).page(r, 1)[0]!.text).toContain("周五复核")
  transport.mockClear()
  const response = await ask(first)
  expect(response.statusCode).toBe(200)
  expect(response.json().rooms[0].messages.at(-1).text).toContain("周五复核验收范围")
  expect(transport).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body)).tools ?? []).toHaveLength(0)
  transport.mockClear()
  const follow = await ask((await openSpace()).json())
  expect(follow.json().rooms[0].messages.at(-1).text).toContain("周五复核验收范围")
  expect(transport).toHaveBeenCalledTimes(1)
}, 20000)

it("learns only adopted drafts, matches audience and intent, pauses, restores and withdraws deleted sources", async () => {
  const sendDraft = async (text: string) => {
    const s = (await openSpace()).json()
    const r = await post({ ...send(s), text, requestId: randomUUID() })
    expect(r.statusCode, r.body).toBe(200)
    return r.json()
  }
  const adopt = async (text: string) => {
    const s = await sendDraft(text)
    const room = s.rooms[0]
    const feedback = { action: "feedback", value: "adopted", revision: s.revision, room: room.id, request: room.messages.at(-1).requestId }
    expect((await post(feedback, other)).statusCode).toBe(409)
    expect((await post(feedback)).json().training).toBe(true)
    await vi.waitFor(async () => expect((await openSpace()).json().training).toBe(false), { timeout: 7000 })
    return (await openSpace()).json()
  }
  const first = await adopt("帮我写内部周报：一期验收")
  expect(first.learned[0]).toMatchObject({ state: "draft", topic: "周报" })
  expect((await openSpace(other)).json().learned).toEqual([])
  const second = await adopt("帮我写内部周报：二期验收")
  const id = second.learned[0].id
  expect(second.learned[0].state).toBe("trial")
  expect(second.learned[0].sources).toHaveLength(2)
  expect((await sendDraft("帮我写内部周报：三期验收")).rooms[0].messages.at(-1).text).toContain("沿用周报方法")
  for (const text of ["不要写内部周报，找上周原文", "帮我写客户周报"]) {
    const message = (await sendDraft(text)).rooms[0].messages.at(-1)
    expect(message.outcome.skill).toBeUndefined()
  }
  const update = async (change: string, instructions?: string) => {
    const revision = (await openSpace()).json().revision
    const r = await post({ action: "skill", id, revision, update: { change, instructions } })
    expect(r.statusCode).toBe(200)
    return r.json()
  }
  await update("pause")
  expect((await sendDraft("帮我写内部周报：四期验收")).rooms[0].messages.at(-1).text).not.toContain("沿用")
  expect((await update("edit", "按负责人排序")).learned[0].instructions).toBe("按负责人排序")
  expect((await update("restore")).learned[0].instructions).toContain("风险")
  const enabled = await update("activate")
  const forgotten = (await post({ action: "forget", room: first.rooms[0].id, revision: enabled.revision })).json()
  expect(forgotten.learned[0].state).toBe("paused")
  expect(forgotten.learned[0].sources).toHaveLength(1)
  expect((await update("delete")).learned).toHaveLength(0)
}, 25000)

it("continues a selected personal follow-up in another room, without inheriting unrelated ones", async () => {
  const s = (await openSpace()).json()
  const req = { ...send(s), text: "提醒我：2028-03-04 青禾维修回执", requestId: randomUUID() }
  const created = (await post(req)).json()
  const task = created.tasks[0]
  expect(task.due).toBe("2028-03-04")
  expect((await post(req)).json().tasks).toHaveLength(1)
  const b = (await openSpace(other)).json()
  expect(b.tasks).toHaveLength(0)
  expect((await post({ ...send(b), taskId: task.id, text: "继续跟进" }, other)).statusCode).toBe(409)
  const next = (await post({ ...send(created), taskId: task.id, text: "继续跟进" })).json()
  expect(next.rooms[0].messages.at(-1).text).toContain("青禾维修回执")
  const done = (await post({ action: "task", revision: next.revision, change: "done", id: task.id })).json()
  expect(done.tasks[0].done).toBe(true)
  expect((await post({ ...send(done), taskId: task.id, text: "继续跟进" })).statusCode).toBe(409)
})

it("tracks two goals in the main room and learns across distinct periods without counting edits", async () => {
  const first = (await openSpace()).json()
  let room = first.main
  const ask = async (text: string) => {
    const current = (await openSpace()).json()
    const r = await post({ ...send(current), requestId: randomUUID(), room, text })
    expect(r.statusCode).toBe(200)
    const data = r.json()
    room ??= data.rooms[0].id
    return data
  }
  const adopt = async () => {
    await ask("采用这版")
    await vi.waitFor(async () => expect((await openSpace()).json().training).toBe(false), {timeout: 5000})
    return (await openSpace()).json()
  }
  const draft = await ask("帮我写内部周报：第一期验收\n提醒我：2028-03-05 核对恢复依据")
  const answer = draft.rooms[0].messages.at(-1)
  expect(answer.outcome.followUpId).toBe(draft.tasks[0].id)
  expect(answer.text).not.toContain("核对恢复依据")
  expect((await adopt()).learned[0].state).toBe("draft")
  await ask("帮我写内部周报：第一期修订")
  expect((await adopt()).learned[0].state).toBe("draft")
  await ask("帮我写内部周报：第二期回访")
  const trial = await adopt()
  expect(trial.learned[0]).toMatchObject({state:"trial"})
  expect(trial.learned[0].sources).toHaveLength(2)
  const next = await ask("帮我写内部周报：第三期回访")
  expect(next.rooms[0].messages.at(-1).outcome.skill).toBe("周报")
  expect((await ask("不采用这版")).learned[0].state).toBe("paused")
  const partial = await ask("帮我写内部周报：第四期回访\n提醒我：2028-02-31 核对恢复依据")
  const reply = partial.rooms[0].messages.at(-1)
  expect(reply.text).toContain("周报草稿")
  expect(reply.outcome.followUpError).toContain("有效日期")
  expect(partial.tasks).toHaveLength(trial.tasks.length)
}, 25000)

it("relearns from later accepted drafts and validates the replacement outside the training set", async () => {
  const view = async () => (await openSpace(other)).json()
  const baseline = (await openSpace()).json().quality
  const previous = (await view()).quality.drafts
  let room: string | undefined
  const round = async (period: number, value: string, extra = "验收") => {
    const before = await view()
    const reply = await post(
      { ...send(before), room, requestId: randomUUID(), text: "帮我写内部周报：第" + period + "期" + extra },
      other,
    )
    expect(reply.statusCode).toBe(200)
    const next = reply.json()
    room = next.rooms[0].id
    const answer = next.rooms[0].messages.at(-1)
    const request = { action: "feedback", room, request: answer.requestId, revision: next.revision, value }
    if (period === 1) expect((await post({ ...request, value: "direct" }, other)).statusCode).toBe(422)
    const response = await post(request, other)
    expect(response.statusCode).toBe(200)
    expect((await post(request, other)).statusCode).toBe(409)
    await vi.waitFor(async () => expect((await view()).training).toBe(false), { timeout: 5000 })
    return { state: await view(), answer, request }
  }
  await round(1, "adopted")
  await round(2, "direct")
  const refused = await round(3, "rejected")
  expect(refused.state.learned[0]).toMatchObject({ state: "paused", reason: "relearning" })
  expect((await round(4, "adopted", "结论优先")).state.learned[0].hasCandidate).toBe(true)
  const repaired = await round(5, "adopted", "结论优先")
  expect(repaired.state.learned[0]).toMatchObject({ state: "trial", version: 2, wins: 0, reason: "revised" })
  const win = await round(6, "direct", "分行演示")
  expect(win.answer.text).toBe("结论：验收通过\n进展：第六期\n风险：无")
  expect(win.answer.outcome.draftReview).toBe("reordered")
  const final = await round(7, "direct")
  const skill = final.state.learned[0]
  expect(skill).toMatchObject({
    state: "active",
    reason: "validated",
    wins: 2,
    results: { uses: 2, adopted: 2, corrected: 1 },
  })
  expect(skill).not.toHaveProperty("rejected")
  expect(final.state).not.toHaveProperty("samples")
  expect(final.state.quality.repeat).toMatchObject({ total: 6, direct: 3, adopted: 5, rejected: 1 })
  expect(final.state.quality.withSkill).toMatchObject({ total: 3, direct: 2 })
  expect((await openSpace()).json().quality).toEqual(baseline)
  const undone = await post({ ...win.request, value: "rejected", revision: final.state.revision }, other)
  expect(undone.json().learned[0].state).toBe("paused")
  const removed = await post({ action: "forget", room, revision: undone.json().revision }, other)
  expect(removed.json().quality.drafts).toEqual(previous)
  expect(removed.json().learned).toEqual([])
}, 25000)

it("reuses the member worker for implicit preferences, scopes them to the owner and retracts evidence on forget", async () => {
  const view = async () => (await openSpace(other)).json()
  const baseline = (await openSpace()).json().insights
  const ask = async (text: string) => {
    const response = await post({ ...send(await view()), requestId: randomUUID(), text }, other)
    expect(response.statusCode).toBe(200)
    await vi.waitFor(async () => expect((await view()).training).toBe(false), { timeout: 6000 })
    return view()
  }
  const first = await ask("以后回答请开门见山")
  expect(first.insights[0]).toMatchObject({ active: false, scene: "日常答复" })
  const second = await ask("以后回答请开门见山")
  const id = second.insights[0].id
  expect(second.insights[0]).toMatchObject({ active: true, label: "先给结论，再展开说明" })
  expect((await openSpace()).json().insights).toEqual(baseline)
  const update = { change: "pause", id }
  expect((await post({ action: "reflection", revision: first.revision, update }, other)).statusCode).toBe(409)
  const original = second.memories.map(({ text, scope, paused }: { text: string; scope?: string; paused: boolean }) =>
    ({ text, scope, paused }))
  const remember = async (text?: string) => {
    const memories = text ? [...original, { text, scope: "回访", paused: false }] : original
    expect((await post({ action: "memory", revision: (await view()).revision, memories }, other)).statusCode).toBe(200)
  }
  await remember("回访代号为青禾")
  expect((await ask("怎样做好回访？")).rooms[0].messages.at(-1).text).toContain("先说结论")
  await remember("回访时先列风险")
  expect((await ask("怎样做好回访？")).rooms[0].messages.at(-1).outcome.experience).toBeUndefined()
  await remember()
  const removed = await post({ action: "forget", room: first.rooms[0].id, revision: (await view()).revision }, other)
  expect(removed.json().insights[0]).toMatchObject({ active: false })
  expect((await ask("如何安排复盘？")).rooms[0].messages.at(-1).text).not.toContain("先说结论")
  const deleted = await post({ action: "reflection", revision: (await view()).revision, update: { change: "delete", id } }, other)
  expect(deleted.json().insights).toEqual([])
}, 25000)

it("trains, tries and pauses an automatic method from conversation alone without inflating direct acceptance", async () => {
  const view = async () => (await openSpace(other)).json()
  const baseline = await view()
  let room: string | undefined
  const say = async (text: string) => {
    const response = await post({ ...send(await view()), room, requestId: randomUUID(), text }, other)
    expect(response.statusCode).toBe(200)
    room = response.json().rooms[0].id
    await vi.waitFor(async () => expect((await view()).training).toBe(false), { timeout: 6000 })
    return view()
  }
  await say("帮我写内部周报：第一期上线")
  await say("这版可以直接用")
  await say("帮我写内部周报：第二期回访")
  const trial = await say("这版可以定稿了")
  expect(trial.learned[0]).toMatchObject({ state: "trial", wins: 0 })
  expect(trial.quality.work.natural).toBe(baseline.quality.work.natural + 2)
  expect(trial.quality.repeat.direct).toBe(baseline.quality.repeat.direct)
  const draft = await say("帮我写内部周报：第三期复盘")
  expect(draft.rooms[0].messages.at(-1).outcome.skillId).toBe(trial.learned[0].id)
  const corrected = await say("不对，先给结论")
  expect(corrected.learned[0]).toMatchObject({ state: "paused", reason: "relearning" })
  expect(corrected.quality.work.corrected).toBe(baseline.quality.work.corrected + 1)
  expect(corrected.quality.repeat.rejected).toBe(baseline.quality.repeat.rejected)
  const next = await say("帮我写内部周报：第四期交接")
  expect(next.rooms[0].messages.at(-1).outcome.skillId).toBeUndefined()
  const removed = await post({ action: "forget", room, revision: next.revision }, other)
  expect(removed.json().learned).toEqual(baseline.learned)
  expect(removed.json().quality).toEqual(baseline.quality)
}, 30000)

it("attributes verified changes to the right experience and suppresses an ineffective hint across turns", async () => {
  const view = async () => (await openSpace(other)).json()
  const baseline = (await openSpace()).json().insights
  let room: string | undefined
  const say = async (text: string) => {
    const reply = await post({ ...send(await view()), room, requestId: randomUUID(), text }, other)
    expect(reply.statusCode).toBe(200)
    room = reply.json().rooms[0].id
    return reply.json()
  }
  for (const n of [1, 2]) {
    await say("帮我写内部周报：第" + n + "期")
    await say("不对，先给结论")
  }
  const draft = await say("帮我写内部周报：第3期顺序核对")
  expect(draft.rooms[0].messages.at(-1).text).toBe("结论：通过\n进展：已回访\n风险：无")
  expect(draft.insights[0].effect).toMatchObject({ uses: 1, repaired: 1, supported: 0 })
  await say("这版可以直接用")
  await vi.waitFor(async () => expect((await view()).training).toBe(false), { timeout: 6000 })
  expect((await view()).insights[0].effect.supported).toBe(1)
  for (const n of [4, 5, 6]) await say("帮我写内部周报：第" + n + "期顺序偏差")
  const stopped = (await view()).insights[0]
  expect(stopped).toMatchObject({ active: false, effect: { reason: "missed", uses: 4, missed: 3 } })
  expect(stopped).not.toHaveProperty("effects")
  const after = await say("帮我写内部周报：第7期")
  expect(after.rooms[0].messages.at(-1).outcome.experience).toBeUndefined()
  expect((await openSpace()).json().insights).toEqual(baseline)
  const resumed = await post({ action: "reflection", revision: after.revision, update: { change: "resume", id: stopped.id } }, other)
  expect(resumed.json().insights[0]).toMatchObject({ active: true, effect: { uses: 0 } })
  const removed = await post({ action: "forget", room, revision: resumed.json().revision }, other)
  expect(removed.json().insights).toEqual([])
}, 30000)

it("retains the member's final order across rooms, without votes or ambient learning", async () => {
  const view = async () => (await openSpace(other)).json()
  const baseline = await view()
  const ownerInsights = (await openSpace()).json().insights
  const say = async (text: string, room?: string) => {
    const reply = await post({ ...send(await view()), room, requestId: randomUUID(), text }, other)
    expect(reply.statusCode).toBe(200)
    return reply.json()
  }
  const rooms: string[] = []
  for (const week of [1, 2, 3]) {
    const result = await say("帮我写内部周报：第" + week + "期顺序核对")
    const current = result.rooms[0]
    rooms.push(current.id)
    if (week < 3) {
      const edit = await say("我最后发的是：\n风险：无\n进展：已回访\n结论：通过", current.id)
      expect(edit.insights[0].active).toBe(week === 2)
      expect(edit.quality.drafts.adopted).toBe(baseline.quality.drafts.adopted)
    } else {
      expect(current.messages.at(-1).text).toBe("风险：无\n进展：已回访\n结论：通过")
      expect(result.insights[0].effect).toMatchObject({ repaired: 1, supported: 0 })
    }
  }
  expect(new Set(rooms).size).toBe(3)
  expect((await openSpace()).json().insights).toEqual(ownerInsights)
  for (const room of rooms) {
    const reply = await post({ action: "forget", room, revision: (await view()).revision }, other)
    expect(reply.statusCode).toBe(200)
  }
  expect((await view()).insights).toEqual(baseline.insights)
}, 30000)

it("advises from verified task completion across conversations and drops the hint when a task reopens", async () => {
  const view = async () => (await openSpace(other)).json()
  const say = async (text: string, room?: string) => {
    const reply = await post({ ...send(await view()), text, room, requestId: randomUUID() }, other)
    expect(reply.statusCode).toBe(200)
    return reply.json()
  }
  const commit = async (text: string, room?: string) => {
    const proposed = await say(text, room)
    expect(proposed.rooms[0].pending).toBe(true)
    const reply = await post({
      action: "decision", revision: proposed.revision, room: proposed.rooms[0].id, accept: true,
    }, other)
    expect(reply.json().projectChanged).toBe(true)
    return proposed.rooms[0].id
  }
  const records: string[] = []
  for (const n of ["甲", "乙"]) {
    const room = await commit("创建项目：排障演练" + n)
    records.push(room)
    await commit("把「复现故障" + n + "」进度更新为100%", room)
    await commit("把「定位根因" + n + "」进度更新为100%", room)
  }
  const find = (d: { insights: {scene: string;active: boolean}[] }) => d.insights.find(p => p.scene === "故障排查")
  expect(find(await view())).toMatchObject({ active: true, results: { onTime: 2 } })
  expect(find((await openSpace()).json())).toBeUndefined()
  const ask = "故障排查怎么安排？"
  const advice = await say(ask)
  expect(advice.rooms[0].messages.at(-1).text).toContain("先复现故障")
  records.push(advice.rooms[0].id)
  await commit("把「复现故障乙」进度更新为60%", records[1])
  expect(find(await view())).toMatchObject({ active: false, results: { onTime: 1, pending: 1 } })
  const next = await say(ask)
  records.push(next.rooms[0].id)
  expect(next.rooms[0].messages.at(-1).text).not.toContain("先复现故障")
  for (const room of records)
    expect((await post({ action: "forget", room, revision: (await view()).revision }, other)).statusCode).toBe(200)
  expect(find(await view())).toBeUndefined()
}, 45000)

it("交班撤回后旧预览失效，含糊续问不恢复写入，明确改口才允许新预览", async () => {
  let s = (await openSpace()).json()
  let room: string | undefined
  const ask = async (text: string) => {
    const response = await post({ ...send(s), requestId: randomUUID(), room, text })
    expect(response.statusCode).toBe(200)
    s = response.json()
    room = s.rooms[0].id
    return s.rooms[0].messages.at(-1)
  }
  const exposed = () => {
    const body = JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body))
    return (body.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name) as string[]
  }
  const before = execute.mock.calls.length
  expect((await ask("创建项目：夜班复核")).outcome.effect).toBe("prepared")
  const revision = s.revision
  const draft = await ask("刚才的项目先不建了。整理两条交班提醒，不用工具，不创建任务，也不要委派助手。")
  expect(draft.outcome).toMatchObject({ goal: "answered", effect: "none" })
  expect(exposed()).toEqual([])
  expect(execute.mock.calls.length).toBe(before)
  expect((await post({ action: "decision", accept: true, room, revision })).statusCode).toBe(409)
  s = (await openSpace()).json()
  await ask("再短一点。")
  await ask("就按刚才的来，继续。")
  expect(exposed()).not.toContain("create_project")
  expect(exposed()).not.toContain("message_bot")
  await ask("不要创建任务，只将现有任务进度更新为60%，不外发。")
  expect(exposed()).toContain("update_task_progress")
  expect(exposed()).not.toContain("create_task")
  expect(exposed()).not.toContain("create_project")
  expect(exposed()).not.toContain("message_bot")
  expect((await ask("创建项目：夜班复核")).outcome.effect).toBe("prepared")
  await post({ action: "decision", accept: false, room, revision: s.revision })
  expect((await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })).body).not.toContain("夜班复核")
}, 30000)

it("仅提及不保存笔记，不要求连接笔记插件，不用写入回执替代稿件", async () => {
  const s = (await openSpace()).json()
  const reply = await post({ ...send(s), text: "改成给客户的两句回复，暂不发出，不保存为笔记。" })
  expect(reply.json().rooms[0].messages.at(-1).outcome).toMatchObject({ goal: "answered", effect: "none" })
})

it("keeps the workspace usable if the optional counter is damaged", async () => {
  const dir = runtimeDataPath(baseDir, "personalAssistant", "isolated")
  writeFileSync(path.join(dir, "activity", ownerId + ".enc"), "bad")
  expect(await activityOf(owner)).toBeNull()
  expect((await post(send((await openSpace()).json()))).statusCode).toBe(200)
  expect(await activityOf(owner)).toBeNull()
  expect((await activityOf(other)).counts).toHaveLength(28)
})

it("私聊需本人确认，支持取消、刷新、多人发送与查历史，自动概括由收件人开启", async () => {
  const notices = async () => (await app.inject({ url, headers: { cookie: other } })).json().chatNotices
  const inbox = async () => (await app.inject({ url: "/api/team-chat/inbox", method: "POST", headers: { cookie: other },
    payload: { viewer: "t00900012", details: true } })).json()
  const ask = async (text: string) => {
    const space = (await openSpace()).json()
    const response = await post({ ...send(space), model: space.model, text })
    expect(response.statusCode, response.body).toBe(200)
    return response.json()
  }
  const decide = (view: { rooms: { id: string }[]; revision: number }, accept: boolean) =>
    post({ action: "decision", room: view.rooms[0]!.id, accept, revision: view.revision })
  const text = "告诉t00900012、t00900013，三点评审"
  const first = await ask(text)
  expect(first.rooms[0].chatPreview).toBe(true)
  expect(first.rooms[0].messages.at(-1).text).toContain("合成账号（t00900012）、合成账号（t00900013）")
  expect((await decide(first, false)).json().rooms[0].messages.at(-1).text).toContain("未发送")
  expect((await inbox()).unread).toBe(0)
  expect(await notices()).toBeUndefined()
  const config = (await openSpace(other)).json()
  expect(config.chatReplies).toBe(false)
  const toggle = { action: "memory", revision: config.revision, memory: config.memory, chatSummaries: true, chatReplies: true }
  expect((await post({ ...toggle, chatSummaries: false }, other)).statusCode).toBe(422)
  expect((await post(toggle, other)).json().chatSummaries).toBe(true)
  expect((await post(toggle, other)).statusCode).toBe(409)
  await ask(text)
  const preview = (await openSpace()).json()
  expect((await inbox()).unread).toBe(0)
  const sent = await decide(preview, true)
  expect(sent.json().rooms[0].messages.at(-1).text).toContain("发送给 2 位同事")
  expect((await decide(preview, true)).statusCode).toBe(409)
  expect((await inbox()).unread).toBe(1)
  await vi.waitFor(async () => expect(await notices()).toMatchObject([{ username: "t00900011", summary: "同事提到三点评审" }]),
    { timeout: 20000, interval: 250 })
  expect((await inbox()).unread).toBe(1)
  const history = await ask("查看我和t00900012的聊天记录，搜索评审")
  expect(history.rooms[0].messages.at(-1).text).toContain("本人 · 三点评审")
  const [notice] = await notices()
  expect(notice).toMatchObject({ draft: "收到，我先看一下。", original: "三点评审" })
  const confirmation = { action: "confirm-chat-reply", revision: config.revision + 1,
    peer: notice.username, name: notice.name, last: notice.last, text: "改过的回复" }
  expect((await post({ ...confirmation, peer: "t00900013" }, other)).statusCode).toBe(409)
  expect((await post({ ...confirmation, username: "t00900011" }, other)).statusCode).toBe(403)
  expect((await post({ ...confirmation, text: " " }, other)).statusCode).toBe(400)
  expect((await post({ ...confirmation, revision: config.revision }, other)).statusCode).toBe(409)
  expect((await post(confirmation, other)).json()).toEqual({ ok: true })
  expect((await post(confirmation, other)).json()).toEqual({ ok: true })
  expect((await post({ ...confirmation, text: "重复" }, other)).statusCode).toBe(409)
  expect((await notices())[0].draft).toBeUndefined()
  expect((await inbox()).unread).toBe(1)
  expect((await inbox()).recent[0].preview).toBe("改过的回复")
  const disabled = await post({ ...toggle, revision: config.revision + 1, chatReplies: undefined, chatSummaries: false }, other)
  expect(disabled.json()).toMatchObject({ chatReplies: false, chatSummaries: false })
  expect(await notices()).toBeUndefined()
}, 60000)

it("binds immutable files to completed replies and prevents rebinding after deletion", async () => {
  const first = { ...send((await openSpace()).json()), text: "生成验收周报.md 文件", requestId: randomUUID() }
  const response = await post(first)
  expect(response.statusCode, response.body.slice(0, 90)).toBe(200)
  const initial = response.json()
  const room = initial.rooms[0].id
  const original = initial.rooms[0].messages[1]
  expect(original.text).toBe("周报已整理。")
  expect(original.content).toMatchObject({ version: 1, blocks: [{ type: "markdown" }, { type: "file" }] })
  const id = original.content.blocks[1].id
  const read = (key: string, cookie = owner, mode = "preview") =>
    app.inject({ url: url + "?artifact=" + key + "&" + mode + "=1", headers: { cookie } })
  await openSpace(other)
  expect((await read(id, other)).statusCode).toBe(404)
  expect((await read(id, admin)).statusCode).toBe(403)
  const second = { ...send(initial), room, text: "把上一份文件改为复核通过", requestId: randomUUID() }
  const revised = await post(second)
  expect(revised.statusCode, revised.body.slice(0, 90)).toBe(200)
  const reopened = (await post(second)).json()
  expect(reopened.artifacts).toHaveLength(2)
  const [a,b] = reopened.artifacts
  expect(a).toMatchObject({ id, version: 1, name: "验收周报.md" })
  expect(b).toMatchObject({ series: a.series, version: 2 })
  expect((await read(id)).body).toContain("待复核")
  const download = await read(b.id, owner, "download")
  expect(download.headers["content-disposition"]).toContain("attachment")
  expect(download.body).toContain("复核通过")
  expect((await post({ ...send(reopened), text: first.text })).statusCode).toBe(422)
  const removed = (await post({ revision: reopened.revision, action: "remove", name: a.name })).json()
  const upload = await post({ revision: removed.revision, action: "upload", file: { name: a.name, text: "另一份文件" } })
  expect(upload.statusCode).toBe(200)
  expect(upload.json().artifacts).toEqual([])
  expect((await read(id)).statusCode).toBe(404)
  expect((await read(b.id)).statusCode).toBe(404)
}, 15000)

it("publishes personal report revisions only for the selected room and reads the selected edition on follow-up", async () => {
  const start = (await openSpace()).json()
  const make = { ...send(start, "数据.csv"), text: "生成一份数据分析报告", requestId: randomUUID() }
  const result = await post(make)
  expect(result.statusCode).toBe(200)
  const first = result.json()
  const edition = first.artifacts.at(-1)
  expect(edition).toMatchObject({ name: "交付统计.md", version: 1, report: true })
  const room = first.rooms[0].id
  const question = { ...send(first), text: "这份报告里第一批多少件", room, edition: edition.id }
  const follow = (await post(question)).json()
  expect(follow.rooms[0].messages.at(-1).text).toContain("第一批共 25 件")
  expect(follow.artifacts).toEqual(first.artifacts)
  const revise = { ...send(follow), room, text: "修订这份报告，增加合计", edition: edition.id, requestId: randomUUID() }
  const updated = (await post(revise)).json()
  expect(updated.artifacts.at(-1)).toMatchObject({ series: edition.series, version: 2 })
  expect(updated.files.at(-1).text).toContain("合计 100 件")
  const resource = (id: string, cookie = owner, query = "source=1") =>
    app.inject({ url: url + "?artifact=" + id + "&" + query, headers: { cookie } })
  const source = (await resource(edition.id)).json()
  expect(source).toMatchObject({ question: make.text, origin: { room }, file: { name: "数据.csv" } })
  expect(first.rooms[0].messages[source.origin.index]).toMatchObject({ role: "user", text: make.text })
  expect((await resource(edition.id, owner, "input=1&preview=1")).body).toBe("1,2,3")
  expect([403,404]).toContain((await resource(edition.id, other)).statusCode)
  expect([403,404]).toContain((await resource(edition.id, other, "input=1&preview=1")).statusCode)
  expect((await resource(edition.id, owner, "source=1&before=9999")).statusCode).toBe(400)
  expect((await resource(updated.artifacts.at(-1).id)).json()).toMatchObject({
    question: revise.text, origin: { room }, file: { name: edition.name, edition: edition.id, version: 1 },
  })
  expect((await post(revise)).json().artifacts).toEqual(updated.artifacts)
  expect((await post({ ...revise, edition: updated.artifacts.at(-1).id })).statusCode).toBe(409)
  const stale = await post({ ...revise, revision: updated.revision, requestId: randomUUID() })
  expect(stale.statusCode).toBe(422)
  expect((await openSpace()).json().artifacts).toEqual(updated.artifacts)
}, 15000)

it("a login reset revokes old sessions but preserves account data, damaged data stays closed", async () => {
  const old = owner
  const reset = auth.resetPlatformPassword(ownerId)
  if (!reset.ok) throw Error()
  const password = randomUUID()
  expect(auth.changePassword(ownerId, reset.initialPassword, password)).toBe("ok")
  const next = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: "t00900011", password },
  })
  owner = SESSION_COOKIE + "=" + next.cookies.find((c) => c.name === SESSION_COOKIE)!.value
  expect((await openSpace(old)).statusCode).toBe(401)
  expect((await openSpace()).json().files[0].text).toBe("1,2,3")
  const file = path.join(runtimeDataPath(baseDir, "personalAssistant", "isolated"), ownerId + ".enc")
  expect(existsSync(file)).toBe(true)
  writeFileSync(file, "bad")
  expect((await openSpace()).statusCode).toBe(503)
})

it("同一对话仅列出电脑后可明确请求写入命令，临时只读、禁止及含糊追问仍不能准备命令", async () => {
  const pilot = Fastify()
  onTestFinished(() => pilot.close())
  pilot.addHook("onRequest", async req => {
    req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
    req.authUser = auth.userBySession(req.sessionToken)
  })
  const dir = path.join(baseDir, "computer-chat")
  seedAssistantModel(dir, ownerId)
  const model = vi.fn(assistantPreviewFetch)
  const computer = vi.fn()
  registerAssistant(pilot, dir, auth, model, undefined, {}, undefined, undefined, undefined, undefined, {
    personalComputers: () => [{ id: "h123", name: "测试甲", os: "macos", state: "online", pairing: "test", generation: 1 }],
    computer,
  })
  const request = async (payload: object) => {
    const response = await pilot.inject({ method: "POST", url, headers: { cookie: owner }, payload: { username: "t00900011", ...payload } })
    expect(response.statusCode).toBe(200)
    return response.json()
  }
  let view = await request({ action: "open" })
  const ask = async (text: string, readOnly = false) => {
    model.mockClear()
    view = await request({ ...send(view), room: view.rooms[0]?.id, text, readOnly, requestId: randomUUID() })
    const body = JSON.parse(String(model.mock.calls.at(-1)?.[1]?.body))
    return (body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
  }
  const command = "在「测试甲」电脑上执行命令 echo OK > result.txt"
  expect(await ask("仅列出我的电脑")).toContain("list_computers")
  expect(await ask(command)).toEqual(["prepare_command"])
  expect(await ask("仅列出我的电脑")).not.toContain("prepare_command")
  expect(await ask("在测试甲电脑上按上面执行")).not.toContain("prepare_command")
  expect(await ask(command, true)).not.toContain("prepare_command")
  expect(await ask("在测试甲电脑上不要执行命令 echo OK")).not.toContain("prepare_command")
  expect(await ask("查看测试甲电脑的命令执行结果")).not.toContain("prepare_command")
  expect(await ask(command)).toEqual(["prepare_command"])
  expect(computer).not.toHaveBeenCalled()
})

it.each([false, true])("连续电脑任务只用原卡回执，重复请求不重放，取回后停止（完全控制 %s）", async full => {
  const pilot = Fastify()
  onTestFinished(() => pilot.close())
  pilot.addHook("onRequest", async req => {
    req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
    req.authUser = auth.userBySession(req.sessionToken)
  })
  const dir = path.join(baseDir, "computer-flow-" + full)
  seedAssistantModel(dir, ownerId)
  const model = vi.fn(assistantPreviewFetch)
  const computer = vi.fn(async (_u, _h, _g, p) => ({
    ...(p.op === "stat" ? { size: 7, version: "a".repeat(64) } : {}),
    state: "succeeded" as const, code: 0, output: p.command === "echo FLOW_A" ? "FLOW_A" : "FLOW_B",
  }))
  registerAssistant(pilot, dir, auth, model, undefined, {}, undefined, undefined, undefined, undefined, {
    personalComputers: () => [{ id: "h123", name: "测试甲", os: "macos", state: "online", pairing: "test", generation: 1, ...(full ? { assistantControl: true as const } : {}) }],
    computer,
  })
  const request = async (payload: object, status = 200) => {
    const response = await pilot.inject({ method: "POST", url, headers: { cookie: owner }, payload: { username: "t00900011", ...payload } })
    expect(response.statusCode, response.body.slice(0, 200)).toBe(status)
    return response.json()
  }
  const text = "在测试甲电脑上先执行 echo FLOW_A，然后根据输出执行第二条命令，再取回 ~/flow.txt"
  const start = await request({ action: "open" })
  let view = await request({ ...send(start), text, requestId: randomUUID() })
  const last = () => view.rooms[0].messages.at(-1)
  const next = () => ({ ...send(view), text, room: view.rooms[0].id, resumeComputer: true, requestId: last().computerNext })
  const control = (control: object) => request({ action: "computers", control })
  const confirm = (id: string) => control({ op: "confirm", id, remember: false })
  const first = next()
  expect(first.requestId).toBeTruthy()
  if (full) {
    expect(computer).toHaveBeenCalledTimes(1)
    view = await request(first)
    expect(computer).toHaveBeenCalledTimes(2)
    await request(first)
    expect(computer).toHaveBeenCalledTimes(2)
    view = await request(next())
    expect(last().computerNext).toBeUndefined()
    const cards = await control({ op: "cards", ids: last().computerJobs })
    expect(cards.map((c: { action: { op: string } }) => c.action.op)).toEqual(["command", "command", "download"])
    expect(cards[2].result).toMatchObject({ state: "succeeded", size: 7 })
    expect(last().text).toContain("下载原件")
    expect(last().outcome).toMatchObject({ goal: "fulfilled", evidence: "provider" })
    expect(computer).toHaveBeenCalledTimes(3)
    return
  }
  await request(first, 409)
  expect(computer).not.toHaveBeenCalled()
  await confirm(last().computerJobs[0])
  const [other] = await control({ op: "prepare", actions: [{ op: "command", host: "h123", command: "echo other" }] })
  await confirm(other.id)
  await request({ ...first, text: "换到别的电脑" }, 409)
  await request({ ...first, requestId: randomUUID() }, 409)
  view = await request(first)
  expect(last().computerJobs).toHaveLength(2)
  expect((await control({ op: "cards", ids: last().computerJobs }))[1].action.command).toContain("FLOW_B")
  expect(computer).toHaveBeenCalledTimes(2)
  const calls = model.mock.calls.length
  await request(first)
  expect(model).toHaveBeenCalledTimes(calls)
  view = await request({ action: "open" })
  await confirm(last().computerJobs[1])
  view = await request(next())
  expect(view.rooms[0].messages).toHaveLength(2)
  expect(last().computerNext).toBeUndefined()
  expect((await control({ op: "cards", ids: last().computerJobs }))[2].action).toMatchObject({ op: "download", path: "~/flow.txt" })
  expect(computer).toHaveBeenCalledTimes(3)
}, 20000)

it("delivers only selected pixels through Pi and never replays them in ordinary conversation", async () => {
  const sharp = (await import("sharp")).default
  const { PDFDocument } = await import("pdf-lib")
  const png = (color: string) => sharp({ create: { width: 72, height: 40, channels: 3, background: color } }).png().toBuffer()
  const blue = await png("blue")
  const pdf = await PDFDocument.create()
  for (const color of ["red", "green"]) {
    const page = pdf.addPage([72, 40])
    page.drawImage(await pdf.embedPng(await png(color)), { width: 72, height: 40 })
  }
  const pilot = Fastify()
  onTestFinished(() => pilot.close())
  pilot.addHook("onRequest", async req => {
    req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
    req.authUser = auth.userBySession(req.sessionToken)
  })
  const dir = path.join(baseDir, "visual-chat")
  seedAssistantModel(dir, ownerId)
  const transport = vi.fn(assistantPreviewFetch)
  registerAssistant(pilot, dir, auth, transport)
  const post = (payload: object) => pilot.inject({
    url, method: "POST", headers: { cookie: owner }, payload: { username: "t00900011", ...payload },
  })
  const openSpace = () => post({ action: "open" })
  const initial = (await openSpace()).json()
  const space = (await post({ action: "choose", revision: initial.revision, model: initial.models[0].id,
    modelRevision: initial.modelRevision, fallback: initial.models[1].id })).json()
  const upload = await pilot.inject({ url: url + "/attachments", method: "POST", headers: { cookie: owner },
    payload: { action: "attach", revision: space.revision, username: "t00900011", name: "scan.pdf",
      data: Buffer.from(await pdf.save()).toString("base64"), others: [{ name: "image.png", data: blue.toString("base64") }] } })
  expect(upload.statusCode).toBe(200)
  const view = upload.json()
  const [scan, photo] = view.media.slice(-2)
  const documents = [{ id: scan.id, pages: [{ page: 2, text: "", visual: true }] }, { id: photo.id, visual: true }]
  const request = { ...send(view), requestId: randomUUID(), text: "核对颜色", documents }
  const count = transport.mock.calls.length
  for (const invalid of [
    [{ id: scan.id, visual: true }], [{ id: photo.id, pages: documents[0]!.pages }],
    [{ id: scan.id, pages: Array.from({ length: 9 }, (_, i) => ({ page: i+1, text: "", visual: true })) }],
  ]) expect((await post({ ...request, documents: invalid })).statusCode).toBe(422)
  expect(transport.mock.calls).toHaveLength(count)
  const answer = await post(request)
  expect(answer.statusCode, answer.json().error).toBe(200)
  const room = answer.json().rooms[0]
  expect(room.messages.at(-1).text).toContain("2 张")
  expect(room.messages.at(-1).vision.sources).toEqual([{ id: scan.id, page: 2 }, { id: photo.id }])
  expect(answer.body).not.toContain("base64,")
  const body = JSON.parse(String(transport.mock.calls.at(-1)![1]?.body))
  const images = body.messages.at(-1).content.filter((p: { type: string }) => p.type === "image_url")
  expect(images).toHaveLength(2)
  for (const [i, block] of images.entries()) {
    const bytes = Buffer.from(block.image_url.url.split(",")[1], "base64")
    const [r,g,b] = (await sharp(bytes).stats()).channels.map(c => c.mean)
    expect(i ? b : g).toBeGreaterThan(100)
    expect(r).toBeLessThan(5)
  }
  expect((await post(request)).statusCode).toBe(200)
  expect(transport.mock.calls).toHaveLength(count + 1)
  expect((await post({ ...request, documents: [{ id: photo.id }] })).statusCode).toBe(409)
  const fresh = (await openSpace()).json()
  await post({ ...send(fresh), text: "你好", room: room.id, requestId: randomUUID() })
  expect(String(transport.mock.calls.at(-1)![1]?.body)).not.toContain("base64,")
}, 20000)
