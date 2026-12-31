/**
 * Daemon 电脑管理接口验收：配对码与安装命令、配对进度、撤销连接、默认电脑、发起升级与安装包下载。
 *
 * 后台请求全部经进程内注入完成；Daemon 接入在 127.0.0.1 的空闲端口上真实监听，由 FakeDaemon
 * 经回环 WebSocket 配对并保持在线。/api/daemon/download 是公开路由，按真实字节校验 SHA-256。
 * 不触网、不调用 PowerShell；运行目录、工作区、节点登记与审计都在临时目录里。
 */
import { createHash } from "node:crypto"
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { hostSamples, OperationsHistory } from "../src/operations-history.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { MEMBER_ROUTE_TEMPLATES, routeAccessKind } from "../src/admin/platform-users.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { DAEMON_CLOSE } from "../src/agent/acp/daemon-protocol.js"
import { DAEMON_EXE_NAME } from "../src/agent/acp/daemon-release.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { serializeWorkspace, type WorkspaceData } from "../src/agent/acp/workspace.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { startDaemonHarness, type DaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon, type FakeDaemonOptions } from "./fixtures/fake-daemon.js"

const TOKEN = "synthetic-daemon-token"
const NO_HOST = "电脑不存在或无权访问"
const CHANGED = "主机或助手登记已变化，请刷新后重试"
const OFFLINE_HOST = "这台电脑未连接，请确认 Daemon 正在运行"
const DOWNLOAD_UNAVAILABLE = "Daemon 安装包不可用，请联系平台部署负责人"
const PAIRING_BUSY = "待配对请求过多，请稍后再试"

interface World {
  app: FastifyInstance
  baseDir: string
  configDir: string
  daemon: DaemonHarness | null
  registry: AcpRegistry
  clock: { at: Date }
  admin: string
  member: string
  memberId: number
  hosts: WorkspaceData["hosts"]
  seed: (data?: Partial<WorkspaceData>) => void
  revision: () => string
  post: (auth: string | Record<string, string>, url: string, payload: unknown) => Promise<{ statusCode: number; json: <T = any>() => T }>
  get: (auth: string | Record<string, string>, url: string) => Promise<{ statusCode: number; json: <T = any>() => T; headers: Record<string, string>; rawPayload: Buffer }>
  /** 用配对码把 FakeDaemon 接上（模拟目标机执行安装命令）。 */
  connect: (pairCode: string, options?: Partial<FakeDaemonOptions>) => Promise<FakeDaemon>
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[]; daemons: FakeDaemon[]; harnesses: DaemonHarness[] }> = []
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

async function setup(options: { proxy?: boolean; history?: OperationsHistory; daemon?: boolean; release?: { version: string; bytes: Buffer } | null; withoutAuth?: boolean } = {}): Promise<World> {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-daemon-admin-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  const clock = { at: new Date() }
  const harness = options.daemon === false ? null : await startDaemonHarness({
    ...(options.proxy ? { proxy: { peer: "127.0.0.1", host: "site.example", origin: "https://site.example" } } : {}),
    configDir, now: () => clock.at, ...(options.release === undefined ? {} : { release: options.release }),
  })
  const registry = harness?.registry ?? new AcpRegistry(configDir)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  const created = auth.createPlatformUser({ username: "a00003001", name: "成员一", email: "a00003001@example.com" })
  if (!created.ok) throw new Error("无法创建测试账号")
  expect(auth.changePassword(created.user.id, created.initialPassword, "synthetic-member-pass")).toBe("ok")
  const app = Fastify()
  const entry = { baseDir, apps: [app], daemons: [] as FakeDaemon[], harnesses: harness ? [harness] : [] }
  fixtures.push(entry)
  await registerAdminRoutes(app, {
    history: options.history,
    baseDir, loader, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    accessPolicy: () => loader.accessPolicy(),
    // withoutAuth：只有全局 Bearer 可用，没有账号身份，创建资源时无法确定归属。
    ...(options.withoutAuth ? {} : { auth }),
    ...(harness ? { acpDaemon: harness.service } : {}),
  })
  const hosts: WorkspaceData["hosts"] = [
    { id: "pc-a", ownerId: created.user.id, name: "成员电脑一", kind: "daemon", os: "windows" },
    { id: "pc-a2", ownerId: created.user.id, name: "成员电脑二", kind: "daemon", os: "windows" },
    { id: "pc-b", ownerId: 1, name: "管理员电脑", kind: "daemon", os: "windows", default: true },
  ]
  const workspaceFile = path.join(configDir, "acp-workspace.json")
  const seed = (data: Partial<WorkspaceData> = {}) => {
    writeFileSync(workspaceFile, serializeWorkspace({
      version: 3, hosts: data.hosts ?? hosts, profiles: data.profiles ?? [],
      ...(data.offlineAgentIds ? { offlineAgentIds: data.offlineAgentIds } : {}),
    }), "utf8")
  }
  seed()
  const inject = async (method: "GET" | "POST", auth: string | Record<string, string>, url: string, payload?: unknown) => {
    const headers = typeof auth === "string" ? { cookie: auth } : auth
    const request: InjectOptions = { method, url, headers, ...(payload === undefined ? {} : { payload: payload as InjectOptions["payload"] }) }
    const response = await app.inject(request)
    return { statusCode: response.statusCode, json: <T = any>() => response.json<T>(), headers: response.headers as Record<string, string>, rawPayload: response.rawPayload }
  }
  return {
    app, baseDir, configDir, daemon: harness, registry, clock, hosts, seed,
    memberId: created.user.id,
    admin: `${SESSION_COOKIE}=${auth.createSession(1).token}`,
    member: `${SESSION_COOKIE}=${auth.createSession(created.user.id).token}`,
    revision: () => registry.workspace.read().revision,
    post: (auth, url, payload) => inject("POST", auth, url, payload),
    get: (auth, url) => inject("GET", auth, url),
    connect: async (pairCode, options = {}) => {
      const fake = await FakeDaemon.connect({ url: harness!.url, pairCode, ...options })
      entry.daemons.push(fake)
      await fake.waitFor((frame) => frame.t === "welcome")
      return fake
    },
  }
}

const pairingUrl = "/api/admin/acp/hosts/pairing"
const statusUrl = (code: string) => `/api/admin/acp/pairing/${code}`
const revokeUrl = (hostId: string) => `/api/admin/acp/hosts/${hostId}/revoke`
const defaultUrl = (hostId: string) => `/api/admin/acp/hosts/${hostId}/default`
const upgradeUrl = (hostId: string) => `/api/admin/acp/hosts/${hostId}/upgrade`

/** 失败响应统一是 { ok:false, error:<中文>, code? }：文案面向人，code 才是机器码。 */
function expectFailure(body: { ok: boolean; error: string; code?: unknown }): void {
  expect(body.ok).toBe(false)
  expect(typeof body.error).toBe("string")
  expect(body.error).toMatch(/[\u4e00-\u9fa5]/)
  if (body.code !== undefined) expect(typeof body.code).toBe("string")
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待条件超时")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe("配对", () => {
  it("管理员为新电脑生成配对码：响应形状、安装命令与配对成功后的主机落盘", async () => {
    const w = await setup()
    const response = await w.post(w.admin, pairingUrl, { name: "管理员的新电脑" })
    expect(response.statusCode).toBe(200)
    const view = response.json()
    expect(view).toMatchObject({
      ok: true,
      pairingCode: expect.stringMatching(/^[A-Z2-9]{6}-[A-Z2-9]{6}$/),
      expiresAt: w.clock.at.getTime() + 15 * 60_000,
      hostId: expect.stringMatching(/^h[0-9a-f]{12}$/),
      serverUrl: w.daemon!.url.replace(/\/api\/daemon\/ws$/, ""),
      pin: null,
      releaseVersion: "0.1.0",
    })
    // 安装命令整条由服务层拼好：下载来源、公开下载路径、大写 SHA-256、接入地址与配对码。
    expect(view.installCommand).toContain("http://127.0.0.1:3111/api/daemon/download")
    expect(view.installCommand).toContain(`-ne '${w.daemon!.release!.sha256.toUpperCase()}'`)
    expect(view.installCommand).toContain(`--server '${view.serverUrl}'`)
    expect(view.installCommand).toContain(`--pair '${view.pairingCode}'`)
    // 明文回环监听没有证书，命令里不带 --pin。
    expect(view.installCommand).not.toContain("--pin")
    // 生成配对码本身不改工作区：电脑要等 Daemon 真的连上才登记。
    expect(JSON.parse(readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8")).hosts).toHaveLength(w.hosts.length)
    expect(w.registry.workspace.read().hosts.some((host) => host.id === view.hostId)).toBe(false)

    await w.connect(view.pairingCode, { computerName: "ADMIN-PC", daemonVersion: "0.1.0" })
    await waitUntil(() => w.daemon!.service.pairingStatus(view.pairingCode).state === "paired")
    const saved = JSON.parse(readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8"))
    expect(saved.version).toBe(3)
    expect(saved.hosts.find((host: { id: string }) => host.id === view.hostId)).toEqual({
      id: view.hostId, ownerId: 1, name: "管理员的新电脑", kind: "daemon", os: "windows",
    })
    const audit = readAdminAudit(w.baseDir).filter((record) => record.action === "acp-host-pairing")
    expect(audit.at(-1)).toMatchObject({ allowed: true, scope: "新电脑" })
  })

  it("为成员名下的主机重新配对：归属沿用主机 ownerId，主机记录不被重写", async () => {
    const w = await setup()
    const before = readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8")
    const response = await w.post(w.admin, pairingUrl, { hostId: "pc-a" })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, hostId: "pc-a" })
    await w.connect(response.json().pairingCode, { computerName: "MEMBER-PC" })
    await waitUntil(() => w.daemon!.service.nodes.byHost("pc-a") !== undefined)
    expect(w.daemon!.service.nodes.byHost("pc-a")).toMatchObject({ hostId: "pc-a", ownerId: w.memberId, generation: 1, revoked: false })
    expect(readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8")).toBe(before)
    const audit = readAdminAudit(w.baseDir).filter((record) => record.action === "acp-host-pairing")
    expect(audit.at(-1)).toMatchObject({ allowed: true, scope: "重新配对 pc-a" })
  })

  it("成员不能为他人电脑或未登记的电脑生成配对码，两者回同一个 404 与同一句话", async () => {
    const w = await setup()
    const foreign = await w.post(w.member, pairingUrl, { hostId: "pc-b" })
    const missing = await w.post(w.member, pairingUrl, { hostId: "nope" })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: NO_HOST }])
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
    expect((await w.post("", pairingUrl, { hostId: "pc-a" })).statusCode).toBe(401)
  })

  it("没有账号身份（仅全局 Bearer）时无法确定新电脑的归属：403，不生成配对码", async () => {
    const w = await setup({ withoutAuth: true })
    const response = await w.post({ authorization: `Bearer ${TOKEN}` }, pairingUrl, { name: "无主电脑" })
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ ok: false, error: "无法确定电脑的归属账号，请用管理员账号登录后再试" })
    // 失败请求不留下任何待配对条目，也不写工作区。
    expect(w.registry.workspace.read().hosts).toEqual(w.hosts)
    expect(w.daemon!.service.pairings.get("AAAAAA-AAAAAA")).toBeNull()
    expect(w.daemon!.service.nodes.list()).toHaveLength(0)
  })

  it("待配对请求过多时按 429 拒绝，并给出稳定机器码", async () => {
    const w = await setup()
    for (const name of ["一号机", "二号机", "三号机"]) expect((await w.post(w.admin, pairingUrl, { name })).statusCode).toBe(200)
    const limited = await w.post(w.admin, pairingUrl, { name: "四号机" })
    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toEqual({ ok: false, error: PAIRING_BUSY, code: "daemon_pairing_busy" })
  })

  it("请求体与电脑名称校验：空、超长、带控制字符与多余字段都拒绝", async () => {
    const w = await setup()
    const invalid = [
      [{ name: "" }, "电脑名称不能为空，不能含控制字符，最长 40 个字符"],
      [{ name: "x".repeat(41) }, "电脑名称不能为空，不能含控制字符，最长 40 个字符"],
      [{ name: "坏\u0001名字" }, "电脑名称不能为空，不能含控制字符，最长 40 个字符"],
    ] as const
    for (const [payload, error] of invalid) {
      const response = await w.post(w.admin, pairingUrl, payload)
      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ ok: false, error, code: "invalid_host_name" })
    }
    const extra = await w.post(w.admin, pairingUrl, { name: "正常名字", adminId: 1 })
    expect(extra.statusCode).toBe(400)
    expect(extra.json()).toEqual({ ok: false, error: "请填写电脑名称，或选择要重新配对的电脑" })
  })

  it("平台缺少安装包时配对 503 daemon_release_unavailable；未接 Daemon 时 503 daemon_disabled", async () => {
    const noRelease = await setup({ release: null })
    const missing = await noRelease.post(noRelease.admin, pairingUrl, { name: "新电脑" })
    expect(missing.statusCode).toBe(503)
    expect(missing.json()).toEqual({
      ok: false, error: "平台缺少 Daemon 安装包，需由平台部署负责人先构建安装包", code: "daemon_release_unavailable",
    })
    const disabled = await setup({ daemon: false })
    const off = await disabled.post(disabled.admin, pairingUrl, { name: "新电脑" })
    expect(off.statusCode).toBe(503)
    expect(off.json()).toEqual({ ok: false, error: "平台尚未开通电脑接入，请联系平台部署负责人" })
    expectFailure(off.json())
  })
})

describe("配对进度", () => {
  it("pending → paired；格式不对或未使用过的码一律 unknown", async () => {
    const w = await setup()
    const created = await w.post(w.admin, pairingUrl, { name: "我的电脑" })
    const pending = await w.get(w.member, statusUrl(created.json().pairingCode))
    expect(pending.statusCode).toBe(200)
    expect(pending.json()).toEqual({ ok: true, state: "pending", hostId: created.json().hostId, expiresAt: created.json().expiresAt })
    await w.connect(created.json().pairingCode, { computerName: "MY-PC" })
    await waitUntil(() => w.daemon!.service.pairingStatus(created.json().pairingCode).state === "paired")
    expect((await w.get(w.admin, statusUrl(created.json().pairingCode))).json()).toEqual({
      ok: true, state: "paired", hostId: created.json().hostId, expiresAt: created.json().expiresAt,
    })
    for (const code of ["abc", "aaaaaa-aaaaaa", "AAAAAA-AAAAAA"]) {
      expect((await w.get(w.admin, statusUrl(code))).json()).toEqual({ ok: true, state: "unknown", hostId: null, expiresAt: 0 })
    }
  })

  it("超过有效期后为 expired；未接 Daemon 时一律 unknown；未登录不返回状态", async () => {
    const w = await setup()
    const created = await w.post(w.admin, pairingUrl, { name: "我的电脑" })
    // 有效期 15 分钟：过期后的一小段窗口内仍能查到 expired（之后条目被清理成 unknown）。
    w.clock.at = new Date(w.clock.at.getTime() + 15.5 * 60_000)
    expect((await w.get(w.admin, statusUrl(created.json().pairingCode))).json()).toEqual({
      ok: true, state: "expired", hostId: created.json().hostId, expiresAt: created.json().expiresAt,
    })
    // 过期条目不能再被占用。
    expect(w.daemon!.service.pairings.claim(created.json().pairingCode)).toBeNull()

    const disabled = await setup({ daemon: false })
    expect((await disabled.get(disabled.admin, statusUrl("AAAAAA-AAAAAA"))).json()).toEqual({ ok: true, state: "unknown", hostId: null, expiresAt: 0 })
    // 配对码接口本身对未登录请求不返回任何状态：先由全局授权拒绝。
    const anonymous = await w.get("", statusUrl(created.json().pairingCode))
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.json()).toEqual({ ok: false, error: "请先登录", code: "login_required" })
  })
})

describe("撤销连接", () => {
  it("缺 revision 400、revision 过期 409；成功后节点撤销、在线连接以未授权关闭", async () => {
    const w = await setup()
    const pairing = await w.post(w.admin, pairingUrl, { hostId: "pc-a" })
    const fake = await w.connect(pairing.json().pairingCode, { computerName: "MEMBER-PC" })
    const nodeId = fake.welcome!.nodeId
    expect((await w.post(w.member, revokeUrl("pc-a"), {})).statusCode).toBe(400)
    const stale = await w.post(w.member, revokeUrl("pc-a"), { revision: "stale" })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toEqual({ ok: false, error: CHANGED })
    const revision = w.revision()
    const revoked = await w.post(w.member, revokeUrl("pc-a"), { revision })
    expect(revoked.statusCode).toBe(200)
    expect(revoked.json()).toMatchObject({ ok: true, revision, nodes: { "pc-a": { state: "revoked" } } })
    // 断开时登记最近在线时间；之后即使被撤销，页面也能说清最后一次看到这台电脑是什么时候。
    expect(revoked.json().nodes["pc-a"]).toEqual({
      state: "revoked", lastSeenAt: w.clock.at.getTime(), daemonVersion: null, computerName: null, os: null, update: null, upgrade: null,
    })
    expect(w.daemon!.service.nodes.byHost("pc-a")).toMatchObject({ revoked: true, generation: 2 })
    expect(w.daemon!.service.hub!.isOnline(nodeId)).toBe(false)
    expect((await fake.waitClosed()).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    const audit = readAdminAudit(w.baseDir).filter((record) => record.action === "acp-host-revoke")
    expect(audit.filter((record) => record.allowed).at(-1)).toMatchObject({ scope: "电脑 pc-a" })
    expect(audit.filter((record) => !record.allowed).map((record) => record.scope).sort()).toEqual(["撤销失败 400", "撤销失败 409"])
  })

  it("成员不能撤销他人或不存在的电脑：两者回同一个 404 与同一句话", async () => {
    const w = await setup()
    const foreign = await w.post(w.member, revokeUrl("pc-b"), { revision: w.revision() })
    const missing = await w.post(w.member, revokeUrl("nope"), { revision: w.revision() })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: NO_HOST }])
    expect([missing.statusCode, missing.json()]).toEqual([foreign.statusCode, foreign.json()])
  })
})

it("自动升级仅允许管理自己的电脑，保留并发保存校验", async () => {
  const w = await setup()
  const revision = w.revision()
  const url = "/api/admin/acp/hosts/pc-a/autoUpgrade"
  expect((await w.post(w.member, url.replace("pc-a", "pc-b"), { revision, value: false })).statusCode).toBe(404)
  expect((await w.post(w.member, url, { revision, value: "false" })).statusCode).toBe(400)
  const result = await w.post(w.member, url, { revision, value: false })
  expect(result.json().hosts).toContainEqual(expect.objectContaining({ id: "pc-a", autoUpgrade: false }))
  expect((await w.post(w.member, url, { revision, value: true })).statusCode).toBe(409)
  const enabled = await w.post(w.member, url, { revision: w.revision(), value: true })
  expect(enabled.json().hosts.find((h: { id: string }) => h.id === "pc-a")).not.toHaveProperty("autoUpgrade")
})

describe("默认电脑", () => {
  it("设置与取消：每人至多一台，他人名下的默认电脑不受影响", async () => {
    const w = await setup()
    const first = await w.post(w.member, defaultUrl("pc-a"), { revision: w.revision(), value: true })
    expect(first.statusCode).toBe(200)
    expect(first.json()).toMatchObject({ ok: true, revision: expect.any(String) })
    expect(first.json().hosts).toEqual([
      expect.objectContaining({ id: "pc-a", default: true }),
      expect.objectContaining({ id: "pc-a2" }),
    ])
    // 设置第二台会把同一用户的默认标记搬过去，而不是并存成两台默认电脑。
    const second = await w.post(w.member, defaultUrl("pc-a2"), { revision: first.json().revision, value: true })
    expect(second.statusCode).toBe(200)
    const disk = JSON.parse(readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8"))
    expect(disk.hosts.find((host: { id: string }) => host.id === "pc-a")).not.toHaveProperty("default")
    expect(disk.hosts.find((host: { id: string }) => host.id === "pc-a2").default).toBe(true)
    // 管理员名下的默认电脑保留。
    expect(disk.hosts.find((host: { id: string }) => host.id === "pc-b").default).toBe(true)
    // 取消：键被整条移除，不留 default: undefined。
    const cleared = await w.post(w.member, defaultUrl("pc-a2"), { revision: second.json().revision, value: false })
    expect(cleared.statusCode).toBe(200)
    const clearedDisk = JSON.parse(readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8"))
    expect(clearedDisk.hosts.find((host: { id: string }) => host.id === "pc-a2")).not.toHaveProperty("default")
    expect(clearedDisk.hosts.find((host: { id: string }) => host.id === "pc-b").default).toBe(true)
    expect(readAdminAudit(w.baseDir).filter((record) => record.action === "acp-host-default").map((record) => record.scope)).toEqual([
      "电脑 pc-a 设为默认", "电脑 pc-a2 设为默认", "电脑 pc-a2 取消默认",
    ])
  })

  it("缺参数 400、revision 过期 409、他人电脑 404，磁盘不变", async () => {
    const w = await setup()
    const before = readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8")
    expect((await w.post(w.member, defaultUrl("pc-a"), { revision: w.revision() })).statusCode).toBe(400)
    expect((await w.post(w.member, defaultUrl("pc-a"), { revision: w.revision(), value: "yes" })).statusCode).toBe(400)
    const stale = await w.post(w.member, defaultUrl("pc-a"), { revision: "stale", value: true })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toEqual({ ok: false, error: "助手或主机配置已更新，请核对最新配置后重试", code: "acp_workspace_changed" })
    const foreign = await w.post(w.member, defaultUrl("pc-b"), { revision: w.revision(), value: true })
    expect(foreign.statusCode).toBe(404)
    expect(foreign.json()).toEqual({ ok: false, error: NO_HOST })
    expect(readFileSync(path.join(w.configDir, "acp-workspace.json"), "utf8")).toBe(before)
  })
})

describe("发起升级", () => {
  it("在线电脑：返回 ok:true 并真的下发 update.offer，节点状态如实反映进度", async () => {
    const w = await setup()
    const pairing = await w.post(w.admin, pairingUrl, { hostId: "pc-a" })
    const fake = await w.connect(pairing.json().pairingCode, { computerName: "MEMBER-PC", daemonVersion: "0.0.9" })
    const response = await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true })
    const offer = await fake.waitFor((frame) => frame.t === "update.offer")
    expect(offer).toMatchObject({ version: "0.1.0", size: w.daemon!.release!.size, sha256: w.daemon!.release!.sha256 })
    const view = w.daemon!.service.nodeViews([w.hosts[0]!])
    expect(view["pc-a"]?.update).toMatchObject({ state: "offering", version: "0.1.0" })
    expect(readAdminAudit(w.baseDir).filter((record) => record.action === "acp-host-upgrade").at(-1)).toMatchObject({ allowed: true, scope: "电脑 pc-a" })
  })

  it("离线、已是最新与 revision 过期分别给出稳定机器码或固定文案", async () => {
    const w = await setup()
    const offline = await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })
    expect(offline.statusCode).toBe(409)
    expect(offline.json()).toEqual({ ok: false, error: "这台电脑未连接，请确认 Daemon 正在运行", code: "daemon_host_offline" })

    // 配对后断开：连接不在了，但节点登记还在。
    const pairing = await w.post(w.admin, pairingUrl, { hostId: "pc-a" })
    const fake = await w.connect(pairing.json().pairingCode, { computerName: "MEMBER-PC", daemonVersion: "0.0.9" })
    const nodeId = fake.welcome!.nodeId
    fake.close()
    await waitUntil(() => !w.daemon!.service.hub!.isOnline(nodeId))
    const disconnected = await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })
    expect(disconnected.statusCode).toBe(409)
    expect(disconnected.json()).toEqual({ ok: false, error: OFFLINE_HOST, code: "daemon_offline" })

    // 重新接上并且版本与平台安装包一致：不再推送升级。
    const again = await w.post(w.admin, pairingUrl, { hostId: "pc-a" })
    await w.connect(again.json().pairingCode, { computerName: "MEMBER-PC", daemonVersion: "0.1.0" })
    const upToDate = await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })
    expect(upToDate.statusCode).toBe(409)
    expect(upToDate.json()).toEqual({ ok: false, error: "这台电脑上的 Daemon 已是最新版本", code: "daemon_up_to_date" })

    const stale = await w.post(w.member, upgradeUrl("pc-a"), { revision: "stale" })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toEqual({ ok: false, error: CHANGED })
    const foreign = await w.post(w.member, upgradeUrl("pc-b"), { revision: w.revision() })
    expect([foreign.statusCode, foreign.json()]).toEqual([404, { ok: false, error: NO_HOST }])
  })

  it("平台缺少安装包时升级 409 daemon_release_unavailable", async () => {
    const w = await setup({ release: null })
    // 没有安装包时无法经管理接口配对：这里直接登记节点，模拟安装包被清掉后的在线电脑。
    const { token } = w.daemon!.service.nodes.create({ ownerId: w.memberId, hostId: "pc-a" })
    const fake = await FakeDaemon.connect({ url: w.daemon!.url, token, computerName: "MEMBER-PC", daemonVersion: "0.0.9" })
    await fake.waitFor((frame) => frame.t === "welcome")
    try {
      const response = await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })
      expect(response.statusCode).toBe(409)
      expect(response.json()).toEqual({
        ok: false, error: "平台缺少 Daemon 安装包，需由平台部署负责人先构建安装包", code: "daemon_release_unavailable",
      })
    } finally {
      fake.close()
    }
  })
})

describe("安装包下载", () => {
  it("公开路由：无需登录，字节与 SHA-256 和安装包一致，下载头正确", async () => {
    const w = await setup()
    const response = await w.get("", "/api/daemon/download")
    expect(response.statusCode).toBe(200)
    expect(response.headers["content-type"]).toBe("application/octet-stream")
    expect(response.headers["content-disposition"]).toBe(`attachment; filename="${DAEMON_EXE_NAME}"`)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.rawPayload.length).toBe(w.daemon!.release!.size)
    expect(createHash("sha256").update(response.rawPayload).digest("hex")).toBe(w.daemon!.release!.sha256)
    // 带不带登录都不影响：这是安装命令里给目标机取文件用的公开地址。
    expect((await w.get(w.member, "/api/daemon/download")).statusCode).toBe(200)
  })

  it("没有安装包时 503，且不返回任何字节", async () => {
    const w = await setup({ release: null })
    const response = await w.get("", "/api/daemon/download")
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ ok: false, error: DOWNLOAD_UNAVAILABLE })
    // 未接 Daemon 的实例同样按不可用处理。
    const disabled = await setup({ daemon: false })
    expect((await disabled.get("", "/api/daemon/download")).statusCode).toBe(503)
  })

  it("同时下载数超过上限时 429，并给出中文说明", async () => {
    const w = await setup()
    const admissions = Array.from({ length: 8 }, () => w.daemon!.service.beginDownload("10.0.0.1"))
    expect(admissions.every((admission) => admission.ok)).toBe(true)
    try {
      const response = await w.get("", "/api/daemon/download")
      expect(response.statusCode).toBe(429)
      expect(response.json().ok).toBe(false)
      expect(response.json().error).toContain("请求过多")
    } finally {
      for (const admission of admissions) if (admission.ok) admission.release()
    }
  })

  it("同一来源一分钟内超过 10 次下载返回 429", async () => {
    const w = await setup()
    for (let index = 0; index < 10; index += 1) {
      expect((await w.get("", "/api/daemon/download")).statusCode).toBe(200)
    }
    const limited = await w.get("", "/api/daemon/download")
    expect(limited.statusCode).toBe(429)
    expect(limited.json().ok).toBe(false)
    expect(limited.json().error).toContain("过于频繁")
  })
})

describe("授权分类与成员可用路由", () => {
  it("新路由按成员可用分类，安装包下载是公开路由；SSH 路由已从成员清单移除", async () => {
    const added = [
      "/api/admin/acp/hosts/pairing",
      "/api/admin/acp/pairing/:code",
      "/api/admin/acp/hosts/:hostId/revoke",
      "/api/admin/acp/hosts/:hostId/default",
      "/api/admin/acp/hosts/:hostId/autoUpgrade",
      "/api/admin/acp/hosts/:hostId/upgrade",
      "/api/admin/acp/hosts/:hostId/telemetry",
      "/api/admin/acp/directories",
    ]
    for (const template of added) {
      expect(MEMBER_ROUTE_TEMPLATES).toContain(template)
      expect(routeAccessKind(template)).toBe("member")
    }
    expect(routeAccessKind("/api/daemon/download")).toBe("public")
    expect(routeAccessKind("/api/admin/acp/workspace")).toBe("member")
    expect(routeAccessKind("")).toBe("platform")
    expect(MEMBER_ROUTE_TEMPLATES.filter((template) => template.includes("ssh"))).toEqual([])
  })

  it("成员可以直接调用新加入的成员路由，范围由处理器按归属裁剪", async () => {
    const w = await setup()
    const pairing = await w.post(w.member, pairingUrl, { name: "成员的新电脑" })
    expect(pairing.statusCode).toBe(200)
    expect(pairing.json().hostId).toMatch(/^h[0-9a-f]{12}$/)
    expect((await w.get(w.member, statusUrl(pairing.json().pairingCode))).json()).toMatchObject({ ok: true, state: "pending" })
    const local = await w.post(w.member, defaultUrl("pc-a"), { revision: w.revision(), value: true })
    expect(local.statusCode).toBe(200)
    expect(local.json().hosts.map((host: { id: string }) => host.id)).toEqual(["pc-a", "pc-a2"])
    const revoked = await w.post(w.member, revokeUrl("pc-a"), { revision: w.revision() })
    expect(revoked.statusCode).toBe(200)
    // 成员对未连接的主机发起升级：进入处理器后按业务规则 409，而不是被授权层拦成 403。
    const upgrade = await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })
    expect(upgrade.statusCode).toBe(409)
    expect(upgrade.json().code).toBe("daemon_host_offline")
  })

  it("失败响应统一是 { ok:false, error:<中文>, code? }", async () => {
    const w = await setup()
    const bodies = [
      (await w.post(w.member, revokeUrl("pc-a"), {})).json(),
      (await w.post(w.member, revokeUrl("pc-a"), { revision: "stale" })).json(),
      (await w.post(w.member, revokeUrl("pc-b"), { revision: w.revision() })).json(),
      (await w.post(w.member, pairingUrl, { hostId: "pc-b" })).json(),
      (await w.post(w.member, upgradeUrl("pc-a"), { revision: w.revision() })).json(),
      (await w.post(w.member, defaultUrl("pc-b"), { revision: w.revision(), value: true })).json(),
    ]
    for (const body of bodies) expectFailure(body)
  })
})

it("电脑历史只返回可见电脑的采样，未配对和撤销后停止采样", async () => {
  const history = new OperationsHistory(":memory:")
  try {
    const w = await setup({ history })
    const url = "/api/admin/acp/host-history"
    const samples = () => hostSamples(w.hosts, w.daemon!.service)
    expect(samples()).toEqual([])
    const paired = await w.post(w.member, pairingUrl, { hostId: "pc-a" })
    const peer = await w.connect(paired.json().pairingCode)
    await waitUntil(() => samples()[0]?.online === true)
    history.sample([...samples(), { id: "pc-b", ownerId: 1, online: false }, { id: "removed", ownerId: w.memberId, online: true }], [])
    const mine = await w.get(w.member, url + "?ownerId=1")
    expect(mine.json().days).toEqual([{ id: "pc-a", date: mine.json().today, samples: 1, online: 1 }])
    expect((await w.get(w.admin, url)).json().days).toHaveLength(2)
    expect((await w.get({}, url)).statusCode).toBe(401)
    peer.close()
    await waitUntil(() => samples()[0]?.online === false)
    expect((await w.post(w.member, revokeUrl("pc-a"), { revision: w.revision() })).statusCode).toBe(200)
    expect(samples()).toEqual([])
    history.close()
    expect((await w.get(w.member, url)).statusCode).toBe(503)
  } finally { history.close() }
})

it("同域 HTTPS 升级只接受可信反代转发的节点令牌，不接受浏览器或后台令牌", async () => {
  const bytes = Buffer.alloc(1600, 4)
  const w = await setup({ proxy: true, release: { version: "0.30.0", bytes } })
  const pair = w.daemon!.service.createPairing(w.memberId, { name: "合成离线电脑" })
  const fake = await w.connect(pair.pairingCode)
  fake.close()
  await waitUntil(() => !w.daemon!.service.hub!.isOnline(fake.welcome!.nodeId))
  const call = (extra: Record<string, string> = {}) => w.app.inject({
    method: "POST", url: "/api/daemon/update", remoteAddress: "127.0.0.1",
    headers: {
      host: "site.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.33",
      "x-smbot-os": "windows", "x-smbot-phase": "check", "x-smbot-version": "0.29.0",
      authorization: "Bearer " + fake.paired!.token, "content-length": "0", ...extra,
    },
  })
  expect((await call({ "x-forwarded-proto": "http" })).statusCode).toBe(403)
  expect((await call({ cookie: w.admin })).statusCode).toBe(403)
  expect((await call({ origin: "https://site.example" })).statusCode).toBe(403)
  expect((await call({ authorization: "Bearer " + TOKEN })).statusCode).toBe(403)
  const check = await call()
  expect(check.statusCode).toBe(200)
  expect(check.json().offer).toMatchObject({ version: "0.30.0", size: bytes.length })
  const response = await call({ "x-smbot-phase": "download", "x-smbot-transfer": check.json().transferId })
  expect(response.rawPayload.equals(bytes)).toBe(true)
})

it("电脑遥测只接受本人或管理员读取，刷新拒绝自选方法，旧版或离线不下发指令", async () => {
  const w = await setup()
  const url = "/api/admin/acp/hosts/pc-a/telemetry"
  expect((await w.get("", url)).statusCode).toBe(401)
  for (const host of ["pc-b", "not-found"]) {
    const other = url.replace("pc-a", host)
    expect((await w.get(w.member, other)).json()).toEqual({ ok: false, error: NO_HOST })
    expect((await w.post(w.member, other, {})).statusCode).toBe(404)
  }
  expect((await w.get(w.member, url)).json().overview).toEqual({ state: "offline", gaps: 0, commands: [] })
  expect((await w.post(w.member, url, {})).statusCode).toBe(409)
  const pairing = await w.post(w.member, pairingUrl, { hostId: "pc-a" })
  await w.connect(pairing.json().pairingCode)
  expect((await w.post(w.member, url, { method: "install", params: {} })).statusCode).toBe(400)
  expect((await w.post(w.member, url, {})).statusCode).toBe(409)
  const response = await w.get(w.admin, url)
  expect(response.headers["cache-control"]).toBe("no-store")
  expect(response.json().overview).toMatchObject({ state: "unsupported", connection: { transport: "websocket" }, gaps: 0, commands: [] })
})

it("只有机主明确的新增配对授权生效，旧请求与重新配对不继承", async () => {
  const w = await setup()
  const api = w.daemon!.service
  const first = await w.post(w.member, pairingUrl, { name: "办公机", assistantControl: true })
  expect(first.statusCode).toBe(200)
  const { hostId, pairingCode } = first.json()
  expect(api.nodes.byHost(hostId)).toBeUndefined()
  await w.connect(pairingCode, { computerName: "MY-PC" })
  await waitUntil(() => api.pairingStatus(pairingCode).state === "paired")
  expect(api.personalComputers(w.memberId).find(d => d.id === hostId)).toMatchObject({ assistantControl: true })
  expect((await w.post(w.admin, pairingUrl, { hostId, assistantControl: true })).statusCode).not.toBe(200)
  const repair = (await w.post(w.admin, pairingUrl, { hostId })).json()
  await w.connect(repair.pairingCode, { computerName: "MY-PC" })
  await waitUntil(() => api.pairingStatus(repair.pairingCode).state === "paired")
  expect(api.personalComputers(w.memberId).find(d => d.id === hostId)?.assistantControl).not.toBe(true)
})
