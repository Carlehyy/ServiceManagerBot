/**
 * 助手工作区管理接口验收：成员分区、管理员全量、WeLink 凭据与配置的原子保存、删除联动。
 *
 * 请求全部经进程内注入完成：不监听端口、不联网；运行目录、后台账号、工作区与审计都是临时目录里的合成数据。
 * 连接测试经注入的离线启动计划拉起本地假适配器（tests/fixtures/fake-acp.mjs），不触碰真实 ssh 或 Agent。
 * 主密钥用环境变量注入合成值，测试里不生成也不读取真实密钥。
 */
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { emptyAccessPolicy, newAccessRole } from "../src/acl/access-policy.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { sshIdentityPaths } from "../src/agent/acp/ssh-identity.js"
import { ACP_SECRETS_FILE, ACP_SECRETS_KEY_FILE } from "../src/agent/acp/secrets.js"
import { ACP_WORKSPACE_FILE, serializeWorkspace, WORKSPACE_MAX_BYTES, type WorkspaceData } from "../src/agent/acp/workspace.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))
const URL_WORKSPACE = "/api/admin/acp/workspace"
const URL_TEST = "/api/admin/acp/test"
const TOKEN = "synthetic-workspace-token"
const AK = "synthetic-welink-ak-7781"
const SK = "synthetic-welink-sk-7781"
const CHANGED = "助手或主机配置已更新，请核对最新配置后重试"

interface World {
  baseDir: string
  configDir: string
  workspaceFile: string
  secretsFile: string
  admin: string
  member: string
  other: string
  memberId: number
  otherId: number
  hosts: WorkspaceData["hosts"]
  profiles: WorkspaceData["profiles"]
  seed: (data: Partial<WorkspaceData> & { version?: 2 }) => void
  get: (cookie: string, headers?: Record<string, string>) => Promise<{ statusCode: number; json: () => any }>
  put: (cookie: string, url: string, payload: unknown) => Promise<{ statusCode: number; json: () => any }>
  post: (cookie: string, url: string, payload: unknown) => Promise<{ statusCode: number; json: () => any }>
  bytes: (file: string) => string
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
let previousKey: string | undefined
beforeAll(() => {
  previousKey = process.env.SMBOT_ACP_MASTER_KEY
  process.env.SMBOT_ACP_MASTER_KEY = Buffer.alloc(32, 3).toString("base64")
})
afterAll(() => {
  if (previousKey === undefined) delete process.env.SMBOT_ACP_MASTER_KEY
  else process.env.SMBOT_ACP_MASTER_KEY = previousKey
})
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(baseDir, { recursive: true, force: true })
        break
      } catch (error) {
        if (attempt >= 20) throw error
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }
})

async function setup(): Promise<World & { app: FastifyInstance; auth: AuthService; loader: ConfigLoader; registry: AcpRegistry }> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-ws-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  const registry = new AcpRegistry(configDir, (profile) => ({
    command: process.execPath,
    args: profile.id === "slow-helper" ? [FAKE_ACP, "ok", "--delay=700"] : profile.id === "auth-helper" ? [FAKE_ACP, "auth_required"] : [FAKE_ACP, "ok"],
    cwd: baseDir,
    env: {},
    sessionCwd: profile.cwd,
  }))
  const loader = new ConfigLoader(baseDir, undefined, registry)
  mkdirSync(configDir, { recursive: true })
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  // 成员账号的登录名即工号，须符合工号格式。
  const member = addUser(auth, "a00002001", "成员一")
  const other = addUser(auth, "a00002002", "成员二")
  const app = Fastify()
  fixtures.push({ baseDir, apps: [app] })
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
  })
  const inject = async (method: "GET" | "PUT" | "POST", cookie: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const options: InjectOptions = { method, url, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as InjectOptions["payload"] }) }
    const response = await app.inject(options)
    return { statusCode: response.statusCode, json: () => response.json() }
  }
  const hosts: WorkspaceData["hosts"] = [
    { id: "dev-a", ownerId: member.id, name: "成员主机", kind: "ssh", os: "linux", target: "a@example" },
    { id: "dev-b", ownerId: other.id, name: "他人主机", kind: "ssh", os: "windows", target: "b@example", port: 2222 },
  ]
  const profiles: WorkspaceData["profiles"] = [
    { id: "helper", ownerId: member.id, name: "成员助手", preset: "zcode", hostId: "dev-a", cwd: "/home/dev/work" },
    { id: "other-helper", ownerId: other.id, name: "他人助手", preset: "deepseek", hostId: "dev-b", cwd: "C:\\work" },
  ]
  let clock = 0
  const workspaceFile = path.join(configDir, ACP_WORKSPACE_FILE)
  return {
    app, auth, loader, registry, baseDir, configDir, hosts, profiles, workspaceFile,
    secretsFile: path.join(configDir, ACP_SECRETS_FILE),
    admin: `${SESSION_COOKIE}=${auth.createSession(1).token}`,
    member: member.cookie, other: other.cookie, memberId: member.id, otherId: other.id,
    seed: (data) => {
      writeFileSync(workspaceFile, serializeWorkspace({ version: 2, hosts: data.hosts ?? hosts, profiles: data.profiles ?? profiles, ...(data.offlineAgentIds ? { offlineAgentIds: data.offlineAgentIds } : {}) }), "utf8")
      const at = new Date(Date.UTC(2026, 0, 1) + ++clock * 1000)
      utimesSync(workspaceFile, at, at)
    },
    get: (cookie, headers) => inject("GET", cookie, URL_WORKSPACE, undefined, headers),
    put: (cookie, url, payload) => inject("PUT", cookie, url, payload),
    post: (cookie, url, payload) => inject("POST", cookie, url, payload),
    bytes: (file) => (existsSync(file) ? readFileSync(file, "utf8") : ""),
  }
}

function addUser(auth: AuthService, username: string, name: string): { id: number; cookie: string } {
  const created = auth.createPlatformUser({ username, name, email: `${username}@example.com` })
  if (!created.ok) throw new Error(`无法创建测试账号 ${username}`)
  // 新账号必须先改掉初始密码才具备管理能力。
  expect(auth.changePassword(created.user.id, created.initialPassword, "synthetic-member-pass")).toBe("ok")
  return { id: created.user.id, cookie: `${SESSION_COOKIE}=${auth.createSession(created.user.id).token}` }
}

const identityUrl = (id: string) => `/api/admin/acp/assistants/${id}/welink-identity`
/** 提交体不带头像归属与凭据标记：这两项由服务端按登录账号与密文文件回填。 */
function strip(value: object): Record<string, unknown> {
  const { ownerId: _owner, welinkConfigured: _flag, ...rest } = value as Record<string, unknown>
  return rest
}

describe("身份与可见范围", () => {
  it("未登录一律 401；全局 Bearer 可读取全量", async () => {
    const w = await setup()
    w.seed({})
    expect((await w.get("")).statusCode).toBe(401)
    const bearer = await w.get("", { authorization: `Bearer ${TOKEN}` })
    expect(bearer.statusCode).toBe(200)
    expect(bearer.json().hosts.map((host: { id: string }) => host.id)).toEqual(["dev-a", "dev-b"])
  })

  it("管理员看到全部；成员只看到自己名下的分区；响应不含凭据与默认目录", async () => {
    const w = await setup()
    w.seed({})
    const admin = await w.get(w.admin)
    expect(admin.statusCode).toBe(200)
    expect(admin.json()).toMatchObject({ status: "ready", agentRegistryStatus: "ready" })
    expect(admin.json().profiles.map((p: { id: string; welinkConfigured: boolean }) => [p.id, p.welinkConfigured])).toEqual([["helper", false], ["other-helper", false]])
    expect(admin.json().presets.map((p: { id: string }) => p.id)).toEqual(["zcode", "codeagent", "deepseek"])
    expect(admin.json().agents).toEqual([{ id: "helper", name: "成员助手" }, { id: "other-helper", name: "他人助手" }])
    expect(admin.json()).not.toHaveProperty("defaultCwd")
    const member = await w.get(w.member)
    expect(member.json().hosts.map((host: { id: string; ownerId: number }) => host.id)).toEqual(["dev-a"])
    expect(member.json().profiles.map((p: { id: string }) => p.id)).toEqual(["helper"])
    expect(member.json().agents).toEqual([{ id: "helper", name: "成员助手" }])
  })

  it("全局 Bearer 优先：带着成员 Cookie 或首次改密 Cookie 仍可管理全部，新建资源归登录账号", async () => {
    const w = await setup()
    w.seed({})
    const bearer = { authorization: `Bearer ${TOKEN}` }
    const both = await w.get(w.member, bearer)
    expect(both.json().hosts.map((host: { id: string }) => host.id)).toEqual(["dev-a", "dev-b"])
    const created = await w.app.inject({
      method: "PUT", url: URL_WORKSPACE, headers: { cookie: w.member, ...bearer },
      payload: { revision: both.json().revision, hosts: [strip(w.hosts[0]!), { id: "dev-c", name: "新主机", kind: "ssh", os: "linux", target: "c@example" }], profiles: [strip(w.profiles[0]!)] },
    })
    expect(created.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).hosts.find((host: { id: string }) => host.id === "dev-c").ownerId).toBe(w.memberId)
    const fresh = w.auth.createPlatformUser({ username: "a00002003", name: "新人", email: "a00002003@example.com" })
    const freshCookie = `${SESSION_COOKIE}=${w.auth.createSession(fresh.ok ? fresh.user.id : 0).token}`
    expect((await w.get(freshCookie)).statusCode).toBe(403)
    expect((await w.get(freshCookie, bearer)).statusCode).toBe(200)
  })

  it("尚未改掉初始密码的账号不能管理助手", async () => {
    const w = await setup()
    const created = w.auth.createPlatformUser({ username: "a00002003", name: "新人", email: "fresh@example.com" })
    const cookie = `${SESSION_COOKIE}=${w.auth.createSession(created.ok ? created.user.id : 0).token}`
    expect((await w.put(cookie, URL_WORKSPACE, { revision: "missing", hosts: [], profiles: [] })).statusCode).toBe(403)
  })
})

describe("保存工作区", () => {
  it("成员保存只替换自己的分区：他人主机与助手在磁盘上逐字段不变", async () => {
    const w = await setup()
    w.seed({})
    const revision = (await w.get(w.member)).json().revision
    const response = await w.put(w.member, URL_WORKSPACE, {
      revision,
      hosts: [strip(w.hosts[0]!), { id: "dev-c", name: "新主机", kind: "ssh", os: "windows", target: "c@example" }],
      profiles: [{ id: "helper", name: "改名助手", preset: "codeagent", hostId: "dev-a", cwd: "/srv/app" }, { id: "second", name: "第二个", preset: "zcode", hostId: "dev-c", cwd: "C:\\app" }],
      offlineAgentIds: ["second"],
    })
    expect(response.statusCode).toBe(200)
    const disk = JSON.parse(w.bytes(w.workspaceFile))
    expect(disk.version).toBe(2)
    expect(disk.hosts.find((host: { id: string }) => host.id === "dev-b")).toEqual(w.hosts[1])
    expect(disk.profiles.find((p: { id: string }) => p.id === "other-helper")).toEqual(w.profiles[1])
    expect(disk.hosts.find((host: { id: string }) => host.id === "dev-c").ownerId).toBe(w.memberId)
    expect(disk.profiles.find((p: { id: string }) => p.id === "second").ownerId).toBe(w.memberId)
    expect(disk.offlineAgentIds).toEqual(["second"])
    expect(response.json().revision).toBe((await w.get(w.member)).json().revision)
  })

  it("成员请求里出现他人的 ID、主机或下线项一律拒绝，磁盘字节不变", async () => {
    const w = await setup()
    w.seed({})
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.member)).json().revision
    const othersHost = { ...strip(w.hosts[1]!), ownerId: w.memberId }
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [othersHost], profiles: [] })).statusCode).toBe(403)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [], profiles: [{ ...strip(w.profiles[1]!), ownerId: w.memberId }] })).statusCode).toBe(403)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [strip(w.hosts[0]!)], profiles: [strip(w.profiles[0]!)], offlineAgentIds: ["other-helper"] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [{ ...strip(w.hosts[0]!), ownerId: w.otherId }], profiles: [] })).statusCode).toBe(400)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(readAdminAudit(w.baseDir).filter((record) => record.action === "acp-workspace-update" && !record.allowed)).toHaveLength(4)
  })

  it("管理员全量覆盖：既有归属保留，显式改成别的账号被拒绝；新条目只能落在自己名下", async () => {
    const w = await setup()
    w.seed({})
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.admin)).json().revision
    expect((await w.put(w.admin, URL_WORKSPACE, { revision, hosts: [{ ...strip(w.hosts[0]!), ownerId: 1 }], profiles: [] })).statusCode).toBe(400)
    expect((await w.put(w.admin, URL_WORKSPACE, { revision, hosts: [{ id: "ops", name: "运维机", kind: "ssh", os: "linux", target: "ops@example", ownerId: w.memberId }], profiles: [] })).statusCode).toBe(400)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    const ok = await w.put(w.admin, URL_WORKSPACE, {
      revision, hosts: [strip(w.hosts[0]!), { id: "ops", name: "运维机", kind: "ssh", os: "linux", target: "ops@example" }], profiles: [strip(w.profiles[0]!)],
    })
    expect(ok.statusCode).toBe(200)
    const disk = JSON.parse(w.bytes(w.workspaceFile))
    expect(disk.hosts.find((host: { id: string }) => host.id === "dev-a").ownerId).toBe(w.memberId)
    expect(disk.hosts.find((host: { id: string }) => host.id === "ops").ownerId).toBe(1)
  })

  it("仅 Bearer 保存时新资源归到初始管理员名下", async () => {
    const w = await setup()
    const headers = { authorization: `Bearer ${TOKEN}` }
    const revision = (await w.get("", headers)).json().revision
    const response = await w.app.inject({ method: "PUT", url: URL_WORKSPACE, headers, payload: { revision, hosts: [{ id: "ops", name: "运维机", kind: "ssh", os: "linux", target: "ops@example" }], profiles: [] } })
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).hosts[0].ownerId).toBe(1)
  })

  it("版本冲突、旧版本文件与非法内容都拒绝，文件字节不变", async () => {
    const w = await setup()
    w.seed({})
    const before = w.bytes(w.workspaceFile)
    expect((await w.put(w.member, URL_WORKSPACE, { revision: "stale", hosts: [], profiles: [] })).statusCode).toBe(409)
    expect((await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [{ id: "x", name: "坏主机", kind: "wsl", os: "linux", target: "u" }], profiles: [] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [], profiles: [{ ...strip(w.profiles[0]!), command: "sh" }] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [{ ...strip(w.hosts[0]!), port: 0 }], profiles: [strip(w.profiles[0]!)] })).statusCode).toBe(400)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    writeFileSync(w.workspaceFile, JSON.stringify({ version: 1, hosts: [], profiles: [] }), "utf8")
    expect((await w.get(w.admin)).json()).toMatchObject({ status: "invalid" })
    expect((await w.put(w.admin, URL_WORKSPACE, { revision: "invalid", hosts: [], profiles: [] })).json().error).toContain("迁移")
  })
})

describe("WeLink 凭据与助手配置的原子保存", () => {
  const patch = { name: "带凭据的助手", preset: "zcode", hostId: "dev-a", cwd: "/home/dev/work" }

  it("新建并更新：路径补 ID 与归属，配置与密文一起落盘，响应和审计里没有 AK/SK", async () => {
    const w = await setup()
    w.seed({})
    const revision = (await w.get(w.member)).json().revision
    const created = await w.put(w.member, identityUrl("helper"), { revision, profile: patch, ak: AK, sk: SK })
    expect(created.statusCode).toBe(200)
    expect(created.json()).toMatchObject({ ok: true, revision: expect.any(String), profile: { id: "helper", ownerId: w.memberId, welinkConfigured: true } })
    const disk = JSON.parse(w.bytes(w.workspaceFile))
    expect(disk.profiles.find((p: { id: string }) => p.id === "helper")).toEqual({ id: "helper", ownerId: w.memberId, name: "带凭据的助手", preset: "zcode", hostId: "dev-a", cwd: "/home/dev/work" })
    expect(JSON.parse(w.bytes(w.secretsFile)).records.helper.ownerId).toBe(w.memberId)
    const view = await w.get(w.member)
    expect(view.json().profiles[0].welinkConfigured).toBe(true)
    expect(view.json().revision).toBe(created.json().revision)
    // 更新：助手换主机后凭据整条替换，仍然只有一份记录。
    const updated = await w.put(w.member, identityUrl("helper"), { revision: view.json().revision, profile: { ...patch, name: "新名字" }, ak: `${AK}-v2`, sk: `${SK}-v2` })
    expect(updated.statusCode).toBe(200)
    expect(Object.keys(JSON.parse(w.bytes(w.secretsFile)).records)).toEqual(["helper"])
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.find((p: { id: string }) => p.id === "helper").name).toBe("新名字")
    for (const text of [JSON.stringify(created.json()), JSON.stringify(view.json()), w.bytes(w.secretsFile), readAdminAudit(w.baseDir).map((record) => JSON.stringify(record)).join("\n")]) {
      expect(text).not.toContain(SK)
      expect(text).not.toContain(`${SK}-v2`)
    }
    expect(readdirSync(w.configDir).filter((name) => name.endsWith(".tmp") || name.includes("journal"))).toEqual([])
  })

  it("凭据或配置校验不通过：两个文件都不变", async () => {
    const w = await setup()
    w.seed({})
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.member)).json().revision
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: patch, ak: AK, sk: "" })).statusCode).toBe(400)
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: { ...patch, preset: "claude" }, ak: AK, sk: SK })).statusCode).toBe(400)
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: { ...patch, hostId: "dev-b" }, ak: AK, sk: SK })).statusCode).toBe(400)
    // 他人名下的助手 ID 与不存在的助手回同一个 404、同一句话；带 ID 的请求体不接受。
    const foreign = await w.put(w.member, identityUrl("other-helper"), { revision, profile: { ...patch, hostId: "dev-a" }, ak: AK, sk: SK })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: "助手不存在或无权访问" }])
    expect((await w.put(w.member, identityUrl("no-such-helper"), { revision, profile: { ...patch, hostId: "dev-b" }, ak: AK, sk: SK })).statusCode).toBe(400)
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: { ...patch, id: "spoof" }, ak: AK, sk: SK })).statusCode).toBe(400)
    expect((await w.put(w.member, identityUrl("brand-new"), { revision: "stale", profile: patch, ak: AK, sk: SK })).statusCode).toBe(409)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(existsSync(w.secretsFile)).toBe(false)
  })

  it("密文文件损坏时整体拒绝：助手配置不被单独写入", async () => {
    const w = await setup()
    w.seed({})
    const before = w.bytes(w.workspaceFile)
    writeFileSync(w.secretsFile, "{ broken", "utf8")
    const secretsBefore = w.bytes(w.secretsFile)
    const revision = (await w.get(w.member)).json().revision
    const response = await w.put(w.member, identityUrl("helper"), { revision, profile: patch, ak: AK, sk: SK })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ ok: false })
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(w.bytes(w.secretsFile)).toBe(secretsBefore)
  })

  it("删除助手时同一事务清掉它的密文；密文写不了时删除整体拒绝", async () => {
    const w = await setup()
    w.seed({})
    const view = await w.get(w.member)
    await w.put(w.member, identityUrl("helper"), { revision: view.json().revision, profile: patch, ak: AK, sk: SK })
    expect(Object.keys(JSON.parse(w.bytes(w.secretsFile)).records)).toEqual(["helper"])
    const removed = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [] })
    expect(removed.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.map((p: { id: string }) => p.id)).toEqual(["other-helper"])
    expect(existsSync(w.secretsFile)).toBe(false)

    await w.put(w.member, identityUrl("helper"), { revision: (await w.get(w.member)).json().revision, profile: patch, ak: AK, sk: SK })
    const before = w.bytes(w.workspaceFile)
    mkdirSync(`${w.secretsFile}.block`, { recursive: true })
    rmSync(w.secretsFile)
    mkdirSync(w.secretsFile)
    mkdirSync(path.join(w.secretsFile, "keep"))
    const blocked = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [] })
    expect(blocked.statusCode).toBeGreaterThanOrEqual(409)
    expect(w.bytes(w.workspaceFile)).toBe(before)
  })

  it("删除主机后清理平台为它生成的 SSH 材料（只清本地目录）", async () => {
    const w = await setup()
    w.seed({})
    const material = path.join(w.configDir, "acp-ssh", String(w.memberId), "dev-a", "abc", "id_ed25519")
    mkdirSync(path.dirname(material), { recursive: true })
    writeFileSync(material, "synthetic", "utf8")
    const response = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [], profiles: [] })
    expect(response.statusCode).toBe(200)
    expect(existsSync(path.join(w.configDir, "acp-ssh", String(w.memberId), "dev-a"))).toBe(false)
  })

  it("主机地址或端口变更后清理旧地址的 SSH 材料，其它地址的材料不受影响", async () => {
    const w = await setup()
    w.seed({})
    const [host] = w.hosts
    const before = sshIdentityPaths(w.configDir, host!)
    const after = sshIdentityPaths(w.configDir, { ...host!, port: 2222 })
    for (const files of [before, after]) {
      mkdirSync(path.dirname(files.identityFile), { recursive: true })
      writeFileSync(files.identityFile, "synthetic", "utf8")
    }
    const response = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [{ ...strip(host!), port: 2222 }], profiles: [] })
    expect(response.statusCode).toBe(200)
    expect(existsSync(before.identityFile)).toBe(false)
    expect(existsSync(after.identityFile)).toBe(true)
  })

  it("端口显式填 22 与留空是同一地址，两种写法互换后材料保留", async () => {
    const w = await setup()
    w.seed({})
    const [host] = w.hosts
    const files = sshIdentityPaths(w.configDir, host!)
    mkdirSync(path.dirname(files.identityFile), { recursive: true })
    writeFileSync(files.identityFile, "synthetic", "utf8")
    for (const port of [22, undefined]) {
      const response = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [{ ...strip(host!), port }], profiles: [] })
      expect(response.statusCode).toBe(200)
      expect(existsSync(files.identityFile)).toBe(true)
    }
  })

  it("地址未变的主机在保存后材料保留，他人名下的主机也一样；只有改了地址的那台才清理旧材料", async () => {
    const w = await setup()
    w.seed({})
    const mine = sshIdentityPaths(w.configDir, w.hosts[0]!).identityFile
    const theirs = sshIdentityPaths(w.configDir, w.hosts[1]!).identityFile
    for (const file of [mine, theirs]) {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, "synthetic", "utf8")
    }
    // 成员只改自己助手的名称：两台主机的材料都不该动。
    const renamed = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [{ ...strip(w.profiles[0]!), name: "改名后的助手" }] })
    expect(renamed.statusCode).toBe(200)
    expect(existsSync(mine)).toBe(true)
    expect(existsSync(theirs)).toBe(true)
    // 成员改自己主机的地址：只清这台主机旧地址的材料，他人的分区原样拼回、材料不动。
    const moved = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [{ ...strip(w.hosts[0]!), target: "c@example" }], profiles: [] })
    expect(moved.statusCode).toBe(200)
    expect(existsSync(mine)).toBe(false)
    expect(existsSync(theirs)).toBe(true)
  })

  it("仍被共享角色绑定的助手不能删除", async () => {
    const w = await setup()
    w.seed({})
    const policy = emptyAccessPolicy()
    policy.people = { [w.auth.listPlatformAccounts().find((account) => account.id === w.memberId)!.username]: "writer" }
    // 保留内置的游客与管理员角色；绑定助手的角色必须启用 Agent 能力。
    policy.roles = { ...policy.roles, writer: { ...newAccessRole("写手"), agentId: "helper", capabilities: { agent: true, behaviorPrompt: "" } } }
    atomicWriteJson(w.loader.configPath(), { bot_display_name: "合成机器人", access_policy: policy })
    w.loader.load()
    const response = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [] })
    expect(response.statusCode).toBe(400)
    expect(response.json().error).toContain("角色绑定")
  })
})

describe("凭据密文不可用与大小上限", () => {
  const patch = { name: "带凭据的助手", preset: "zcode", hostId: "dev-a", cwd: "/home/dev/work" }

  it("密文文件损坏：读取视图如实标记 unavailable（welinkConfigured 全为 null），凭据保存与删除助手被拒绝", async () => {
    const w = await setup()
    w.seed({})
    writeFileSync(w.secretsFile, "{ broken", "utf8")
    const member = await w.get(w.member)
    expect(member.json()).toMatchObject({ ok: true, secretsStatus: "unavailable", profiles: [{ welinkConfigured: null }] })
    expect((await w.get(w.admin)).json()).toMatchObject({ secretsStatus: "unavailable", profiles: [{ welinkConfigured: null }, { welinkConfigured: null }] })
    const before = w.bytes(w.workspaceFile)
    const denied = await w.put(w.member, identityUrl("helper"), { revision: member.json().revision, profile: patch, ak: AK, sk: SK })
    expect(denied.statusCode).toBe(409)
    expect(denied.json()).toMatchObject({ ok: false, code: "acp_secrets_invalid" })
    expect(denied.json().error).toContain("不要删除或移走")
    // 删除助手必须重写密文：同样拒绝，不留下配置与密文不一致的状态。
    const removed = await w.put(w.member, URL_WORKSPACE, { revision: member.json().revision, hosts: [strip(w.hosts[0]!)], profiles: [] })
    expect(removed.statusCode).toBe(409)
    expect(removed.json().code).toBe("acp_secrets_invalid")
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(w.bytes(w.secretsFile)).toBe("{ broken")
    // 不触碰密文的普通保存照常可用，并把 unavailable 如实带回。
    const renamed = await w.put(w.member, URL_WORKSPACE, {
      revision: member.json().revision, hosts: [strip(w.hosts[0]!)], profiles: [{ id: "helper", name: "改名", preset: "zcode", hostId: "dev-a", cwd: "/home/dev/work" }],
    })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json()).toMatchObject({ ok: true, secretsStatus: "unavailable" })
  })

  it("主密钥文件读不了：503 单独成码，提示检查服务账号，不建议移走密文或重新生成密钥", async () => {
    const w = await setup()
    w.seed({})
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.member)).json().revision
    const previous = process.env.SMBOT_ACP_MASTER_KEY
    delete process.env.SMBOT_ACP_MASTER_KEY
    // 配置目录里的密钥文件位置被目录占住：读取失败但不是“不存在”。
    mkdirSync(path.join(w.configDir, ACP_SECRETS_KEY_FILE))
    try {
      const response = await w.put(w.member, identityUrl("helper"), { revision, profile: patch, ak: AK, sk: SK })
      expect(response.statusCode).toBe(503)
      expect(response.json()).toMatchObject({ ok: false, code: "acp_master_key_unreadable" })
      expect(response.json().error).toContain("服务账号")
      expect(response.json().error).not.toMatch(/移走|重新生成/)
    } finally {
      if (previous !== undefined) process.env.SMBOT_ACP_MASTER_KEY = previous
    }
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(existsSync(w.secretsFile)).toBe(false)
  })

  it("成员分区合并后超过大小上限：400，磁盘字节不变", async () => {
    const w = await setup()
    const wide = (index: number) => `/srv/p${index}/` + "d".repeat(4000)
    const foreignHosts = Array.from({ length: 50 }, (_, index) => ({ id: `bulk-${index}`, ownerId: w.otherId, name: `批量主机 ${index}`, kind: "ssh" as const, os: "linux" as const, target: `bulk${index}@example` }))
    const foreignProfiles = foreignHosts.map((host, index) => ({ id: `bulk-helper-${index}`, ownerId: w.otherId, name: `批量助手 ${index}`, preset: "zcode" as const, hostId: host.id, cwd: wide(index) }))
    w.seed({ hosts: [...w.hosts, ...foreignHosts], profiles: [...w.profiles, ...foreignProfiles] })
    const size = (data: WorkspaceData) => Buffer.byteLength(serializeWorkspace(data), "utf8")
    // 磁盘现状仍在上限内；成员自己提交的那一份也不大，但合并后的整体会超限。
    expect(size({ version: 2, hosts: [...w.hosts, ...foreignHosts], profiles: [...w.profiles, ...foreignProfiles] })).toBeLessThan(WORKSPACE_MAX_BYTES)
    const mine = Array.from({ length: 16 }, (_, index) => ({ id: `mine-${index}`, name: `我的助手 ${index}`, preset: "zcode", hostId: "dev-a", cwd: wide(100 + index) }))
    expect(size({ version: 2, hosts: [...w.hosts, ...foreignHosts], profiles: [...w.profiles, ...foreignProfiles, ...mine] as WorkspaceData["profiles"] })).toBeGreaterThan(WORKSPACE_MAX_BYTES)
    const before = w.bytes(w.workspaceFile)
    const response = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [...mine, strip(w.profiles[0]!)] })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ ok: false, code: "acp_workspace_too_large" })
    expect(w.bytes(w.workspaceFile)).toBe(before)
  })
})

describe("连接测试", () => {
  it("只能测试自己名下的助手；未登记或他人的助手回同一个 404、同一句话", async () => {
    const w = await setup()
    w.seed({})
    const revision = (await w.get(w.member)).json().revision
    expect((await w.post("", URL_TEST, { agentId: "helper" })).statusCode).toBe(401)
    const foreign = await w.post(w.member, URL_TEST, { revision, agentId: "other-helper" })
    const missing = await w.post(w.member, URL_TEST, { revision, agentId: "missing" })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: "助手不存在或无权访问" }])
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
    expect((await w.post(w.member, URL_TEST, { revision: "stale", agentId: "helper" })).statusCode).toBe(409)
    const ok = await w.post(w.member, URL_TEST, { revision, agentId: "helper" })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ ok: true })
    expect(Array.isArray(ok.json().models)).toBe(true)
  })
})
