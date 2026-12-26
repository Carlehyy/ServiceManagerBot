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
  expect((await post({ ...payload, revision: 1 })).statusCode).toBe(422)
  const b = await post({ ...payload, username: "t00900012", file: { ...payload.file, text: "8" } }, other)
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
  const running = post(send(a)).then((result) => result.statusCode)
  await vi.waitFor(() => expect(transport).toHaveBeenCalled())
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
    )
    expect((await get(other)).executor).toBeUndefined()
    expect((await activityOf(owner)).counts.at(-1)).toBe(start)
    expect((await post(request)).statusCode).toBe(200)
    expect((await post({ ...request, requestId: randomUUID() })).statusCode).toBe(429)
  } finally {
    resume("完成")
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
  await run("把「整理纪要」进度更新为100%")
  expect((await list())[0].tasks[0].progress).toBe(100)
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

it("does not grant writes when the model attempts one in read-only mode", async () => {
  const s = (await openSpace()).json()
  transport.mockClear()
  const response = await post({ ...send(s), room: s.main, readOnly: true, text: "创建项目：只读测试" })
  expect(transport.mock.calls[0]![1]!.body).not.toContain('"name":"create_project"')
  expect(response.json().rooms?.[0]?.pending).toBeFalsy()
  const list = await app.inject({ url: "/api/admin/projects", headers: { cookie: owner } })
  expect(list.body).not.toContain("只读测试")
})

it("resumes a rate-limited tool loop without rerunning the tool, changing the primary or double counting", async () => {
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
  transport.mockImplementationOnce(assistantPreviewFetch).mockResolvedValueOnce(new Response(phrase, { status: 429 }))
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

it("keeps the workspace usable if the optional counter is damaged", async () => {
  const dir = runtimeDataPath(baseDir, "personalAssistant", "isolated")
  writeFileSync(path.join(dir, "activity", ownerId + ".enc"), "bad")
  expect(await activityOf(owner)).toBeNull()
  expect((await post(send((await openSpace()).json()))).statusCode).toBe(200)
  expect(await activityOf(owner)).toBeNull()
  expect((await activityOf(other)).counts).toHaveLength(28)
})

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
