import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import Fastify from "fastify"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { registerAssistant } from "../src/personal-assistant/routes.js"
import { seedAssistantModel, assistantPreviewFetch } from "./fixtures/assistant-model.js"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { runtimeDataPath } from "../src/paths.js"
import { assistantAccess } from "../src/personal-assistant/routing.js"
import { space } from "../src/personal-assistant/workspace.js"

const baseDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "assistant-test-")))
const app = Fastify()
const url = "/api/personal-assistant"
const token = randomUUID()

const root = path.join(baseDir, "folders")
const transport = vi.fn(assistantPreviewFetch)
let auth: AuthService
type Member = { cookie: string; username: string; id: number }
let a: Member, b: Member, disabled: Member, admin: Member
const folders = url + "/folders"
const post = ({ cookie, username }: Member, payload: object, endpoint = url) => app.inject({
  method: "POST", url: endpoint, headers: { cookie }, payload: { username, ...payload },
})
const open = async (user: Member) => (await post(user, { action: "open" })).json()
const call = (user: Member, change: object) => post(user, { readOnly: false, ...change }, folders)
const ok = async (user: Member, change: object) => {
  const response = await call(user, change)
  expect(response.statusCode, response.body).toBe(200)
  return response.json()
}
const download = (user: Member, file: { path: string; version: string }, preview = false) =>
  app.inject({ url: folders + "?" + new URLSearchParams({ path: file.path, version: file.version, [preview ? "preview" : "download"]: "1" }),
    headers: { cookie: user.cookie } })
const send = async (user: Member, text: string, extra: object = {}) => {
  const view = await open(user)
  return post(user, { action: "send", revision: view.revision, modelRevision: view.modelRevision, model: view.model,
    requestId: randomUUID(), text, ...extra })
}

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
    registerAssistant(child, baseDir, auth, transport, undefined, {}, undefined, undefined, undefined, undefined, undefined, root)
  })
  async function login(username: string) {
    let id = 0
    if (username !== "admin") {
      const c = auth.createPlatformUser({ username, name: "合成账号", email: username + "@example.com" })
      if (!c.ok) throw Error(c.code)
      id = c.user.id
      seedAssistantModel(baseDir, id)
      expect(auth.changePassword(id, c.initialPassword, pass)).toBe("ok")
    }
    const result = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: pass } })
    expect(result.statusCode).toBe(200)
    const member = { cookie: SESSION_COOKIE + "=" + result.cookies.find(c => c.name === SESSION_COOKIE)!.value, username, id }
    if (id) {
      const view = await open(member)
      expect(view.folders).toBe(true)
      const chosen = await post(member, { action: "choose", revision: view.revision, modelRevision: view.modelRevision, model: view.models[0].id })
      expect(chosen.statusCode).toBe(200)
    }
    return member
  }
  a = await login("t00900011")
  b = await login("t00900012")
  disabled = await login("t00900013")
  admin = await login("admin")
})
afterAll(async () => {
  await app.close()
  rmSync(baseDir, { recursive: true, force: true })
})

it("separates simultaneous same-name work, even with identical request IDs, and never routes to ambient tools", async () => {
  const mkdir = randomUUID(), upload = randomUUID(), requestId = randomUUID()
  transport.mockClear()
  async function run(user: Member, first: number) {
    await ok(user, { requestId: mkdir, op: "mkdir", path: "工单" })
    const csv = "部门,金额\n甲部," + first + "\n甲部," + (first + 1) + "\n"
    await ok(user, { requestId: upload, op: "upload", path: "工单/本月.csv", data: Buffer.from(csv).toString("base64") })
    const text = "把工单目录里本月的 CSV 按部门汇总金额，生成月报.csv"
    const result = await send(user, text, { requestId })
    expect(result.statusCode, result.body).toBe(200)
    const answer = result.json().rooms[0].messages.at(-1)
    expect(answer.folderFiles, JSON.stringify(answer)).toHaveLength(1)
    const file = answer.folderFiles[0]
    expect(file.path).toBe("工单/月报.csv")
    const actual = await download(user, file)
    expect(actual.statusCode).toBe(200)
    expect(actual.body).toContain("甲部,2," + (first * 2 + 1))
    expect((await send(user, text, { requestId })).json().rooms[0].messages).toHaveLength(2)
    expect((await send(user, text + "再来一次", { requestId })).statusCode).toBe(409)
    expect((await open(user)).rooms[0].messages.at(-1).folderFiles[0]).toEqual(file)
    return file
  }
  const [left, right] = await Promise.all([run(a, 1), run(b, 8)])
  expect(left.version).not.toBe(right.version)
  for (const [, init] of transport.mock.calls) {
    const names = JSON.parse(String(init?.body)).tools.map((t: {function:{name:string}}) => t.function.name)
    expect(names).toContain("summarize_table")
    expect(names.every((n: string) => /^(?:list_directory|search_files|file_info|read_file|search_content|summarize_table|create_file)$/.test(n))).toBe(true)
  }
  for (const [user, foreign] of [[a, right], [b, left]] as const) {
    const { path, version } = foreign
    for (const preview of [false, true]) expect((await download(user, foreign, preview)).statusCode).toBe(409)
    for (const op of ["trash", "restore", "read", "edit", "copy", "move"]) {
      const extra = op === "read" ? {} : { requestId: randomUUID() }
      const data = op === "edit" ? { text: "错误" } : op === "move" || op === "copy" ? { destination: "错.csv" } : {}
      expect((await call(user, { op, path, version, ...extra, ...data })).statusCode).toBe(409)
    }
    expect((await send(user, "读取文件", { folder: { path, version } })).statusCode).toBe(422)
    expect((await ok(user, { op: "list", path: "工单" })).entries).toHaveLength(2)
    expect((await ok(user, { op: "bin" })).entries).toEqual([])
  }
})

it("requires a valid member session, matching username, explicit mutable mode and bound ID", async () => {
  const list = { op: "list", path: "" }
  expect((await call(admin, list)).statusCode).toBe(403)
  expect((await call(a, { ...list, username: b.username })).statusCode).toBe(403)
  expect((await call(a, { ...list, owner: b.id })).statusCode).toBe(400)
  expect((await app.inject({ url: folders, headers: { authorization: "Bearer " + token } })).statusCode).toBe(403)
  const create = { op: "create", path: "日志.txt", text: "版本一" }
  expect((await call(a, create)).statusCode).toBe(400)
  const change = { ...create, requestId: randomUUID() }
  expect((await call(a, { ...change, readOnly: true })).statusCode).toBe(403)
  const { entry } = await ok(a, change)
  expect((await ok(a, change)).entry).toEqual(entry)
  expect((await call(a, { op: "upload", path: create.path, requestId: change.requestId,
    data: Buffer.from(create.text).toString("base64") })).statusCode).toBe(409)
  expect((await call(a, { ...change, path: "别的.txt" })).statusCode).toBe(409)
  const edit = await ok(a, { op: "edit", path: create.path, version: entry.version, requestId: randomUUID(), text: "版本二" })
  expect((await ok(a, { op: "versions", path: create.path })).entries[0].version).toBe(entry.version)
  expect((await download(a, entry)).body).toBe(create.text)
  expect((await download(b, entry)).statusCode).toBe(409)
  const saved = await ok(a, { op: "revert", path: create.path, version: edit.entry.version, previous: entry.version, requestId: randomUUID() })
  expect((await download(a, saved.entry)).body).toBe(create.text)
  expect((await ok(b, { ...list, search: "日志" })).entries).toEqual([])
  expect((await send(a, "查看个人目录", { requestId: undefined })).statusCode).toBe(400)
  expect((await send(a, "将个人目录交给电脑执行命令")).statusCode).toBe(409)
})

it("binds delete previews to a member, revision and file version, cancels on read-only and isolates the bin", async () => {
  const path = "清单.csv"
  const { entry } = await ok(a, { op: "create", path, text: "甲", requestId: randomUUID() })
  await ok(b, { op: "create", path, text: "乙", requestId: randomUUID() })
  async function preview() {
    const sent = await send(a, "删除个人目录的清单.csv")
    expect(sent.statusCode, sent.body).toBe(200)
    const view = sent.json()
    expect(view.rooms[0].folderPreview, JSON.stringify(view.rooms[0])).toBe(true)
    return { action: "decision", readOnly: false, accept: true, revision: view.revision, room: view.rooms[0].id }
  }
  const first = await preview()
  expect((await post(b, { ...first, revision: (await open(b)).revision })).statusCode).toBe(409)
  expect((await post(a, { ...first, action: "assignment", readOnly: undefined })).statusCode).toBe(409)
  expect((await post(a, { ...first, readOnly: true })).statusCode).toBe(409)
  expect((await post(a, { ...first, readOnly: undefined })).statusCode).toBe(409)
  const cancel = await post(a, { action: "cancelFolderPlans", revision: first.revision })
  expect(cancel.statusCode).toBe(200)
  expect((await post(a, { ...first, revision: cancel.json().revision })).statusCode).toBe(409)
  const second = await preview()
  await ok(a, { op: "edit", path, text: "改", version: entry.version, requestId: randomUUID() })
  expect((await post(a, second)).json().rooms[0].messages.at(-1).text).toContain("变化")
  expect((await ok(a, { op: "bin" })).entries).toHaveLength(0)
  const third = await preview()
  const decision = await post(a, third)
  expect(decision.statusCode, decision.body).toBe(200)
  const answer = decision.json().rooms[0].messages.at(-1)
  expect(answer.outcome.effect, JSON.stringify(answer)).toBe("applied")
  expect((await post(a, third)).statusCode).toBe(409)
  const bin = (await ok(a, { op: "bin" })).entries
  expect(bin).toHaveLength(1)
  expect((await ok(b, { op: "bin" })).entries).toEqual([])
  const restore = { op: "restore", path, version: bin[0].version, requestId: randomUUID() }
  expect((await call(b, restore)).statusCode).toBe(409)
  await ok(a, { op: "create", path, text: "新", requestId: randomUUID() })
  const restored = (await ok(a, restore)).entry
  expect(restored.path).not.toBe(path)
  expect((await download(a, restored)).body).toBe("改")
})

it("sends only selected PDF excerpts and invalidates a changed original before inference", async () => {
  const path = "资料.pdf", text = "查看资料.pdf"
  const { entry } = await ok(a, { op: "upload", path, requestId: randomUUID(),
    data: Buffer.from("%PDF-1.5\npage-one-private\npage-two-selected\n%%EOF").toString("base64") })
  const folder = { path, version: entry.version }
  const folderPages = [{ page: 2, text: "page-two-selected" }]
  const prompts = () => JSON.stringify(transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages))
  transport.mockClear()
  // Naming a unique existing file is enough to route to the folder, but not to disclose its contents.
  const named = await send(a, text)
  expect(named.statusCode).toBe(200)
  expect(named.json().rooms[0].messages.at(-1).calls).toContain("read_file")
  expect((await send(a, text, { folder })).statusCode).toBe(200)
  expect(prompts()).not.toContain("page-one-private")
  expect(prompts()).not.toContain("page-two-selected")
  transport.mockClear()
  expect((await send(a, text, { folder, folderPages })).statusCode).toBe(200)
  expect(prompts()).toContain("page-two-selected")
  expect(prompts()).not.toContain("page-one-private")
  await ok(a, { op: "trash", ...folder, requestId: randomUUID() })
  await ok(a, { op: "upload", path, requestId: randomUUID(), data: Buffer.from("%PDF-1.5\nnew\n%%EOF").toString("base64") })
  transport.mockClear()
  expect((await send(a, text, { folder, folderPages })).statusCode).toBe(422)
  expect(transport).not.toHaveBeenCalled()
})

it("keeps the encrypted originals independent and denies another member's save-as", async () => {
  const file = { name: "原件.md", text: "旧附件" }
  const result = await post(a, { action: "upload", file, revision: (await open(a)).revision })
  expect(result.statusCode).toBe(200)
  const copy = { op: "saveAs", path: "副本.md", source: "file", id: file.name, requestId: randomUUID() }
  expect((await call(b, copy)).statusCode).toBe(409)
  const { entry } = await ok(a, copy)
  await ok(a, { op: "edit", path: copy.path, version: entry.version, text: "修改副本", requestId: randomUUID() })
  expect((await open(a)).files).toContainEqual(file)
})

it("recovers a stored file after a process interruption, without repeating writes", async () => {
  const spaces = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  const doc = space.parse(spaces.read(b.id))
  const id = randomUUID(), room = randomUUID()
  doc.run = { id, room, text: "新建个人目录的恢复.md", folder: true }
  spaces.write(b.id, doc)
  const store = new FolderStore(path.join(root, "isolated"), b.id, doc.owner!)
  try {
    const { entry } = store.apply({ op: "create", path: "恢复.md", data: Buffer.from("真实落盘") }, id + ":0")
    for (let index = 0; index < 2; index++) {
      const answer = (await open(b)).rooms.find((r: {id:string}) => r.id === room).messages.at(-1)
      expect(answer.folderFiles).toEqual([entry])
      expect(answer.outcome.goal).toBe("interrupted")
    }
    expect(store.versions(entry.path)).toHaveLength(0)
  } finally { store.close() }
})

it("does not publish a staged result after revocation during inference", async () => {
  const member = disabled
  await ok(member, { op: "mkdir", path: "工单", requestId: randomUUID() })
  await ok(member, { op: "create", path: "工单/本月.csv", text: "部门,金额\n甲部,3", requestId: randomUUID() })
  const store = new FolderStore(path.join(root, "isolated"), member.id, auth.pluginIdentity(member.id)!.owner)
  transport.mockImplementation(async (url, init) => {
    const last = JSON.parse(String(init?.body)).messages.at(-1)
    if (last.role === "tool" && last.content.includes("staged"))
      expect(auth.setPlatformUserEnabled(member.id, false, admin.id).ok).toBe(true)
    return assistantPreviewFetch(url, init)
  })
  try {
    const result = await send(member, "把工单目录里本月的 CSV 按部门汇总金额，生成月报.csv")
    expect(result.statusCode, result.body).toBe(403)
    expect(store.list("工单").map(f => f.path)).toEqual(["工单/本月.csv"])
    expect((await call(member, { op: "list", path: "" })).statusCode).toBeGreaterThanOrEqual(401)
  } finally {
    transport.mockImplementation(assistantPreviewFetch)
    store.close()
  }
})

it("keeps shared and isolated folders separate, gives each member an independent directory and closes all paths on storage failure", async () => {
  const original = { op: "create", path: "模式.md", requestId: randomUUID(), text: "隔离" }
  const { entry } = await ok(a, original)
  for (const enabled of [true, false]) {
    const pilot = Fastify()
    try {
      pilot.addHook("onRequest", async req => {
        req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
        req.authUser = auth.userBySession(req.sessionToken)
      })
      registerAssistant(pilot, baseDir, auth, transport, undefined, {}, undefined, undefined,
        assistantAccess("shared"), undefined, undefined, enabled ? root : undefined)
      const request = (member: Member, payload: object, endpoint = folders) =>
        pilot.inject({ url: endpoint, method: "POST", headers: { cookie: member.cookie }, payload: { username: member.username, ...payload } })
      const view = (await request(a, { action: "open" }, url)).json()
      expect(view.folders).toBe(enabled)
      const list = { op: "list", path: "", readOnly: false }
      expect((await request(b, { action: "open" }, url)).json().folders).toBe(enabled)
      expect((await request(b, list)).statusCode).toBe(enabled ? 200 : 403)
      const query = new URLSearchParams({ path: entry.path, version: entry.version, download: "1" })
      expect((await pilot.inject({ url: folders + "?" + query, headers: { cookie: a.cookie } })).statusCode).toBe(enabled ? 409 : 403)
      if (enabled) {
        expect((await request(a, list)).json().entries).toEqual([])
        expect((await request(a, { ...original, readOnly: false, text: "共享" })).statusCode).toBe(200)
        expect((await request(b, list)).json().entries).toEqual([])
      } else {
        expect((await request(a, list)).statusCode).toBe(403)
        expect((await request(a, { action: "send", text: "查看个人目录", model: "", modelRevision: 0,
          requestId: randomUUID(), revision: view.revision }, url)).statusCode).toBe(403)
      }
      expect((await download(a, entry)).body).toBe(original.text)
    } finally { await pilot.close() }
  }
})
