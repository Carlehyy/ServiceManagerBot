import Fastify, { type FastifyInstance } from "fastify"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import type { ActionFrame } from "../src/gateway/protocol.js"
import { MessagePushService } from "../src/message-push/service.js"
import { W3_COOKIE_FILE, W3EmployeeDirectory } from "../src/message-push/w3-directory.js"
import { STUB_COOKIE, W3DirectoryStub } from "./w3-directory-stub.js"

const PATH = "/api/admin/message-push"
const PASSWORD = "isolated-push-test-password"
const MANAGEMENT_TOKEN = "isolated-management-bearer"
const FIRST = { name: "合成同名", employeeNo: "TEST-01", account: "x00999981", active: true }
const SECOND = { name: "合成同名", employeeNo: "TEST-02", account: "x00999982", active: true }
const INACTIVE = { name: "合成停用", employeeNo: "TEST-03", account: "x00999983", active: false }
const FIXTURE = [FIRST, SECOND, INACTIVE]

function paragraph(text: string) {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }
}

class TestOutbox extends OutboxTransport {
  beforeFrame?: () => void
  afterFrame?: () => void

  override async send(frame: ActionFrame): Promise<boolean> {
    this.beforeFrame?.()
    const sent = await super.send(frame)
    this.afterFrame?.()
    return sent
  }
}

const fixtures: Array<{ baseDir: string; app: FastifyInstance; stub: W3DirectoryStub }> = []
afterEach(async () => {
  for (const { baseDir, app, stub } of fixtures.splice(0)) {
    await app.close()
    await stub.stop()
    rmSync(baseDir, { recursive: true, force: true })
  }
})

async function setup() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-push-web-"))
  const app = Fastify()
  const stub = new W3DirectoryStub(FIXTURE)
  await stub.start()
  fixtures.push({ app, baseDir, stub })
  const loader = new ConfigLoader(baseDir)
  atomicWriteJson(loader.configPath(), { access_policy: emptyAccessPolicy() })
  loader.load()
  // 在线目录：本地桩服务 + 运行态 Cookie 文件（合成 Cookie，绝不触网）。
  const cookieFile = path.join(loader.configDir(), W3_COOKIE_FILE)
  writeFileSync(cookieFile, STUB_COOKIE)
  const setDirectory = (employees = FIXTURE) => { stub.employees = employees }
  const env = { SMBOT_ADMIN_PASSWORD: PASSWORD, SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: loader.configDir(), env })
  const outbox = new TestOutbox()
  const onSent = vi.fn()
  const accessPolicy = () => loader.accessPolicy()
  const messenger = new Messenger(outbox, { accessPolicy, onSent, chunkGapMs: 0, chunkChars: 32 })
  let now = Date.UTC(2026, 0, 1)
  const directory = new W3EmployeeDirectory({ baseDir, url: stub.url, cacheTtlMs: 0, maxConcurrent: 8 })
  const push = new MessagePushService({ baseDir, mode: "outbox", messenger, directory, now: () => now })
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: MANAGEMENT_TOKEN, ports: resolvePorts(env), accessPolicy,
    hostDiagnostics: false, messagePush: push,
    pushDispatch: (text, recipient, actor, recheck) => messenger.push(text, recipient, actor, "immediate", recheck),
  })
  const login = async () => {
    const result = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: PASSWORD } })
    expect(result.statusCode).toBe(200)
    const cookie = result.cookies.find(({ name }) => name === SESSION_COOKIE)
    expect(cookie).toBeDefined()
    return { cookie: `${SESSION_COOKIE}=${cookie?.value}` }
  }
  const headers = await login()
  const get = (query: string, requestHeaders = headers) => app.inject({
    method: "GET", url: `${PATH}/recipients?query=${encodeURIComponent(query)}`, headers: requestHeaders,
  })
  const post = (route: string, payload: object, requestHeaders: Record<string, string> = headers) => app.inject({
    method: "POST", url: `${PATH}/${route}`, payload, headers: requestHeaders,
  })
  const preview = async (text = "合成消息正文", account = SECOND.account) => {
    const result = await post("preview", { recipient: account, document: paragraph(text) })
    expect(result.statusCode).toBe(200)
    return result.json<{ confirmation: string; parts: string[] }>()
  }
  return { app, auth, baseDir, cookieFile, get, headers, login, onSent, outbox, post, preview, setDirectory, stub,
    advance: (ms: number) => { now += ms } }
}

describe("Web 单人消息推送", () => {
  it("登录账号无需绑定且目标无需入站授权；同名由操作者选择，发送与服务端预览逐片一致", async () => {
    const f = await setup()
    const found = await f.get(FIRST.name)
    expect(found.statusCode).toBe(200)
    expect(found.headers["cache-control"]).toBe("no-store")
    expect(found.json()).toEqual({ employees: [FIRST, SECOND].map(({ name, employeeNo, account }) => ({ name, employeeNo, account, department: "合成部门" })), truncated: false })
    expect((await f.get(SECOND.employeeNo)).json().employees.map((item: { account: string }) => item.account)).toEqual([SECOND.account])
    expect((await f.get(INACTIVE.account)).json().employees).toEqual([])

    const marker = "合成专用正文"
    const document = { type: "doc", content: [
      { type: "paragraph", content: [{ type: "text", text: marker, marks: [{ type: "bold" }] }] },
      { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [
        { type: "paragraph", content: [{ type: "text", text: "🙂".repeat(33), marks: [{ type: "italic" }] }] },
      ] }] },
    ] }
    const response = await f.post("preview", { recipient: SECOND.account, document })
    expect(response.statusCode).toBe(200)
    const preview = response.json()
    expect(preview).toMatchObject({ recipient: { name: SECOND.name, employeeNo: SECOND.employeeNo, account: SECOND.account },
      mode: "outbox", text: `${marker}\n3. ${"🙂".repeat(33)}` })
    expect(preview.parts).toHaveLength(preview.totalChunks)
    expect(preview.totalChunks).toBeGreaterThan(1)
    expect((preview.parts as string[]).every((part) => !/[\uD800-\uDFFF]/u.test(part))).toBe(true)
    expect(f.outbox.frames).toEqual([])
    expect(readAdminAudit(f.baseDir).filter((entry) => entry.action === "message_push")).toEqual([])

    const sent = await f.post("send", { confirmation: preview.confirmation })
    expect(sent.json()).toEqual({ mode: "outbox", status: "submitted", sentChunks: preview.totalChunks, totalChunks: preview.totalChunks })
    expect(f.outbox.frames).toEqual((preview.parts as string[]).map((text) => expect.objectContaining({
      action: "im_send_text_message_to_single", params: { account: SECOND.account, text },
    })))
    expect(f.onSent).not.toHaveBeenCalled()
    const audit = readAdminAudit(f.baseDir).find((entry) => entry.action === "message_push")
    expect(audit).toMatchObject({ operator: "web:1", target: `***${SECOND.account.slice(-4)}`, allowed: true })
    const auditJson = JSON.stringify(audit)
    for (const privateValue of [marker, SECOND.name, SECOND.account, SECOND.employeeNo, f.headers.cookie, preview.confirmation]) {
      expect(auditJson).not.toContain(privateValue)
    }
    const legacy = await f.app.inject({ method: "POST", url: "/api/admin/dispatch", headers: f.headers,
      payload: { recipient: SECOND.account, text: marker, confirm: true } })
    expect(legacy.statusCode).toBe(403)
    expect(f.outbox.frames).toHaveLength(preview.totalChunks)
  })

  it("拒绝无登录、管理 Bearer、跨源、多收件人、停用或未核验账号以及不受支持的富文本", async () => {
    const f = await setup()
    const data = { recipient: FIRST.account, document: paragraph("合成正文") }
    expect((await f.post("preview", data, {})).statusCode).toBe(401)
    expect((await f.post("preview", data, { authorization: `Bearer ${MANAGEMENT_TOKEN}` })).statusCode).toBe(401)
    expect((await f.post("preview", data, { ...f.headers, origin: "https://different.invalid", host: "localhost" })).statusCode).toBe(403)
    const invalid = [
      { data: { ...data, recipient: [FIRST.account, SECOND.account] }, code: "invalid_recipient" },
      { data: { ...data, recipient: "900099999" }, code: "invalid_recipient" },
      { data: { ...data, recipient: INACTIVE.account }, code: "recipient_unavailable" },
      { data: { ...data, recipient: "x00999989" }, code: "recipient_unavailable" },
      { data: { ...data, document: "<script>invalid</script>" }, code: "invalid_document" },
      { data: { ...data, document: { type: "doc", content: [{ type: "image", attrs: { src: "https://example.invalid" } }] } }, code: "invalid_document" },
      { data: { ...data, document: paragraph(" ") }, code: "empty_text" },
      { data: { ...data, document: paragraph("测".repeat(6001)) }, code: "text_too_long" },
    ]
    for (const { data: payload, code } of invalid) {
      expect((await f.post("preview", payload)).json()).toMatchObject({ code })
    }
    expect(f.outbox.frames).toEqual([])
  })

  it("凭据短时有效、绑定当前会话、只能消费一次，不能替换已经预览的收件人或正文", async () => {
    const f = await setup()
    expect((await f.post("send", {})).json()).toMatchObject({ code: "confirmation_required" })
    const replaced = await f.preview("被覆盖的预览")
    const { confirmation } = await f.preview("合成正文")
    expect((await f.post("send", { confirmation: replaced.confirmation })).statusCode).toBe(409)
    expect((await f.post("send", { confirmation }, await f.login())).statusCode).toBe(409)
    expect((await f.post("send", { confirmation, text: "不同正文", recipient: FIRST.account })).statusCode).toBe(400)
    expect(f.outbox.frames).toEqual([])

    const statuses = await Promise.all([f.post("send", { confirmation }), f.post("send", { confirmation })])
    expect(statuses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409])
    expect(f.outbox.texts()).toEqual(["合成正文"])

    const next = await f.preview()
    f.advance(3 * 60_000)
    expect((await f.post("send", { confirmation: next.confirmation })).statusCode).toBe(409)
    expect(f.outbox.frames).toHaveLength(1)
  })

  it("目录登录失效、Cookie 缺失或目标身份变化时不沿用旧记录；恢复后可重新检索", async () => {
    const f = await setup()
    const { confirmation } = await f.preview()
    f.setDirectory([FIRST, { ...SECOND, employeeNo: "TEST-NEW" }, INACTIVE])
    expect((await f.post("send", { confirmation })).json()).toMatchObject({ status: "not_submitted", sentChunks: 0, code: "recipient_changed" })
    const next = await f.preview()
    f.stub.mode = "broken"
    expect((await f.get(SECOND.account)).statusCode).toBe(503)
    expect((await f.post("send", { confirmation: next.confirmation })).json()).toMatchObject({ status: "not_submitted", sentChunks: 0, code: "directory_unavailable" })
    f.stub.mode = "ok"
    rmSync(f.cookieFile)
    expect((await f.get(SECOND.account)).json()).toMatchObject({ code: "directory_unavailable" })
    writeFileSync(f.cookieFile, "stub_session=expired")
    expect((await f.get(SECOND.account)).statusCode).toBe(503)
    writeFileSync(f.cookieFile, STUB_COOKIE)
    expect((await f.get(SECOND.account)).statusCode).toBe(200)
    expect(f.outbox.frames).toEqual([])
  })

  it.each(["session", "directory", "transport"] as const)("分片间 %s 失效时停发，只记录已提交分片数", async (reason) => {
    const f = await setup()
    const { confirmation, parts } = await f.preview("长消息".repeat(40))
    f.outbox.afterFrame = () => {
      if (reason === "session") f.auth.expireAllSessions()
      else if (reason === "directory") f.setDirectory([FIRST, { ...SECOND, active: false }, INACTIVE])
      else f.outbox.beforeFrame = () => { throw new Error("private transport detail") }
    }
    const result = await f.post("send", { confirmation })
    const code = { session: "source_revoked", directory: "recipient_unavailable", transport: "send_failed" }[reason]
    expect(result.json()).toEqual({ mode: "outbox", status: "partial", sentChunks: 1, totalChunks: parts.length, code })
    expect(f.outbox.texts()).toEqual([parts[0]])
    const audit = readAdminAudit(f.baseDir).at(-1)
    expect(audit).toMatchObject({ action: "message_push", allowed: false, scope: expect.stringContaining(`分片=1/${parts.length}；原因=${code}`) })
    expect(JSON.stringify(audit)).not.toContain("private transport detail")
  })
})

describe("目录批量解析（消息路由页展示姓名/部门）", () => {
  const shape = ({ name, employeeNo, account }: typeof FIRST) => ({ name, employeeNo, account, department: "合成部门" })

  it("登录后按账号批量解析：查到的给姓名部门，其余原样返回未解析；no-store、不发消息、不写审计", async () => {
    const f = await setup()
    const response = await f.post("directory/lookup", {
      accounts: [FIRST.account, SECOND.account, INACTIVE.account, "x00999989", "X00999981", "not-an-account"],
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.json()).toEqual({ employees: [shape(FIRST), shape(SECOND)], unresolved: [INACTIVE.account, "x00999989", "not-an-account"] })
    expect(f.stub.requests).toHaveLength(4)
    // 5 分钟内再查走缓存，不重复打目录
    expect((await f.post("directory/lookup", { accounts: [FIRST.account] })).json()).toEqual({ employees: [shape(FIRST)], unresolved: [] })
    expect(f.stub.requests).toHaveLength(4)
    expect(f.outbox.frames).toEqual([])
    expect(JSON.stringify(readAdminAudit(f.baseDir))).not.toContain(FIRST.name)
  })

  it("拒绝无登录、管理 Bearer、跨源与会话失效；请求形状不合法 400 且不打目录", async () => {
    const f = await setup()
    const accounts = [FIRST.account]
    expect((await f.post("directory/lookup", { accounts }, {})).statusCode).toBe(401)
    expect((await f.post("directory/lookup", { accounts }, { authorization: `Bearer ${MANAGEMENT_TOKEN}` })).statusCode).toBe(401)
    expect((await f.post("directory/lookup", { accounts }, { ...f.headers, origin: "https://different.invalid", host: "localhost" })).statusCode).toBe(403)
    const malformed = [{}, { accounts: [] }, { accounts: "x00999981" }, { accounts: [1] }, { accounts: Array.from({ length: 501 }, () => FIRST.account) }]
    for (const payload of malformed) {
      expect((await f.post("directory/lookup", payload)).json()).toMatchObject({ code: "invalid_accounts" })
    }
    expect(f.stub.requests).toHaveLength(0)
    f.auth.expireAllSessions()
    // 会话过期后请求到不了路由：由后台登录校验统一拦成 401
    const expired = await f.post("directory/lookup", { accounts })
    expect(expired.statusCode).toBe(401)
    expect(expired.json()).toMatchObject({ ok: false, error: "请先登录" })
    expect(f.stub.requests).toHaveLength(0)
  })

  it("目录不可用时 503（界面回落为只显示工号），恢复后可解析；失败的结果不缓存", async () => {
    const f = await setup()
    f.stub.mode = "broken"
    expect((await f.post("directory/lookup", { accounts: [FIRST.account, SECOND.account] })).json()).toMatchObject({ code: "directory_unavailable" })
    f.stub.mode = "ok"
    expect((await f.post("directory/lookup", { accounts: [FIRST.account, SECOND.account] })).json()).toEqual({
      employees: [shape(FIRST), shape(SECOND)], unresolved: [],
    })
  })
})
