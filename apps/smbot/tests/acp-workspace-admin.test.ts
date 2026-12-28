/**
 * 助手工作区管理接口验收（Daemon 版）：成员分区、管理员全量、WeLink 凭据与配置的原子保存、删除联动，
 * 以及工作区视图里的 Daemon 状态与每台电脑的节点状态、连接测试。
 *
 * 请求全部经进程内注入完成：后台端口不监听、不联网。需要 Daemon 的用例在 127.0.0.1 的空闲端口上
 * 启动真实接入监听，由 FakeDaemon 经回环 WebSocket 配对/重连；agent 是本机合成脚本，不触网、
 * 不调用 PowerShell、不写证书或 DPAPI。运行目录、后台账号、工作区与审计都在临时目录里。
 * 主密钥用环境变量注入合成值，测试里不生成也不读取真实密钥。
 */
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { emptyAccessPolicy, newAccessRole } from "../src/acl/access-policy.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { DAEMON_UNAVAILABLE_INFO } from "../src/agent/acp/daemon-service.js"
import { DAEMON_CLOSE, DAEMON_MAX_STREAMS } from "../src/agent/acp/daemon-protocol.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { ACP_SECRETS_FILE, ACP_SECRETS_KEY_FILE } from "../src/agent/acp/secrets.js"
import { ACP_ERROR } from "../src/agent/acp/stdio.js"
import { ACP_WORKSPACE_FILE, serializeWorkspace, WORKSPACE_MAX_BYTES, type WorkspaceData } from "../src/agent/acp/workspace.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { startDaemonHarness, type DaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon, windowsFixturePath, type FakeDaemonOptions } from "./fixtures/fake-daemon.js"

const URL_WORKSPACE = "/api/admin/acp/workspace"
const URL_TEST = "/api/admin/acp/test"
const URL_SHARE = (id: string) => `/api/admin/acp/assistants/${id}/share`
const TOKEN = "synthetic-workspace-token"
const AK = "synthetic-welink-ak-7781"
const SK = "synthetic-welink-sk-7781"
const CHANGED = "助手或主机配置已更新，请核对最新配置后重试"
const NO_AGENT = "助手不存在或无权访问"
const NEW_HOST = "清单里有尚未配对的电脑。请先在「添加电脑」里生成安装命令完成配对，再刷新页面"
const SPAWN_FAILED = "无法启动 Agent：请确认这台电脑上已安装对应 Agent，且工作目录存在"
const HOST_OFFLINE = "这台电脑未连接，请确认 Daemon 正在运行后重试"

interface World {
  app: FastifyInstance
  auth: AuthService
  loader: ConfigLoader
  registry: AcpRegistry
  configDir: string
  workspaceFile: string
  secretsFile: string
  member: string
  other: string
  memberId: number
  otherId: number
  hosts: WorkspaceData["hosts"]
  profiles: WorkspaceData["profiles"]
  /** 可选的 Daemon 接入：只有声明需要的地方才启动监听。 */
  daemon: DaemonHarness | null
  seed: (data?: Partial<WorkspaceData>) => void
  get: (cookie: string, headers?: Record<string, string>) => Promise<{ statusCode: number; json: () => any }>
  put: (cookie: string, url: string, payload: unknown) => Promise<{ statusCode: number; json: () => any }>
  post: (cookie: string, url: string, payload: unknown) => Promise<{ statusCode: number; json: () => any }>
  bytes: (file: string) => string
  /** 让宿主登记一个在线节点：生成配对码并让 FakeDaemon 完成握手。 */
  pair: (hostId: string, ownerId: number, options?: Partial<FakeDaemonOptions>) => Promise<{ code: string; fake: FakeDaemon }>
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[]; daemons: FakeDaemon[]; harnesses: DaemonHarness[] }> = []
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
  for (const { baseDir, apps, daemons, harnesses } of fixtures.splice(0)) {
    for (const daemon of daemons) daemon.close()
    await Promise.all(apps.map((app) => app.close()))
    for (const harness of harnesses) await harness.close()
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

/** 等到条件成立；用于观察回环连接的建立与断开（服务端的关闭是异步的）。 */
async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function setup(options: { daemon?: boolean } = {}): Promise<World> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-ws-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const harness = options.daemon ? await startDaemonHarness({ configDir }) : null
  const registry = harness?.registry ?? new AcpRegistry(configDir)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  // 成员账号的登录名即工号，须符合工号格式。
  const member = addUser(auth, "a00002001", "成员一")
  const other = addUser(auth, "a00002002", "成员二")
  const app = Fastify()
  const entry = { baseDir, apps: [app], daemons: [] as FakeDaemon[], harnesses: harness ? [harness] : [] }
  fixtures.push(entry)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
    ...(harness ? { acpDaemon: harness.service } : {}),
  })
  const inject = async (method: "GET" | "PUT" | "POST", cookie: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const options: InjectOptions = { method, url, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as InjectOptions["payload"] }) }
    const response = await app.inject(options)
    return { statusCode: response.statusCode, json: () => response.json() }
  }
  const hosts: WorkspaceData["hosts"] = [
    { id: "pc-a", ownerId: member.id, name: "成员电脑", kind: "daemon", os: "windows" },
    { id: "pc-b", ownerId: other.id, name: "他人电脑", kind: "daemon", os: "windows" },
  ]
  // 合成 Windows 电脑将工作目录映射到测试临时目录。
  const profiles: WorkspaceData["profiles"] = [
    { id: "helper", ownerId: member.id, name: "成员助手", preset: "zcode", hostId: "pc-a", cwd: windowsFixturePath(baseDir) },
    { id: "other-helper", ownerId: other.id, name: "他人助手", preset: "deepseek", hostId: "pc-b", cwd: windowsFixturePath(baseDir) },
  ]
  let clock = 0
  const workspaceFile = path.join(configDir, ACP_WORKSPACE_FILE)
  const world: World = {
    app, auth, loader, registry, configDir, workspaceFile, daemon: harness,
    secretsFile: path.join(configDir, ACP_SECRETS_FILE),
    member: member.cookie, other: other.cookie, memberId: member.id, otherId: other.id, hosts, profiles,
    seed: (data = {}) => {
      writeFileSync(workspaceFile, serializeWorkspace({
        version: 3,
        hosts: data.hosts ?? hosts,
        profiles: data.profiles ?? profiles,
        ...(data.offlineAgentIds ? { offlineAgentIds: data.offlineAgentIds } : {}),
      }), "utf8")
      const at = new Date(Date.UTC(2026, 0, 1) + ++clock * 1000)
      utimesSync(workspaceFile, at, at)
    },
    get: (cookie, headers) => inject("GET", cookie, URL_WORKSPACE, undefined, headers),
    put: (cookie, url, payload) => inject("PUT", cookie, url, payload),
    post: (cookie, url, payload) => inject("POST", cookie, url, payload),
    bytes: (file) => (existsSync(file) ? readFileSync(file, "utf8") : ""),
    pair: async (hostId, ownerId, pairOptions = {}) => {
      const pairing = harness!.service.createPairing(ownerId, { hostId })
      const fake = await FakeDaemon.connect({ url: harness!.url, pairCode: pairing.pairingCode, ...pairOptions })
      entry.daemons.push(fake)
      await fake.waitFor((frame) => frame.t === "welcome")
      return { code: pairing.pairingCode, fake }
    },
  }
  return world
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
    w.seed()
    expect((await w.get("")).statusCode).toBe(401)
    const bearer = await w.get("", { authorization: `Bearer ${TOKEN}` })
    expect(bearer.statusCode).toBe(200)
    expect(bearer.json().hosts.map((host: { id: string }) => host.id)).toEqual(["pc-a", "pc-b"])
  })

  it("管理员看到全部；成员只看到自己名下的分区；响应不含凭据与默认目录", async () => {
    const w = await setup()
    w.seed()
    const admin = await w.get(`${SESSION_COOKIE}=${w.auth.createSession(1).token}`)
    expect(admin.statusCode).toBe(200)
    expect(admin.json()).toMatchObject({ status: "ready", agentRegistryStatus: "ready" })
    expect(admin.json().profiles.map((p: { id: string; welinkConfigured: boolean }) => [p.id, p.welinkConfigured])).toEqual([["helper", false], ["other-helper", false]])
    expect(admin.json().presets.map((p: { id: string }) => p.id)).toEqual(["zcode", "codeagent", "deepseek", "codex"])
    expect(admin.json().agents).toEqual([{ id: "helper", name: "成员助手" }, { id: "other-helper", name: "他人助手" }])
    expect(admin.json()).not.toHaveProperty("defaultCwd")
    const member = await w.get(w.member)
    expect(member.json().hosts.map((host: { id: string; ownerId: number }) => host.id)).toEqual(["pc-a"])
    expect(member.json().profiles.map((p: { id: string }) => p.id)).toEqual(["helper"])
    expect(member.json().agents).toEqual([{ id: "helper", name: "成员助手" }])
  })

  it("所有者开启共享后其他成员仅发现摘要，关闭后不再发现且无管理权限", async () => {
    const w = await setup()
    w.seed({ profiles: [{ ...w.profiles[0]!, model: "demo/model", description: "本人的助手备注" }, w.profiles[1]!] })
    const initial = (await w.get(w.member)).json()
    const opened = await w.put(w.member, URL_SHARE("helper"), { revision: initial.revision, shared: true })
    expect(opened.statusCode).toBe(200)
    const consumer = (await w.get(w.other)).json()
    expect(consumer.sharedProfiles).toEqual([{
      id: "helper", name: "成员助手", preset: "zcode", hostName: "成员电脑", model: "demo/model", offline: false,
    }])
    expect(consumer.profiles.map((p: { id: string }) => p.id)).toEqual(["other-helper"])
    expect(consumer.hosts.map((host: { id: string }) => host.id)).toEqual(["pc-b"])
    expect(consumer.nodes).not.toHaveProperty("pc-a")
    expect(consumer.sharedProfiles[0]).not.toHaveProperty("cwd")
    expect(consumer.sharedProfiles[0]).not.toHaveProperty("welinkConfigured")
    expect(consumer.sharedProfiles[0]).not.toHaveProperty("description")
    const ownerView = (await w.get(w.member)).json()
    const ownerSave = await w.put(w.member, URL_WORKSPACE, {
      revision: ownerView.revision,
      hosts: ownerView.hosts.map(strip),
      profiles: ownerView.profiles.map((profile: Record<string, unknown>) => {
        const input = strip(profile)
        input.shared = false
        return input
      }),
      offlineAgentIds: ownerView.offlineAgentIds,
    })
    expect(ownerSave.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.find((p: { id: string }) => p.id === "helper").shared).toBe(true)
    const refreshedConsumer = (await w.get(w.other)).json()
    const directEdit = await w.put(w.other, URL_WORKSPACE, {
      revision: refreshedConsumer.revision,
      hosts: refreshedConsumer.hosts.map(strip),
      profiles: [...refreshedConsumer.profiles.map(strip), { id: "helper", name: "伪造", preset: "zcode", hostId: "pc-a", cwd: "C:\\\\" }],
      offlineAgentIds: [],
    })
    expect(directEdit.statusCode).toBe(403)
    const latest = (await w.get(w.other)).json()
    const probeTest = await w.post(w.other, URL_TEST, { revision: latest.revision, agentId: "helper" })
    expect([probeTest.statusCode, probeTest.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
    const probeShare = await w.put(w.other, URL_SHARE("helper"), { revision: latest.revision, shared: false })
    expect([probeShare.statusCode, probeShare.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
    const probeIdentity = await w.put(w.other, identityUrl("helper"), {
      revision: latest.revision,
      profile: { name: "越权尝试", preset: "zcode", hostId: "pc-a", cwd: "", shared: false }, ak: AK, sk: SK,
    })
    expect([probeIdentity.statusCode, probeIdentity.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
    const owner = (await w.get(w.member)).json()
    const closed = await w.put(w.member, URL_SHARE("helper"), { revision: owner.revision, shared: false })
    expect(closed.statusCode).toBe(200)
    expect((await w.get(w.other)).json().sharedProfiles).toEqual([])
  })

  it("非所有者不能打开共享，且共享开关校验 revision", async () => {
    const w = await setup()
    w.seed()
    const consumer = (await w.get(w.other)).json()
    expect((await w.put(w.other, URL_SHARE("helper"), { revision: consumer.revision, shared: true })).statusCode).toBe(404)
    expect((await w.put(w.member, URL_SHARE("helper"), { revision: "stale", shared: true })).statusCode).toBe(409)
  })

  it("管理员可管理资源但不能代替所有者开关助手共享", async () => {
    const w = await setup()
    w.seed({ profiles: [{ ...w.profiles[0]!, shared: true }, w.profiles[1]!] })
    const admin = `${SESSION_COOKIE}=${w.auth.createSession(1).token}`
    const adminView = (await w.get(admin)).json()
    expect(adminView.sharingEnabled).toBe(false)
    expect(adminView.sharedProfiles).toEqual([])
    const refused = await w.put(admin, URL_SHARE("helper"), { revision: adminView.revision, shared: false })
    expect([refused.statusCode, refused.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
    const saved = await w.put(admin, URL_WORKSPACE, {
      revision: adminView.revision,
      hosts: adminView.hosts.map(strip),
      profiles: adminView.profiles.map((profile: Record<string, unknown>) => ({ ...strip(profile), shared: false })),
      offlineAgentIds: adminView.offlineAgentIds,
    })
    expect(saved.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.find((profile: { id: string }) => profile.id === "helper").shared).toBe(true)
  })

  it("全局 Bearer 优先：带着成员 Cookie 仍可管理全部，新建助手归登录账号", async () => {
    const w = await setup()
    w.seed()
    const bearer = { authorization: `Bearer ${TOKEN}` }
    const both = await w.get(w.member, bearer)
    expect(both.json().hosts.map((host: { id: string }) => host.id)).toEqual(["pc-a", "pc-b"])
    // 电脑只能经配对添加：这里只能在既有主机上新增助手。
    const created = await w.app.inject({
      method: "PUT", url: URL_WORKSPACE, headers: { cookie: w.member, ...bearer },
      payload: {
        revision: both.json().revision,
        hosts: [strip(w.hosts[0]!), strip(w.hosts[1]!)],
        profiles: [{ ...strip(w.profiles[0]!), shared: true }, { id: "second", name: "第二个", preset: "codeagent", hostId: "pc-a", cwd: windowsFixturePath(w.configDir) }],
      },
    })
    expect(created.statusCode).toBe(200)
    const savedProfiles = JSON.parse(w.bytes(w.workspaceFile)).profiles
    expect(savedProfiles.find((profile: { id: string }) => profile.id === "helper").shared).toBeUndefined()
    expect(savedProfiles.find((profile: { id: string }) => profile.id === "second").shared).toBeUndefined()
    expect(savedProfiles.find((profile: { id: string }) => profile.id === "second").ownerId).toBe(w.memberId)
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

describe("工作区视图里的 Daemon 状态", () => {
  it("未接 Daemon 时 daemon 为固定「未启用」信息，nodes 为空对象", async () => {
    const w = await setup()
    w.seed()
    const view = await w.get(w.member)
    expect(view.statusCode).toBe(200)
    expect(view.json().daemon).toEqual(DAEMON_UNAVAILABLE_INFO)
    // 说明把人指向平台部署负责人：开通接入是部署事项，后台的管理员账号改不了。
    expect(view.json().daemon).toEqual({ enabled: false, pairingEnabled: false, serverUrl: null, release: null, disabledReason: expect.stringContaining("平台部署负责人") })
    expect(view.json().nodes).toEqual({})
  })

  it("接上接入监听且 Daemon 在线时 nodes 标出 online 与握手信息；未配对的电脑按 revoked", async () => {
    const w = await setup({ daemon: true })
    w.seed()
    const { fake } = await w.pair("pc-a", w.memberId, { computerName: "MEMBER-PC", daemonVersion: "0.1.0" })
    expect(fake.welcome).not.toBeNull()
    const member = await w.get(w.member)
    expect(member.statusCode).toBe(200)
    expect(member.json().nodes).toEqual({
      "pc-a": expect.objectContaining({
        state: "online", lastSeenAt: expect.any(Number), daemonVersion: "0.1.0", computerName: "MEMBER-PC", os: "Windows 11（10.0.22631）", update: null, upgrade: null,
      }),
    })
    const admin = await w.get(`${SESSION_COOKIE}=${w.auth.createSession(1).token}`)
    // 管理员能看到全部电脑：没有节点登记的那台按「未连接/已撤销」如实标出。
    expect(admin.json().nodes["pc-b"]).toEqual({ state: "revoked", lastSeenAt: null, daemonVersion: null, computerName: null, os: null, update: null, upgrade: null })
    expect(admin.json().daemon).toEqual({
      enabled: true, pairingEnabled: true, serverUrl: w.daemon!.url.replace(/\/api\/daemon\/ws$/, ""),
      release: w.daemon!.release, disabledReason: null,
    })
  })

  it("Daemon 断开后同一节点变为 offline，并留下最近在线时间", async () => {
    const w = await setup({ daemon: true })
    w.seed()
    const { fake } = await w.pair("pc-a", w.memberId, { computerName: "MEMBER-PC" })
    const nodeId = fake.welcome!.nodeId
    expect(w.daemon!.service.hub!.isOnline(nodeId)).toBe(true)
    fake.close()
    await waitUntil(() => !w.daemon!.service.hub!.isOnline(nodeId))
    const view = await w.get(w.member)
    // 离线后仍显示最近一次 hello 上报的事实：页面不会因为断开而把电脑信息清空。
    expect(view.json().nodes["pc-a"]).toMatchObject({
      state: "offline", daemonVersion: "0.1.0", computerName: "MEMBER-PC", os: "Windows 11（10.0.22631）",
    })
    expect(typeof view.json().nodes["pc-a"].lastSeenAt).toBe("number")
  })
})

describe("保存工作区", () => {
  it("成员保存只替换自己的分区：他人主机与助手在磁盘上逐字段不变", async () => {
    const w = await setup()
    w.seed()
    const revision = (await w.get(w.member)).json().revision
    const response = await w.put(w.member, URL_WORKSPACE, {
      revision,
      hosts: [strip(w.hosts[0]!)],
      profiles: [{ id: "helper", name: "改名助手", preset: "codeagent", hostId: "pc-a", cwd: windowsFixturePath(w.configDir) }, { id: "second", name: "第二个", preset: "zcode", hostId: "pc-a", cwd: windowsFixturePath(w.configDir) }],
      offlineAgentIds: ["second"],
    })
    expect(response.statusCode).toBe(200)
    const disk = JSON.parse(w.bytes(w.workspaceFile))
    expect(disk.version).toBe(3)
    expect(disk.hosts.find((host: { id: string }) => host.id === "pc-b")).toEqual(w.hosts[1])
    expect(disk.profiles.find((p: { id: string }) => p.id === "other-helper")).toEqual(w.profiles[1])
    expect(disk.hosts.find((host: { id: string }) => host.id === "pc-a")).toEqual(w.hosts[0])
    expect(disk.profiles.find((p: { id: string }) => p.id === "second").ownerId).toBe(w.memberId)
    expect(disk.offlineAgentIds).toEqual(["second"])
    expect(response.json().revision).toBe((await w.get(w.member)).json().revision)
  })

  it("修改本人电脑名称保留默认标记、绑定与运行会话代次", async () => {
    const w = await setup()
    w.seed({ hosts: [{ ...w.hosts[0]!, default: true }, w.hosts[1]!] })
    const first = (await w.get(w.member)).json()
    const fingerprint = w.registry.catalog().agents.get("helper")!.fingerprint
    const payload = {
      revision: first.revision,
      hosts: [{ ...strip(w.hosts[0]!), name: "改名后的电脑" }],
      profiles: [strip(w.profiles[0]!)],
    }
    expect((await w.put(w.member, URL_WORKSPACE, payload)).statusCode).toBe(200)
    const current = (await w.get(w.member)).json()
    expect(current.hosts).toEqual([{ ...w.hosts[0], default: true, name: "改名后的电脑" }])
    expect(current.profiles[0]).toMatchObject(w.profiles[0]!)
    expect(w.registry.catalog().agents.get("helper")?.fingerprint).toBe(fingerprint)
    expect((await w.put(w.member, URL_WORKSPACE, payload)).statusCode).toBe(409)
    expect((await w.get(w.other)).json().hosts).toEqual([w.hosts[1]])
  })

  it("助手描述随配置保存，旧请求省略描述时保留，清空时移除", async () => {
    const w = await setup()
    w.seed()
    const fingerprint = w.registry.catalog().agents.get("helper")!.fingerprint
    const save = async (description?: string) => w.put(w.member, URL_WORKSPACE, {
      revision: (await w.get(w.member)).json().revision,
      hosts: [strip(w.hosts[0]!)],
      profiles: [{ ...strip(w.profiles[0]!), ...(description === undefined ? {} : { description }) }],
    })
    expect((await save("  复核测试改动  ")).statusCode).toBe(200)
    expect((await w.get(w.member)).json().profiles[0].description).toBe("复核测试改动")
    expect(w.registry.catalog().agents.get("helper")?.fingerprint).toBe(fingerprint)
    expect((await save()).statusCode).toBe(200)
    expect((await w.get(w.member)).json().profiles[0].description).toBe("复核测试改动")
    expect((await save("字".repeat(201))).statusCode).toBe(400)
    expect((await w.get(w.member)).json().profiles[0].description).toBe("复核测试改动")
    expect((await save("")).statusCode).toBe(200)
    expect((await w.get(w.member)).json().profiles[0]).not.toHaveProperty("description")
  })

  it("成员请求里出现他人的 ID、主机或下线项一律拒绝，磁盘字节不变", async () => {
    const w = await setup()
    w.seed()
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.member)).json().revision
    const othersHost = { ...strip(w.hosts[1]!), ownerId: w.memberId }
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [othersHost], profiles: [] })).statusCode).toBe(403)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [], profiles: [{ ...strip(w.profiles[1]!), ownerId: w.memberId }] })).statusCode).toBe(403)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [strip(w.hosts[0]!)], profiles: [strip(w.profiles[0]!)], offlineAgentIds: ["other-helper"] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [{ ...strip(w.hosts[0]!), ownerId: w.otherId }], profiles: [] })).statusCode).toBe(400)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(readAdminAudit(path.dirname(w.configDir)).filter((record) => record.action === "acp-workspace-update" && !record.allowed)).toHaveLength(4)
  })

  it("管理员全量覆盖：既有归属保留，新增的主机必须已配对，新助手只能落在自己名下的主机上", async () => {
    const w = await setup()
    const adminHost = { id: "pc-admin", ownerId: 1, name: "管理员电脑", kind: "daemon" as const, os: "windows" as const }
    w.seed({ hosts: [...w.hosts, adminHost] })
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(`${SESSION_COOKIE}=${w.auth.createSession(1).token}`)).json().revision
    const admin = `${SESSION_COOKIE}=${w.auth.createSession(1).token}`
    expect((await w.put(admin, URL_WORKSPACE, { revision, hosts: [{ ...strip(w.hosts[0]!), ownerId: 1 }], profiles: [] })).statusCode).toBe(400)
    // 未配对的电脑不能凭空写进清单。
    const unpaired = await w.put(admin, URL_WORKSPACE, { revision, hosts: [{ id: "ops", name: "运维机", kind: "daemon", os: "windows" }], profiles: [] })
    expect(unpaired.statusCode).toBe(400)
    expect(unpaired.json()).toEqual({ ok: false, error: NEW_HOST })
    expect(w.bytes(w.workspaceFile)).toBe(before)
    const ok = await w.put(admin, URL_WORKSPACE, {
      revision,
      hosts: [strip(w.hosts[0]!), strip(w.hosts[1]!), strip(adminHost)],
      profiles: [strip(w.profiles[0]!), strip(w.profiles[1]!), { id: "admin-helper", name: "管理员助手", preset: "deepseek", hostId: "pc-admin", cwd: windowsFixturePath(w.configDir) }],
    })
    expect(ok.statusCode).toBe(200)
    const disk = JSON.parse(w.bytes(w.workspaceFile))
    expect(disk.hosts.find((host: { id: string }) => host.id === "pc-a").ownerId).toBe(w.memberId)
    expect(disk.profiles.find((profile: { id: string }) => profile.id === "admin-helper").ownerId).toBe(1)
  })

  it("仅 Bearer 保存时新助手归到初始管理员名下，不能新增电脑", async () => {
    const w = await setup()
    const adminHost = { id: "pc-admin", ownerId: 1, name: "管理员电脑", kind: "daemon" as const, os: "windows" as const }
    w.seed({ hosts: [...w.hosts, adminHost] })
    const headers = { authorization: `Bearer ${TOKEN}` }
    const revision = (await w.get("", headers)).json().revision
    const unpaired = await w.app.inject({
      method: "PUT", url: URL_WORKSPACE, headers,
      payload: { revision, hosts: [{ id: "ops", name: "运维机", kind: "daemon", os: "windows" }], profiles: [] },
    })
    expect(unpaired.statusCode).toBe(400)
    expect(unpaired.json<{ error: string }>().error).toBe(NEW_HOST)
    const created = await w.app.inject({
      method: "PUT", url: URL_WORKSPACE, headers,
      payload: {
        revision,
        hosts: [strip(w.hosts[0]!), strip(w.hosts[1]!), strip(adminHost)],
        profiles: [strip(w.profiles[0]!), strip(w.profiles[1]!), { id: "admin-helper", name: "管理员助手", preset: "zcode", hostId: "pc-admin", cwd: windowsFixturePath(w.configDir) }],
      },
    })
    expect(created.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.find((profile: { id: string }) => profile.id === "admin-helper").ownerId).toBe(1)
  })

  it("版本冲突、旧版本文件与非法内容都拒绝，文件字节不变", async () => {
    const w = await setup()
    w.seed()
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.member)).json().revision
    expect((await w.put(w.member, URL_WORKSPACE, { revision: "stale", hosts: [], profiles: [] })).statusCode).toBe(409)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [{ id: "x", name: "坏主机", kind: "wsl", os: "windows" }], profiles: [] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [], profiles: [{ ...strip(w.profiles[0]!), command: "sh" }] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [{ ...strip(w.hosts[0]!), os: "linux" }], profiles: [strip(w.profiles[0]!)] })).statusCode).toBe(400)
    expect((await w.put(w.member, URL_WORKSPACE, { revision, hosts: [], profiles: [{ ...strip(w.profiles[0]!), cwd: "relative/path" }] })).statusCode).toBe(400)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    writeFileSync(w.workspaceFile, JSON.stringify({ version: 2, hosts: [], profiles: [] }), "utf8")
    expect((await w.get(w.member)).json()).toMatchObject({ status: "invalid" })
    expect((await w.put(w.member, URL_WORKSPACE, { revision: "invalid", hosts: [], profiles: [] })).json().error).toContain("迁移")
  })

  it("默认电脑标记由服务端保留：客户端提交的值被忽略，已保存的默认电脑不会被整份保存清掉", async () => {
    const w = await setup()
    w.seed({ hosts: [{ ...w.hosts[0]!, default: true }, w.hosts[1]!] })
    const view = await w.get(w.member)
    expect(view.json().hosts).toEqual([expect.objectContaining({ id: "pc-a", default: true })])
    // 客户端显式提交 default: false（或干脆不带）都不会改掉存储值。
    const kept = await w.put(w.member, URL_WORKSPACE, { revision: view.json().revision, hosts: [{ ...strip(w.hosts[0]!), default: false }], profiles: [strip(w.profiles[0]!)] })
    expect(kept.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).hosts.find((host: { id: string }) => host.id === "pc-a").default).toBe(true)
    // 反过来：存储里没有默认标记时，客户端提交 default: true 也不会被写进去（只能经 /default 接口改）。
    w.seed({ hosts: [w.hosts[0]!, w.hosts[1]!] })
    const raised = await w.put(w.member, URL_WORKSPACE, {
      revision: (await w.get(w.member)).json().revision, hosts: [{ ...strip(w.hosts[0]!), default: true }], profiles: [strip(w.profiles[0]!)],
    })
    expect(raised.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).hosts.find((host: { id: string }) => host.id === "pc-a")).not.toHaveProperty("default")
    expect(raised.json()).toMatchObject({ ok: true })
  })

  it("删除电脑后它的节点登记与在线连接一并清理（连接以未授权关闭）", async () => {
    const w = await setup({ daemon: true })
    w.seed()
    const { fake } = await w.pair("pc-a", w.memberId, { computerName: "MEMBER-PC" })
    const nodeId = fake.welcome!.nodeId
    expect(w.daemon!.service.nodes.byHost("pc-a")).toBeDefined()
    const removed = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [], profiles: [] })
    expect(removed.statusCode).toBe(200)
    expect(w.daemon!.service.nodes.byHost("pc-a")).toBeUndefined()
    expect(w.daemon!.service.hub!.isOnline(nodeId)).toBe(false)
    expect((await fake.waitClosed()).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    // 节点登记已经不存在：再次按这台电脑查询状态时如实标成「已撤销」，而不是给出陈旧的在线状态。
    expect(w.daemon!.service.nodeViews([w.hosts[0]!])).toEqual({
      "pc-a": { state: "revoked", lastSeenAt: null, daemonVersion: null, computerName: null, os: null, update: null, upgrade: null },
    })
    expect(Object.keys((await w.get(w.member)).json().nodes)).toEqual([])
  })
})

describe("WeLink 凭据与助手配置的原子保存", () => {
  const patch = () => ({ name: "带凭据的助手", preset: "zcode", hostId: "pc-a", cwd: "" })

  it("新建并更新：路径补 ID 与归属，配置与密文一起落盘，响应和审计里没有 AK/SK", async () => {
    const w = await setup()
    w.seed()
    const body = { ...patch(), cwd: windowsFixturePath(w.configDir) }
    const initial = (await w.get(w.member)).json()
    const shared = await w.put(w.member, URL_SHARE("helper"), { revision: initial.revision, shared: true })
    expect(shared.statusCode).toBe(200)
    const revision = shared.json().revision
    const created = await w.put(w.member, identityUrl("helper"), { revision, profile: body, ak: AK, sk: SK })
    expect(created.statusCode).toBe(200)
    expect(created.json()).toMatchObject({ ok: true, revision: expect.any(String), profile: { id: "helper", ownerId: w.memberId, welinkConfigured: true } })
    const disk = JSON.parse(w.bytes(w.workspaceFile))
    expect(disk.profiles.find((p: { id: string }) => p.id === "helper")).toEqual({ id: "helper", ownerId: w.memberId, name: "带凭据的助手", preset: "zcode", hostId: "pc-a", cwd: windowsFixturePath(w.configDir), shared: true })
    expect(JSON.parse(w.bytes(w.secretsFile)).records.helper.ownerId).toBe(w.memberId)
    const view = await w.get(w.member)
    expect(view.json().profiles[0].welinkConfigured).toBe(true)
    expect(view.json().revision).toBe(created.json().revision)
    // 更新：凭据整条替换，仍然只有一份记录。
    const updated = await w.put(w.member, identityUrl("helper"), { revision: view.json().revision, profile: { ...body, name: "新名字" }, ak: `${AK}-v2`, sk: `${SK}-v2` })
    expect(updated.statusCode).toBe(200)
    expect(Object.keys(JSON.parse(w.bytes(w.secretsFile)).records)).toEqual(["helper"])
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.find((p: { id: string }) => p.id === "helper").name).toBe("新名字")
    for (const text of [JSON.stringify(created.json()), JSON.stringify(view.json()), w.bytes(w.secretsFile), readAdminAudit(path.dirname(w.configDir)).map((record) => JSON.stringify(record)).join("\n")]) {
      expect(text).not.toContain(SK)
      expect(text).not.toContain(`${SK}-v2`)
    }
    expect(readdirSync(w.configDir).filter((name) => name.endsWith(".tmp") || name.includes("journal"))).toEqual([])
  })

  it("凭据或配置校验不通过：两个文件都不变", async () => {
    const w = await setup()
    w.seed()
    const before = w.bytes(w.workspaceFile)
    const body = { ...patch(), cwd: windowsFixturePath(w.configDir) }
    const revision = (await w.get(w.member)).json().revision
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: body, ak: AK, sk: "" })).statusCode).toBe(400)
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: { ...body, preset: "claude" }, ak: AK, sk: SK })).statusCode).toBe(400)
    // 助手必须与主机同归属：成员不能把助手挂到他人电脑上。
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: { ...body, hostId: "pc-b" }, ak: AK, sk: SK })).statusCode).toBe(400)
    // 他人名下的助手 ID 与不存在的助手回同一个 404、同一句话；带 ID 的请求体不接受。
    const foreign = await w.put(w.member, identityUrl("other-helper"), { revision, profile: body, ak: AK, sk: SK })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
    expect((await w.put(w.member, identityUrl("brand-new"), { revision, profile: { ...body, id: "spoof" }, ak: AK, sk: SK })).statusCode).toBe(400)
    expect((await w.put(w.member, identityUrl("brand-new"), { revision: "stale", profile: body, ak: AK, sk: SK })).statusCode).toBe(409)
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(existsSync(w.secretsFile)).toBe(false)
  })

  it("密文文件损坏时整体拒绝：助手配置不被单独写入", async () => {
    const w = await setup()
    w.seed()
    const before = w.bytes(w.workspaceFile)
    writeFileSync(w.secretsFile, "{ broken", "utf8")
    const secretsBefore = w.bytes(w.secretsFile)
    const revision = (await w.get(w.member)).json().revision
    const response = await w.put(w.member, identityUrl("helper"), { revision, profile: { ...patch(), cwd: windowsFixturePath(w.configDir) }, ak: AK, sk: SK })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ ok: false })
    expect(w.bytes(w.workspaceFile)).toBe(before)
    expect(w.bytes(w.secretsFile)).toBe(secretsBefore)
  })

  it("删除助手时同一事务清掉它的密文；密文写不了时删除整体拒绝", async () => {
    const w = await setup()
    w.seed()
    const view = await w.get(w.member)
    await w.put(w.member, identityUrl("helper"), { revision: view.json().revision, profile: { ...patch(), cwd: windowsFixturePath(w.configDir) }, ak: AK, sk: SK })
    expect(Object.keys(JSON.parse(w.bytes(w.secretsFile)).records)).toEqual(["helper"])
    const removed = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [] })
    expect(removed.statusCode).toBe(200)
    expect(JSON.parse(w.bytes(w.workspaceFile)).profiles.map((p: { id: string }) => p.id)).toEqual(["other-helper"])
    expect(existsSync(w.secretsFile)).toBe(false)

    await w.put(w.member, identityUrl("helper"), { revision: (await w.get(w.member)).json().revision, profile: { ...patch(), cwd: windowsFixturePath(w.configDir) }, ak: AK, sk: SK })
    const before = w.bytes(w.workspaceFile)
    rmSync(w.secretsFile)
    mkdirSync(w.secretsFile)
    mkdirSync(path.join(w.secretsFile, "keep"))
    const blocked = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [] })
    expect(blocked.statusCode).toBeGreaterThanOrEqual(409)
    expect(w.bytes(w.workspaceFile)).toBe(before)
  })

  it("仍被共享角色绑定的助手不能删除", async () => {
    const w = await setup()
    w.seed()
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
  it("密文文件损坏：读取视图如实标记 unavailable（welinkConfigured 全为 null），凭据保存与删除助手被拒绝", async () => {
    const w = await setup()
    w.seed()
    writeFileSync(w.secretsFile, "{ broken", "utf8")
    const member = await w.get(w.member)
    expect(member.json()).toMatchObject({ ok: true, secretsStatus: "unavailable", profiles: [{ welinkConfigured: null }] })
    expect((await w.get(w.other)).json()).toMatchObject({ secretsStatus: "unavailable", profiles: [{ welinkConfigured: null }] })
    const before = w.bytes(w.workspaceFile)
    const denied = await w.put(w.member, identityUrl("helper"), { revision: member.json().revision, profile: { ...{ name: "带凭据的助手", preset: "zcode", hostId: "pc-a" }, cwd: windowsFixturePath(w.configDir) }, ak: AK, sk: SK })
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
      revision: member.json().revision, hosts: [strip(w.hosts[0]!)], profiles: [{ id: "helper", name: "改名", preset: "zcode", hostId: "pc-a", cwd: windowsFixturePath(w.configDir) }],
    })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json()).toMatchObject({ ok: true, secretsStatus: "unavailable" })
  })

  it("主密钥文件读不了：503 单独成码，提示检查服务账号，不建议移走密文或重新生成密钥", async () => {
    const w = await setup()
    w.seed()
    const before = w.bytes(w.workspaceFile)
    const revision = (await w.get(w.member)).json().revision
    const previous = process.env.SMBOT_ACP_MASTER_KEY
    delete process.env.SMBOT_ACP_MASTER_KEY
    // 配置目录里的密钥文件位置被目录占住：读取失败但不是“不存在”。
    mkdirSync(path.join(w.configDir, ACP_SECRETS_KEY_FILE))
    try {
      const response = await w.put(w.member, identityUrl("helper"), { revision, profile: { name: "带凭据的助手", preset: "zcode", hostId: "pc-a", cwd: windowsFixturePath(w.configDir) }, ak: AK, sk: SK })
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
    const wide = (index: number) => `C:\\srv\\p${index}\\` + "d".repeat(4000)
    const foreignHosts = Array.from({ length: 50 }, (_, index) => ({ id: `bulk-${index}`, ownerId: w.otherId, name: `批量电脑 ${index}`, kind: "daemon" as const, os: "windows" as const }))
    const foreignProfiles = foreignHosts.map((host, index) => ({ id: `bulk-helper-${index}`, ownerId: w.otherId, name: `批量助手 ${index}`, preset: "zcode" as const, hostId: host.id, cwd: wide(index) }))
    w.seed({ hosts: [...w.hosts, ...foreignHosts], profiles: [...w.profiles, ...foreignProfiles] })
    const size = (data: WorkspaceData) => Buffer.byteLength(serializeWorkspace(data), "utf8")
    // 磁盘现状仍在上限内；成员自己提交的那一份也不大，但合并后的整体会超限。
    expect(size({ version: 3, hosts: [...w.hosts, ...foreignHosts], profiles: [...w.profiles, ...foreignProfiles] })).toBeLessThan(WORKSPACE_MAX_BYTES)
    const mine = Array.from({ length: 16 }, (_, index) => ({ id: `mine-${index}`, name: `我的助手 ${index}`, preset: "zcode", hostId: "pc-a", cwd: wide(100 + index) }))
    expect(size({ version: 3, hosts: [...w.hosts, ...foreignHosts], profiles: [...w.profiles, ...foreignProfiles, ...mine] as WorkspaceData["profiles"] })).toBeGreaterThan(WORKSPACE_MAX_BYTES)
    const before = w.bytes(w.workspaceFile)
    const response = await w.put(w.member, URL_WORKSPACE, { revision: (await w.get(w.member)).json().revision, hosts: [strip(w.hosts[0]!)], profiles: [...mine, strip(w.profiles[0]!)] })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ ok: false, code: "acp_workspace_too_large" })
    expect(w.bytes(w.workspaceFile)).toBe(before)
  })
})

describe("连接测试", () => {
  const currentRevision = async (w: World) => (await w.get(w.member)).json().revision

  it("未接 Daemon 时无法启动 Agent；只能测试自己名下的助手", async () => {
    const w = await setup()
    w.seed()
    const revision = await currentRevision(w)
    expect((await w.post("", URL_TEST, { agentId: "helper" })).statusCode).toBe(401)
    const denied = await w.post(w.member, URL_TEST, { revision, agentId: "helper" })
    expect(denied.statusCode).toBe(400)
    expect(denied.json()).toEqual({ ok: false, error: SPAWN_FAILED })
  })

  it("他人助手与不存在的助手回同一个 404、同一句话；版本过期 409", async () => {
    const w = await setup()
    w.seed()
    const revision = await currentRevision(w)
    const foreign = await w.post(w.member, URL_TEST, { revision, agentId: "other-helper" })
    const missing = await w.post(w.member, URL_TEST, { revision, agentId: "missing" })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: NO_AGENT }])
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
    expect((await w.post(w.member, URL_TEST, { revision: "stale", agentId: "helper" })).statusCode).toBe(409)
    // 非法请求体：多带字段或 ID 语法不符一律 400。
    expect((await w.post(w.member, URL_TEST, { revision, agentId: "helper", extra: 1 })).statusCode).toBe(400)
    expect((await w.post(w.member, URL_TEST, { revision, agentId: "Helper" })).statusCode).toBe(400)
  })

  it("电脑离线时以 acp_host_offline 失败，页面得到固定中文提示", async () => {
    const w = await setup({ daemon: true })
    w.seed()
    // 配对后立即断开：节点登记还在，但连接已不在线。
    const { fake } = await w.pair("pc-a", w.memberId, { computerName: "MEMBER-PC" })
    const nodeId = fake.welcome!.nodeId
    fake.close()
    await waitUntil(() => !w.daemon!.service.hub!.isOnline(nodeId))
    const agent = w.registry.catalog().agents.get("helper")!
    let thrown: unknown = null
    try {
      w.registry.open(agent)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ code: ACP_ERROR.HOST_OFFLINE })
    const response = await w.post(w.member, URL_TEST, { revision: await currentRevision(w), agentId: "helper" })
    expect(response.statusCode).toBe(502)
    expect(response.json()).toEqual({ ok: false, error: HOST_OFFLINE })
  })

  it("目标电脑满载时连接测试返回 429，释放后可以重试", async () => {
    const w = await setup({ daemon: true })
    w.seed()
    const { fake } = await w.pair("pc-a", w.memberId, { streamMode: "hold" })
    const agent = w.registry.catalog().agents.get("helper")!
    const connections = Array.from({ length: DAEMON_MAX_STREAMS }, () => w.registry.open(agent)!)
    try {
      const body = { revision: await currentRevision(w), agentId: "helper" }
      const busy = await w.post(w.member, URL_TEST, body)
      expect(busy.statusCode).toBe(429)
      expect(busy.json().error).toContain("电脑正忙")
      connections[0]!.close()
      await waitUntil(() => !w.daemon!.service.hub!.isFull(fake.welcome!.nodeId))
      const next = w.registry.open(agent)!
      expect(next.alive).toBe(true)
      next.close()
    } finally { for (const connection of connections) connection.close() }
  })

  it("未声明隔离能力的旧 Daemon 不得写入 DeepSeek 默认模型", async () => {
    const w = await setup({ daemon: true })
    w.seed()
    await w.pair("pc-b", w.otherId, { computerName: "OTHER-PC" })
    const agent = w.registry.catalog().agents.get("other-helper")!
    expect(() => w.registry.open({ ...agent, profile: { ...agent.profile, model: "flash" } }))
      .toThrow(ACP_ERROR.SELECTION_UNSUPPORTED)
  })

  it("电脑在线时经 Daemon 启动 agent 并完成 ACP 握手", { timeout: 30_000 }, async () => {
    const w = await setup({ daemon: true })
    w.seed()
    await w.pair("pc-a", w.memberId, { computerName: "MEMBER-PC" })
    const response = await w.post(w.member, URL_TEST, { revision: await currentRevision(w), agentId: "helper" })
    expect(response.statusCode).toBe(200)
    // 缺省假 agent 不声明任何模型：握手成功后返回空清单，不抛错。
    expect(response.json()).toEqual({ ok: true, models: [] })
  })
})
