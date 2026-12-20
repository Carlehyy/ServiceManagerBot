/**
 * 管理员共享自己名下助手的合成验收（macOS 可跑）。
 *
 * 全部经真实管理路由和数字员工运行时完成：临时目录、合成账号、合成 v3 工作区和合成 ACP 连接；
 * 不监听端口、不连网关、不启动任何真实 Agent 进程。覆盖：
 * - 视图按账号给出 canShare：本人为 true，管理员看他人名下为 false，纯 Bearer 全为 false；
 * - 登录管理员可开关自己名下的助手（保留乐观 revision 与审计），不能开关成员或另一位管理员名下的助手；
 * - 纯 Bearer 不能开关；
 * - 共享后成员在 sharedProfiles 与数字员工名册里看到摘要，可对话且每轮写审计，取消共享后消失。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { createDigitalEmployeeRuntime, type DigitalEmployeeRuntime } from "../src/admin/digital-employee.js"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import type { AcpConnection } from "../src/agent/acp/stdio.js"
import { ACP_WORKSPACE_FILE, serializeWorkspace } from "../src/agent/acp/workspace.js"
import { ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { acpWorkspace } from "./fixtures/acp-workspace-fixtures.js"

const TOKEN = "synthetic-assistant-share-token"
const CHANGED = "助手或主机配置已更新，请核对最新配置后重试"
const NO_AGENT = "助手不存在或无权访问"
const ENV = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }

interface ProfileView {
  id: string
  ownerId: number
  shared?: boolean
  welinkConfigured: boolean | null
  canShare: boolean
}

interface SharedProfileView {
  id: string
  name: string
  preset: string
  hostName: string
  model?: string
  offline: boolean
}

interface WorkspaceView {
  ok: boolean
  revision: string
  profiles: ProfileView[]
  sharedProfiles: SharedProfileView[]
  sharingEnabled: boolean
}

/** 只实现数字员工运行所需方法的合成 ACP 连接；不依赖真实进程或目录。 */
class FakeConnection {
  closed = false
  elicitationEnabled = false
  readonly prompts: string[] = []
  get alive(): boolean { return !this.closed }
  enableFormElicitation(): void { this.elicitationEnabled = true }
  async initialize(): Promise<void> { /* 握手即时完成 */ }
  async newSession(): Promise<string> { return "synthetic-session" }
  async prompt(_sessionId: string, text: string) {
    this.prompts.push(text)
    return { text: "合成回复", stopReason: "end_turn" }
  }
  answerElicitation(): "ok" { return "ok" }
  close(): void { this.closed = true }
  onClose(): () => void { return () => {} }
}

interface Fixture {
  baseDir: string
  configDir: string
  workspaceFile: string
  app: FastifyInstance
  runtime: DigitalEmployeeRuntime
  store: DigitalEmployeeStore
  connection: FakeConnection
  adminCookie: string
  member: { id: number; username: string; cookie: string }
  otherAdmin: { id: number; username: string; cookie: string }
  request: (method: "GET" | "POST" | "PUT", url: string, headers: Record<string, string>, payload?: unknown) => Promise<{ statusCode: number; json: () => any }>
  getWorkspace: (headers: Record<string, string>) => Promise<{ statusCode: number; json: () => WorkspaceView }>
  putShare: (headers: Record<string, string>, id: string, payload: unknown) => Promise<{ statusCode: number; json: () => any }>
  close: () => Promise<void>
}

const fixtures: Fixture[] = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close()
})

function addUser(auth: AuthService, username: string, name: string, role: "user" | "admin" = "user") {
  const created = auth.createPlatformUser({ username, name, email: `${username}@example.com`, role })
  if (!created.ok) throw new Error(`无法创建测试账号 ${username}`)
  expect(auth.changePassword(created.user.id, created.initialPassword, "synthetic-member-pass")).toBe("ok")
  return { id: created.user.id, username, cookie: `${SESSION_COOKIE}=${auth.createSession(created.user.id).token}` }
}

async function setup(): Promise<Fixture> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-share-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const connection = new FakeConnection()
  const registry = new AcpRegistry(configDir, () => connection as unknown as AcpConnection)
  registry.isAdminOwner = ownerId => ownerId === 1
  const loader = new ConfigLoader(baseDir, undefined, registry)
  writeFileSync(loader.configPath(), JSON.stringify({ bot_display_name: "合成机器人" }), "utf8")
  writeFileSync(path.join(configDir, "config.schema.json"), JSON.stringify({ properties: {} }), "utf8")
  loader.load()
  const auth = new AuthService({ dir: configDir, env: ENV })
  const member = addUser(auth, "a00003001", "合成成员")
  const otherAdmin = addUser(auth, "a00003002", "另一位管理员", "admin")
  const adminCookie = `${SESSION_COOKIE}=${auth.createSession(1).token}`
  const workspaceFile = path.join(configDir, ACP_WORKSPACE_FILE)
  writeFileSync(workspaceFile, serializeWorkspace(acpWorkspace([
    { id: "admin-helper", ownerId: 1, name: "管理员助手", hostName: "管理员电脑", model: "demo/admin" },
    { id: "member-helper", ownerId: member.id, name: "成员助手", hostName: "成员电脑" },
    { id: "other-admin-helper", ownerId: otherAdmin.id, name: "其他管理员助手", hostName: "其他管理员电脑" },
  ])), "utf8")
  const store = new DigitalEmployeeStore(null)
  const runtime = createDigitalEmployeeRuntime(store)
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env: ENV, token: TOKEN, ports: resolvePorts(ENV),
    accessPolicy: () => loader.accessPolicy(), hostDiagnostics: false, digitalEmployee: runtime,
  })
  const request = async (method: "GET" | "POST" | "PUT", url: string, headers: Record<string, string>, payload?: unknown) => {
    const response = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) })
    return { statusCode: response.statusCode, json: () => response.json() }
  }
  const fixture: Fixture = {
    baseDir, configDir, workspaceFile, app, runtime, store, connection, adminCookie, member, otherAdmin, request,
    getWorkspace: headers => request("GET", "/api/admin/acp/workspace", headers),
    putShare: (headers, id, payload) => request("PUT", `/api/admin/acp/assistants/${id}/share`, headers, payload),
    close: async () => {
      await runtime.close()
      store.close()
      await app.close()
      rmSync(baseDir, { recursive: true, force: true })
    },
  }
  fixtures.push(fixture)
  return fixture
}

async function waitForRun(runtime: DigitalEmployeeRuntime, conversationId: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && runtime.runs.has(conversationId); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  expect(runtime.runs.has(conversationId)).toBe(false)
}

function diskProfiles(file: string): Array<Record<string, unknown>> {
  return (JSON.parse(readFileSync(file, "utf8")) as { profiles: Array<Record<string, unknown>> }).profiles
}

describe("管理员的助手共享开关", () => {
  it("登录管理员只能开关自己名下的助手；视图给出 canShare；纯 Bearer 与代管他人一律拒绝，保留 revision 与审计", async () => {
    const f = await setup()
    const admin = { cookie: f.adminCookie }
    const member = { cookie: f.member.cookie }
    const bearer = { authorization: `Bearer ${TOKEN}` }

    const adminView = (await f.getWorkspace(admin)).json()
    expect(adminView.ok).toBe(true)
    expect(adminView.sharingEnabled).toBe(false)
    expect(adminView.sharedProfiles).toEqual([])
    expect(adminView.profiles.map(profile => [profile.id, profile.canShare])).toEqual([
      ["admin-helper", true],
      ["member-helper", false],
      ["other-admin-helper", false],
    ])

    const memberView = (await f.getWorkspace(member)).json()
    expect(memberView.profiles.map(profile => [profile.id, profile.canShare])).toEqual([["member-helper", true]])
    expect(memberView.sharedProfiles).toEqual([])

    const bearerView = (await f.getWorkspace(bearer)).json()
    expect(bearerView.profiles.map(profile => profile.id)).toEqual(["admin-helper", "member-helper", "other-admin-helper"])
    expect(bearerView.profiles.every(profile => profile.canShare === false)).toBe(true)

    const opened = await f.putShare(admin, "admin-helper", { revision: adminView.revision, shared: true })
    expect([opened.statusCode, opened.json()]).toEqual([200, { ok: true, revision: expect.any(String) }])
    const openedRevision = opened.json().revision as string
    expect(openedRevision).not.toBe(adminView.revision)

    const consumer = (await f.getWorkspace(member)).json()
    expect(consumer.sharedProfiles).toEqual([{
      id: "admin-helper", name: "管理员助手", preset: "zcode", hostName: "管理员电脑", model: "demo/admin", offline: false,
    }])
    expect(consumer.sharedProfiles[0]).not.toHaveProperty("canShare")
    expect(consumer.sharedProfiles[0]).not.toHaveProperty("cwd")
    expect(consumer.sharedProfiles[0]).not.toHaveProperty("welinkConfigured")
    const storedOpen = diskProfiles(f.workspaceFile)
    expect(storedOpen.find(profile => profile.id === "admin-helper")).toMatchObject({ shared: true })
    expect(storedOpen.every(profile => !Object.hasOwn(profile, "canShare"))).toBe(true)

    const stale = await f.putShare(admin, "admin-helper", { revision: adminView.revision, shared: false })
    expect([stale.statusCode, stale.json()]).toEqual([409, { ok: false, error: CHANGED }])
    expect((await f.getWorkspace(member)).json().sharedProfiles).toHaveLength(1)

    const closed = await f.putShare(admin, "admin-helper", { revision: openedRevision, shared: false })
    expect(closed.statusCode).toBe(200)
    expect((await f.getWorkspace(member)).json().sharedProfiles).toEqual([])
    const storedClosed = diskProfiles(f.workspaceFile)
    expect(storedClosed.find(profile => profile.id === "admin-helper")).not.toHaveProperty("shared")

    const latest = (await f.getWorkspace(admin)).json()
    const beforeDenied = readFileSync(f.workspaceFile, "utf8")
    for (const [headers, id] of [
      [admin, "member-helper"],
      [admin, "other-admin-helper"],
      [member, "admin-helper"],
      [bearer, "admin-helper"],
    ] as const) {
      const denied = await f.putShare(headers, id, { revision: latest.revision, shared: true })
      expect([denied.statusCode, denied.json()], `${id} 不应被共享`).toEqual([404, { ok: false, error: NO_AGENT }])
    }
    expect(readFileSync(f.workspaceFile, "utf8")).toBe(beforeDenied)
    expect(diskProfiles(f.workspaceFile).every(profile => profile.shared !== true)).toBe(true)

    const audit = readAdminAudit(f.baseDir).filter(record => record.action === "acp-assistant-share")
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ operator: "admin", allowed: true, scope: "助手 admin-helper 开启共享" }),
      expect.objectContaining({ operator: "admin", allowed: true, scope: "助手 admin-helper 关闭共享" }),
      expect.objectContaining({ operator: "admin", allowed: false, scope: "共享状态更新失败 409" }),
      expect.objectContaining({ operator: "admin", allowed: false, scope: "共享状态更新失败 404" }),
      expect.objectContaining({ operator: "bearer-token", allowed: false, scope: "共享状态更新失败 404" }),
    ]))
    expect(audit).toHaveLength(7)
    expect(JSON.stringify(audit)).not.toContain(TOKEN)
  })

  it("管理员共享后成员在数字员工名册里可见并可与它对话，每轮写审计；关闭共享后消失且不能再新建", async () => {
    const f = await setup()
    const admin = { cookie: f.adminCookie }
    const member = { cookie: f.member.cookie }

    const adminView = (await f.getWorkspace(admin)).json()
    const opened = await f.putShare(admin, "admin-helper", { revision: adminView.revision, shared: true })
    expect(opened.statusCode).toBe(200)

    const rosterRes = await f.request("GET", "/api/admin/digital-employee/agents", member)
    expect(rosterRes.statusCode).toBe(200)
    const roster = rosterRes.json().agents as Array<{ id: string; name: string; description: string; shared: boolean; enabled: boolean; online: boolean }>
    expect(roster).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "admin-helper", name: "管理员助手", description: "zcode", shared: true, enabled: true, online: false }),
      expect.objectContaining({ id: "member-helper", shared: false }),
    ]))
    expect(roster.some(agent => agent.id === "other-admin-helper")).toBe(false)

    const created = await f.request("POST", "/api/admin/digital-employee/conversations", member, { agentId: "admin-helper", title: "与管理员的助手对话" })
    expect(created.statusCode).toBe(200)
    const conversationId = created.json().conversation.id as string
    const sent = await f.request("POST", `/api/admin/digital-employee/conversations/${conversationId}/messages`, member, {
      clientMessageId: "cmid-share-0001", text: "合成问题：请总结",
    })
    expect(sent.statusCode).toBe(200)
    await waitForRun(f.runtime, conversationId)
    expect(f.connection.prompts).toEqual(["合成问题：请总结"])
    expect(f.store.messages(conversationId).find(message => message.role === "assistant")).toMatchObject({ content: "合成回复", status: "complete" })

    const records = readAdminAudit(f.baseDir).filter(record => record.action === "digital-employee-shared-run")
    expect(records).toEqual([expect.objectContaining({
      operator: f.member.username, category: "本机执行", target: "数字员工", scope: "admin-helper", allowed: true,
    })])
    expect(JSON.stringify(records)).not.toContain("合成问题")

    const latest = (await f.getWorkspace(admin)).json()
    const closed = await f.putShare(admin, "admin-helper", { revision: latest.revision, shared: false })
    expect(closed.statusCode).toBe(200)
    const rosterAfter = (await f.request("GET", "/api/admin/digital-employee/agents", member)).json().agents as Array<{ id: string }>
    expect(rosterAfter.some(agent => agent.id === "admin-helper")).toBe(false)
    const refused = await f.request("POST", "/api/admin/digital-employee/conversations", member, { agentId: "admin-helper", title: "关闭后再试" })
    expect([refused.statusCode, refused.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
  })
})
