/**
 * 小鲁班外部集成端到端用例（隔离工作树内验证；全部为合成数据，绝不连接真实网关或上游）。
 *
 * 覆盖口径（核心模块的存储内部另有独立测试，这里只验证经路由与真实 MCP 协议可观察的行为）：
 * 1. 个人配置（管理面，生产接线 registerAdminRoutes）：有效 Cookie 才可管理；首次改密门禁；全局 Bearer 不可访问；
 *    异源与非回环明文连接被拒；请求体严格校验；发送确认（收件人是请求级的：前端给缺省值，服务端只校验、不兜底）；
 *    管理员与普通成员都只能操作本人；四类写操作的审计只记本人的账号标识、固定动作与结果。
 * 2. MCP 协议（官方 SDK 客户端走真实回环 HTTP）：初始化、列出、发送、重复；严格入参（recipient 可选，正文上限按码点计）；
 *    收件人默认为密钥所属账号的用户名，也可以显式指定；同一 request_id 换收件人不会重复发送；
 *    入口安全；限流；撤销、重置、改密、停用再启用、更换或断开连接后旧密钥一律失效且不复活。
 * 3. 新旧凭据隔离：小鲁班密钥、旧角色令牌、推送密钥、全局 Bearer、Cookie 各自只被自己的入口接受。
 * 4. 专用 HTTPS 监听：只挂一个路由；TLS 校验没有被关闭且只信任测试 CA；Host 与同源校验；
 *    鉴权前按来源（真实连接地址；IPv6 按规范化后的 /64）每分钟 120 个请求的闸门；明文入口经使用者确认对局域网开放，
 *    仍需 Bearer 密钥与同源校验，非回环来源受来源闸门约束、回环来源不受来源额度限制。
 * 5. 专用监听的配置读取与生产装配（startServers）：含启动失败时关闭已创建的应用，以及 ::1 监听时的地址回显。
 * 6. 上游未配置：可以保存与签发，但如实报告不能发送。
 *
 * 失败口径（管理面）：{ ok: false, code, error }，error 为固定文案。
 * 失败口径（MCP 入口）：{ jsonrpc: "2.0", id: null, error: { code, message, data: { code } } }。
 *
 * 夹具：账号、会话、Token、密钥都落在本次运行独占的临时目录；上游是进程内替身，只记录收到的 Token、正文与收件人；
 * 凭据主密钥用测试注入，不落盘、不调用系统保护器；TLS 材料由 fixtures/xiaoluban-tls.ts 现场生成。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer as createNetServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { AuthService, hashPassword, SESSION_COOKIE, USERS_FILE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { Messenger, OutboxTransport } from "../src/chat/sender.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { startServers } from "../src/http/server.js"
import { MessagePushService } from "../src/message-push/service.js"
import { W3_COOKIE_FILE, W3EmployeeDirectory } from "../src/message-push/w3-directory.js"
import { MCP_TOKEN_PREFIX } from "../src/mcp/tokens.js"
import { McpTokenStore, mcpTokensPath, PUSH_MCP_ENDPOINT, registerMcpMessageRoutes } from "../src/push-mcp/index.js"
import { McpRateLimiter } from "../src/push-mcp/rate-limit.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"
import { IntegrationMcpAddress, registerXiaolubanAdminRoutes, XIAOLUBAN_ADMIN_PATH } from "../src/integrations/admin-routes.js"
import {
  XIAOLUBAN_KEYS_PER_ACCOUNT, XIAOLUBAN_MCP_PATH, XIAOLUBAN_MCP_TOKEN_PREFIX, XIAOLUBAN_TEST_MESSAGE,
  XIAOLUBAN_TEXT_MAX, XIAOLUBAN_TOKEN_MAX,
  type IntegrationKey, type IntegrationOutcome, type XiaolubanStatus,
} from "../src/integrations/contracts.js"
import { createXiaolubanHttpsApp, readXiaolubanHttpsSettings } from "../src/integrations/https-listener.js"
import { registerXiaolubanMcpRoutes } from "../src/integrations/mcp-routes.js"
import { XIAOLUBAN_SECRETS_FILE } from "../src/integrations/secrets.js"
import { XiaolubanService } from "../src/integrations/service.js"
import { XIAOLUBAN_KEYS_FILE } from "../src/integrations/store.js"
import { xiaolubanRequestBody, type XiaolubanUpstream } from "../src/integrations/upstream.js"
import { createSyntheticTls, probeTls, strictTlsFetch, type SyntheticTls } from "./fixtures/xiaoluban-tls.js"
import { STUB_COOKIE, W3DirectoryStub } from "./w3-directory-stub.js"

const SHARED_ADMIN_TOKEN = "synthetic-shared-admin-bearer"
const TOOL = "send_welink_message"
/** 回环入口的对外地址（只用于管理面显示，不实际监听这个端口）。 */
const LOOPBACK_MCP_URL = `http://127.0.0.1:${DEV_DEFAULT_PORTS.ui}${XIAOLUBAN_MCP_PATH}`
/** 证书校验不通过时 Node/OpenSSL 给出的原因码；不同 OpenSSL 版本可能取其中不同的一个。 */
const TLS_REJECTED = /^(?:UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|DEPTH_ZERO_SELF_SIGNED_CERT)$/

/** 合成账号的 ID。 */
const ADMIN = 1
const MEMBER = 2
const FRESH = 3
const PEER = 4
const OPS = 5
const ALL = [ADMIN, MEMBER, PEER, OPS] as const

/**
 * 合成账号：两个管理员、三个普通成员；FRESH 尚未完成首次改密。
 * 账号名只用于测试，不对应任何真实 WeLink 账号；它们符合收件人的形态（3 到 32 位字母或数字），
 * 因为 MCP 不传 recipient 时的缺省收件人就是密钥所属账号的用户名。
 */
const ACCOUNTS = [
  { id: ADMIN, username: "xladmin01", role: "admin", mustChangePassword: false },
  { id: MEMBER, username: "xlmember02", role: "user", mustChangePassword: false },
  { id: FRESH, username: "xlfresh03", role: "user", mustChangePassword: true },
  { id: PEER, username: "xlpeer04", role: "user", mustChangePassword: false },
  { id: OPS, username: "xlops05", role: "admin", mustChangePassword: false },
]
const usernameOf = (id: number): string => ACCOUNTS.find((account) => account.id === id)!.username
/** 合成的显式收件人：只用来验证请求级收件人的透传；上游是进程内替身，不会发往任何真实账号。 */
const SOMEONE = "t00900002"

/** 合成的上游发送 Token：可见 ASCII、不含空白，只是测试数据。 */
const TOKENS = {
  [ADMIN]: "synthetic-upstream-token-admin-0001",
  [MEMBER]: "synthetic-upstream-token-member-0002",
  [PEER]: "synthetic-upstream-token-peer-0004",
  [OPS]: "synthetic-upstream-token-ops-0005",
} as const
type TokenId = keyof typeof TOKENS

type StatusView = XiaolubanStatus & IntegrationMcpAddress & { recipient: string; testMessage: string }
interface IssuedKey { key: IntegrationKey; token: string }
/** MCP 入口的失败响应。 */
interface RpcFailure { jsonrpc: "2.0"; id: null; error: { code: number; message: string; data: { code: string } } }
type TlsProbe = Awaited<ReturnType<typeof probeTls>>

/** 进程内上游替身：只记录收到的 Token、正文与收件人，按脚本返回结局；设为 Error 时抛出，用来模拟结果未确认。 */
class SyntheticUpstream {
  readonly calls: Array<{ token: string; text: string; recipient: string }> = []
  outcome: IntegrationOutcome | Error = "accepted"
  readonly handler: XiaolubanUpstream = async (token, text, recipient) => {
    this.calls.push({ token, text, recipient })
    if (this.outcome instanceof Error) throw this.outcome
    return this.outcome
  }
}

const tempDirs: string[] = []
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 临时仓库根：空权限策略（治理装配）+ 合成账号文件。 */
function makeBase(tag: string, accounts = ACCOUNTS): string {
  const base = tempDir(`smbot-xiaoluban-${tag}-`)
  const dir = path.join(base, CONFIG_DIR_NAME)
  mkdirSync(dir, { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    bot_display_name: "服务经理智能团队", admin_acct: "t00900001", access_policy: emptyAccessPolicy(),
    dm_whitelist: [], dm_blacklist: [], sender_whitelist: [], sender_blacklist: [],
  }), "utf8")
  writeFileSync(path.join(dir, "config.schema.json"), JSON.stringify({ properties: {} }))
  const at = new Date().toISOString()
  writeFileSync(path.join(dir, USERS_FILE), JSON.stringify({
    users: accounts.map((account) => ({
      id: account.id, username: account.username, passwordHash: hashPassword(`pw-${account.id}`),
      role: account.role, enabled: true, mustChangePassword: account.mustChangePassword, createdAt: at, updatedAt: at,
    })),
  }, null, 2))
  return base
}

/** 合成 TLS 材料在模块内只生成一次；全部用例结束后删除各临时目录（失败不影响用例结果）。 */
let tlsMaterial: SyntheticTls | null = null
const syntheticTls = (): SyntheticTls => (tlsMaterial ??= createSyntheticTls())
afterAll(() => {
  tlsMaterial?.dispose()
  tlsMaterial = null
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const cookieOf = (auth: AuthService, id: number): string => `${SESSION_COOKIE}=${auth.createSession(id).token}`
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

/** defaultRecipient:false 表示装配时没有提供“按账号取用户名”的查询，用来验证缺省收件人取不到时的行为。 */
function newService(dir: string, auth: AuthService, upstream: XiaolubanUpstream | null, options: { defaultRecipient?: boolean } = {}): XiaolubanService {
  return new XiaolubanService({
    dir, getAccount: (id) => auth.activeCredentialStamp(id), upstream,
    // 与生产装配（startServers）一致：MCP 不传 recipient 时，缺省收件人取密钥所属账号的用户名。
    ...(options.defaultRecipient === false ? {} : {
      getAccountUsername: (id: number) => auth.listPlatformAccounts().find((account) => account.id === id)?.username ?? null,
    }),
    // 主密钥只存在于测试进程内：不落盘，也不调用系统保护器。
    secrets: { key: randomBytes(32) },
  })
}

/** 管理面的生产接线参数：治理装配（同时挂出旧 /mcp 与令牌管理）。 */
function productionAdminDeps(base: string, auth: AuthService, service: XiaolubanService) {
  const loader = new ConfigLoader(base)
  loader.load()
  return {
    baseDir: base, loader, token: SHARED_ADMIN_TOKEN,
    ports: {
      host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false, wsUrl: "ws://127.0.0.1:4180",
    },
    hostDiagnostics: false as const, auth, env: {},
    accessPolicy: () => loader.accessPolicy(),
    xiaoluban: { service, mcpAddress: () => ({ mcpUrl: LOOPBACK_MCP_URL, remoteMcp: false }) },
  }
}

/**
 * 只挂小鲁班管理路由的轻量应用：协议类用例用它签发密钥，不重复装配整个后台。
 * baseDir 与生产接线一样必传：管理写操作的审计落在它下面的日志目录。
 */
async function bareAdminApp(base: string, auth: AuthService, service: XiaolubanService): Promise<FastifyInstance> {
  const app = Fastify()
  registerXiaolubanAdminRoutes(app, {
    baseDir: base, auth, token: SHARED_ADMIN_TOKEN, service, mcpAddress: () => ({ mcpUrl: LOOPBACK_MCP_URL, remoteMcp: false }),
  })
  await app.ready()
  return app
}

interface McpEntry { app: FastifyInstance; port: number; url: string }

/** 回环入口：真实监听 127.0.0.1 的空闲端口，不传 publicUrl（按回环规则校验）。 */
async function startLoopbackMcp(service: XiaolubanService, limiter: McpRateLimiter): Promise<McpEntry> {
  const app = Fastify()
  registerXiaolubanMcpRoutes(app, { service, limiter })
  await app.listen({ host: "127.0.0.1", port: 0 })
  const port = (app.server.address() as AddressInfo).port
  return { app, port, url: `http://127.0.0.1:${port}${XIAOLUBAN_MCP_PATH}` }
}

/** 拿一个空闲回环端口后立即释放（只用于临时监听，绝不碰现网端口）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

/**
 * 可模拟来源地址的公网入口：挂同一套路由（公网入口模式），用 inject 的连接地址表示不同的来源。
 * 真实 socket 只能提供一个回环来源，所以来源之间的比较在这里进行；协议与 Host 按公网入口的规则提供。
 * 真实 TLS 连接下的闸门另由专用监听的用例覆盖。
 */
async function simulatedPublicEntry(service: XiaolubanService) {
  const authority = "mcp.example.test:8443"
  const app = Fastify({ trustProxy: true })
  registerXiaolubanMcpRoutes(app, { service, limiter: new McpRateLimiter(1000), publicUrl: new URL(`https://${authority}${XIAOLUBAN_MCP_PATH}`) })
  await app.ready()
  const post = (remoteAddress: string, headers: Record<string, string> = {}) => app.inject({
    method: "POST", url: XIAOLUBAN_MCP_PATH, remoteAddress,
    headers: {
      host: authority, "x-forwarded-proto": "https", "content-type": "application/json",
      accept: "application/json, text/event-stream", ...headers,
    },
    payload: JSON.stringify(initializeMessage()),
  }).then((res) => res.statusCode)
  return { post, close: () => app.close() }
}

/** 官方 SDK 客户端：走真实 HTTP；fetchImpl 用于专用 HTTPS 监听（只信任测试 CA）。 */
async function connectMcp(url: string, token: string, fetchImpl?: FetchLike): Promise<Client> {
  const client = new Client({ name: "smbot-xiaoluban-itest", version: "1.0.0" }, { capabilities: {} })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
  await client.connect(transport)
  return client
}

/** 工具调用的文本内容与结构化 JSON（第一个 text 块）。 */
function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content
  const first = (content as Array<{ type?: string; text?: string }> | undefined)?.find((item) => item.type === "text")
  expect(first?.text).toBeTruthy()
  return first!.text!
}
const payloadOf = (result: unknown): Record<string, unknown> => JSON.parse(textOf(result)) as Record<string, unknown>
const isErrorOf = (result: unknown): boolean => (result as { isError?: unknown }).isError === true

let rpcSeq = 0
const initializeMessage = () => ({
  jsonrpc: "2.0", id: ++rpcSeq, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smbot-xiaoluban-itest", version: "1.0.0" } },
})
/** 形态像 UUID、但版本位不是 4 的编号（版本 1）：不能当作随机 UUID v4 使用。 */
const NOT_VERSION_4 = "00000000-0000-1000-8000-000000000000"
/** 版本位是 4、但变体位不在 8 到 b 之间的编号：同样不是合法的 v4。 */
const NOT_VARIANT_8_TO_B = "00000000-0000-4000-7000-000000000000"
/** 全零的空编号：常被客户端当作占位值，版本位与变体位都不对。 */
const NIL_UUID = "00000000-0000-0000-0000-000000000000"

interface AdminCall {
  method: "GET" | "PUT" | "POST" | "DELETE"
  url?: string
  cookie?: string
  headers?: Record<string, string>
  payload?: string | Record<string, unknown> | unknown[]
  remoteAddress?: string
}

/** 管理面请求：默认回环连接与回环 Host；remoteAddress 用来模拟异机连接。 */
function adminInject(app: FastifyInstance, call: AdminCall) {
  const headers: Record<string, string> = { host: "127.0.0.1:3111" }
  if (call.cookie) headers.cookie = call.cookie
  Object.assign(headers, call.headers)
  return app.inject({
    method: call.method, url: call.url ?? XIAOLUBAN_ADMIN_PATH, headers,
    ...(call.remoteAddress ? { remoteAddress: call.remoteAddress } : {}),
    ...(call.payload === undefined ? {} : { payload: call.payload }),
  })
}

const KEYS_URL = `${XIAOLUBAN_ADMIN_PATH}/keys`
const TEST_URL = `${XIAOLUBAN_ADMIN_PATH}/test`

async function keyIds(app: FastifyInstance, cookie: string): Promise<string[]> {
  const list = await adminInject(app, { method: "GET", cookie })
  expect(list.statusCode).toBe(200)
  return (list.json().keys as IntegrationKey[]).map((key) => key.id)
}

async function saveToken(app: FastifyInstance, cookie: string, token: string): Promise<void> {
  const saved = await adminInject(app, { method: "PUT", cookie, payload: { token } })
  expect(saved.statusCode).toBe(200)
}

async function issueKey(app: FastifyInstance, cookie: string, name = "合成 MCP 密钥"): Promise<IssuedKey> {
  const issued = await adminInject(app, { method: "POST", url: KEYS_URL, cookie, payload: { name } })
  expect(issued.statusCode).toBe(201)
  return issued.json() as IssuedKey
}

/** 经入口发一条 initialize：返回状态码、响应头与响应体。 */
async function postInitialize(app: FastifyInstance, port: number, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: "POST", url: XIAOLUBAN_MCP_PATH,
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", host: `127.0.0.1:${port}`, ...headers,
    },
    payload: JSON.stringify(initializeMessage()),
  })
  return { status: res.statusCode, headers: res.headers, body: res.json() as unknown }
}

function statusOf(probe: TlsProbe): number {
  expect("status" in probe, JSON.stringify(probe)).toBe(true)
  return (probe as { status: number }).status
}
function rejectionOf(probe: TlsProbe): string {
  expect("rejected" in probe, JSON.stringify(probe)).toBe(true)
  return (probe as { rejected: string }).rejected
}

/** 明文回环探测（真实 socket）：可以伪造 Host，用来验证回环入口不只看 Host。 */
function httpProbe(port: number, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, method: "POST", path: XIAOLUBAN_MCP_PATH,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
    })
    req.on("error", reject)
    req.end(JSON.stringify(initializeMessage()))
  })
}

describe("个人配置（生产接线 registerAdminRoutes）：权限、请求体与本人隔离", () => {
  let app: FastifyInstance
  let auth: AuthService
  let upstream: SyntheticUpstream
  let base: string
  let dir: string

  beforeAll(async () => {
    base = makeBase("admin")
    dir = path.join(base, CONFIG_DIR_NAME)
    auth = new AuthService({ dir, env: {} })
    upstream = new SyntheticUpstream()
    app = Fastify()
    await registerAdminRoutes(app, productionAdminDeps(base, auth, newService(dir, auth, upstream.handler)))
  })

  afterAll(async () => { await app.close() })

  it("有效 Cookie 才能管理：未登录 401、仅全局 Bearer 403、首次改密门禁 403；被拒请求不留下任何配置", async () => {
    const routes: AdminCall[] = [
      { method: "GET" },
      { method: "PUT", payload: { token: TOKENS[OPS] } },
      { method: "DELETE" },
      { method: "POST", url: TEST_URL, payload: { confirm: true, request_id: randomUUID(), recipient: SOMEONE } },
      { method: "POST", url: KEYS_URL, payload: { name: "不应签出" } },
      { method: "DELETE", url: `${KEYS_URL}/${randomUUID()}` },
    ]
    const denials = [
      { headers: {} as Record<string, string>, status: 401, code: "login_required" },
      { headers: bearer(SHARED_ADMIN_TOKEN), status: 403, code: "session_required" },
      { headers: { cookie: cookieOf(auth, FRESH) }, status: 403, code: "password_change_required" },
    ]
    for (const route of routes) {
      for (const denial of denials) {
        const res = await adminInject(app, { ...route, headers: denial.headers })
        expect(res.statusCode, `${route.method} ${route.url ?? ""} → ${denial.code}`).toBe(denial.status)
        expect(res.json()).toEqual({ ok: false, code: denial.code, error: expect.any(String) })
        // 成功与失败的响应都不得被缓存。
        expect(res.headers["cache-control"]).toContain("no-store")
      }
    }
    // 被拒的请求没有保存 Token、没有签出密钥，也没有发起任何发送。
    expect(upstream.calls).toEqual([])
    expect(existsSync(path.join(dir, XIAOLUBAN_KEYS_FILE))).toBe(false)
    expect(existsSync(path.join(dir, XIAOLUBAN_SECRETS_FILE))).toBe(false)
  })

  it("异源请求一律 403；非回环明文连接允许管理（会话边界一致），错误不回显 Origin 或请求体", async () => {
    const ops = cookieOf(auth, OPS)
    const probe = "SYNTHETIC-ORIGIN-PROBE-TOKEN"
    const foreign: Array<Record<string, string>> = [{ origin: "http://evil.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]
    for (const headers of foreign) {
      const put = await adminInject(app, { method: "PUT", cookie: ops, headers, payload: { token: probe } })
      expect(put.statusCode, JSON.stringify(headers)).toBe(403)
      expect(put.json().code).toBe("origin_rejected")
      expect(put.body).not.toContain(probe)
      expect(put.body).not.toContain("evil.example")
      // 只读方法同样不放行异源读取。
      const get = await adminInject(app, { method: "GET", cookie: ops, headers })
      expect(get.statusCode, JSON.stringify(headers)).toBe(403)
      expect(get.json().code).toBe("origin_rejected")
    }
    // 异机经明文连接：会话有效且同源即允许读取（不再按来源拒绝）；明文风险由界面提示与部署 HTTPS 承担。
    const remote = await adminInject(app, { method: "GET", cookie: ops, remoteAddress: "10.0.0.8" })
    expect(remote.statusCode).toBe(200)
    // 异机带异源 Origin 仍被拒。
    const remoteForeign = await adminInject(app, { method: "GET", cookie: ops, remoteAddress: "10.0.0.8", headers: { origin: "http://evil.example" } })
    expect(remoteForeign.statusCode).toBe(403)
    expect(remoteForeign.json().code).toBe("origin_rejected")
    // 被拒的请求没有留下任何配置；对照：回环连接且同源的请求正常保存。
    expect((await adminInject(app, { method: "GET", cookie: ops })).json().connection.configured).toBe(false)
    const ok = await adminInject(app, { method: "PUT", cookie: ops, headers: { origin: "http://127.0.0.1:3111" }, payload: { token: TOKENS[OPS] } })
    expect(ok.statusCode).toBe(200)
    expect((ok.json() as StatusView).connection.configured).toBe(true)
  })

  it("个人配置：保存、读取、断开只影响本人；响应只含契约字段，不含 Token 明文", async () => {
    const admin = cookieOf(auth, ADMIN)
    const member = cookieOf(auth, MEMBER)
    const first = await adminInject(app, { method: "GET", cookie: admin })
    expect(first.statusCode).toBe(200)
    expect(Object.keys(first.json()).sort()).toEqual(["connection", "keys", "mcpUrl", "recipient", "remoteMcp", "testMessage", "upstreamReady"])
    expect(first.json() as StatusView).toMatchObject({
      connection: { configured: false, savedAt: null, lastResult: null }, keys: [], upstreamReady: true,
      mcpUrl: LOOPBACK_MCP_URL, remoteMcp: false, recipient: usernameOf(ADMIN), testMessage: XIAOLUBAN_TEST_MESSAGE,
    })
    const saved = await adminInject(app, { method: "PUT", cookie: admin, payload: { token: TOKENS[ADMIN] } })
    expect(saved.statusCode).toBe(200)
    expect((saved.json() as StatusView).connection).toMatchObject({ configured: true, savedAt: expect.any(String), lastResult: null })
    // 首尾空白视为粘贴带入的多余字符，去掉后保存。
    const trimmed = await adminInject(app, { method: "PUT", cookie: member, payload: { token: `  ${TOKENS[MEMBER]}  ` } })
    expect(trimmed.statusCode).toBe(200)
    for (const cookie of [admin, member]) {
      const view = await adminInject(app, { method: "GET", cookie })
      expect(view.statusCode).toBe(200)
      expect(view.body).not.toContain(TOKENS[ADMIN])
      expect(view.body).not.toContain(TOKENS[MEMBER])
    }
    // recipient 是前端“发送测试”的缺省收件人：始终是当前登录账号自己的用户名，与管理员还是普通成员无关。
    expect((await adminInject(app, { method: "GET", cookie: admin })).json().recipient).toBe(usernameOf(ADMIN))
    expect((await adminInject(app, { method: "GET", cookie: member })).json().recipient).toBe(usernameOf(MEMBER))
    // 密文文件里没有 Token 明文。
    const stored = readFileSync(path.join(dir, XIAOLUBAN_SECRETS_FILE), "utf8")
    expect(stored).not.toContain(TOKENS[ADMIN])
    expect(stored).not.toContain(TOKENS[MEMBER])
    // 断开只影响本人。
    expect((await adminInject(app, { method: "DELETE", cookie: admin })).statusCode).toBe(200)
    expect((await adminInject(app, { method: "GET", cookie: admin })).json().connection.configured).toBe(false)
    expect((await adminInject(app, { method: "GET", cookie: member })).json().connection.configured).toBe(true)
    await saveToken(app, admin, TOKENS[ADMIN])
  })

  it("请求体严格校验：多余或缺失字段、非法 JSON、错误 Content-Type、超限一律固定错误，不回显输入", async () => {
    const admin = cookieOf(auth, ADMIN)
    const probe = "SYNTHETIC-BODY-PROBE-7f3a"
    const rejects: AdminCall[] = [
      { method: "PUT", payload: { token: TOKENS[ADMIN], note: "多余字段" } },
      { method: "PUT", payload: {} },
      { method: "PUT", payload: [TOKENS[ADMIN]] },
      { method: "PUT", payload: { token: 42 } },
      // 非法 JSON：解析器可能附带原始输入，接口只能回固定文案。
      { method: "PUT", payload: `{"token":"${probe}"` },
      { method: "PUT", headers: { "content-type": "text/plain" }, payload: JSON.stringify({ token: TOKENS[ADMIN] }) },
      { method: "DELETE", payload: {} },
      { method: "DELETE", url: `${KEYS_URL}/${randomUUID()}`, payload: {} },
      { method: "POST", url: KEYS_URL, payload: { name: "合成键", extra: 1 } },
      // 正文仍由平台固定，请求里带了就拒绝；收件人是必填项，缺失、带了多余字段都不接受。
      { method: "POST", url: TEST_URL, payload: { confirm: true, request_id: randomUUID(), recipient: SOMEONE, text: "自带正文" } },
      { method: "POST", url: TEST_URL, payload: { confirm: true, request_id: randomUUID() } },
      { method: "POST", url: TEST_URL, payload: { confirm: true, request_id: randomUUID(), recipient: "z00999999", note: 1 } },
    ]
    for (const call of rejects) {
      const res = await adminInject(app, { ...call, cookie: admin })
      expect(res.statusCode, `${call.method} ${call.url ?? ""}`).toBe(400)
      expect(res.json()).toEqual({ ok: false, code: "invalid_request", error: "请求体格式不正确" })
      expect(res.body).not.toContain(probe)
      expect(res.body).not.toContain(TOKENS[ADMIN])
      expect(res.body).not.toContain("z00999999")
    }
    // 请求体上限 32 KiB。
    const huge = await adminInject(app, { method: "PUT", cookie: admin, payload: { token: "x".repeat(40 * 1024) } })
    expect(huge.statusCode).toBe(413)
    expect(huge.json().code).toBe("request_too_large")
    // Token 形态：可见 ASCII、不含空白、不超过上限；错误文案不回显 Token。
    for (const token of ["", "   ", "with space", "tab\tsep", "PROBE-NAME-9a\nline", "非ASCII令牌", "x".repeat(XIAOLUBAN_TOKEN_MAX + 1)]) {
      const res = await adminInject(app, { method: "PUT", cookie: admin, payload: { token } })
      expect(res.statusCode, JSON.stringify(token)).toBe(400)
      expect(res.json().code).toBe("integration_token_invalid")
      expect(res.body).not.toContain("PROBE-NAME-9a")
      expect(res.body).not.toContain("非ASCII")
    }
    expect(upstream.calls).toEqual([])
  })

  it("发送确认：必须 confirm:true、UUID v4 与合规收件人（服务端不兜底）；收件人透传到上游；同一 request_id 不重发，换收件人被拒", async () => {
    const admin = cookieOf(auth, ADMIN)
    const peer = cookieOf(auth, PEER)
    const test = (cookie: string, payload: Record<string, unknown>) => adminInject(app, { method: "POST", url: TEST_URL, cookie, payload })
    // 未保存 Token：409，不发起发送。
    const early = await test(peer, { confirm: true, request_id: randomUUID(), recipient: SOMEONE })
    expect(early.statusCode).toBe(409)
    expect(early.json().code).toBe("integration_not_configured")
    // 本用例自行准备：管理员已保存 Token（重新保存会开启新的连接代次）。
    await saveToken(app, admin, TOKENS[ADMIN])
    const before = upstream.calls.length
    const rejected: Array<{ payload: Record<string, unknown>; code: string }> = [
      { payload: { confirm: false, request_id: randomUUID(), recipient: SOMEONE }, code: "invalid_request" },
      { payload: { request_id: randomUUID(), recipient: SOMEONE }, code: "invalid_request" },
      { payload: { confirm: true, recipient: SOMEONE }, code: "invalid_request" },
      { payload: { confirm: "true", request_id: randomUUID(), recipient: SOMEONE }, code: "invalid_request" },
      { payload: { confirm: 1, request_id: randomUUID(), recipient: SOMEONE }, code: "invalid_request" },
      { payload: { confirm: true, request_id: NIL_UUID, recipient: SOMEONE }, code: "integration_request_id_invalid" },
      { payload: { confirm: true, request_id: NOT_VERSION_4, recipient: SOMEONE }, code: "integration_request_id_invalid" },
      { payload: { confirm: true, request_id: NOT_VARIANT_8_TO_B, recipient: SOMEONE }, code: "integration_request_id_invalid" },
      { payload: { confirm: true, request_id: "not-a-uuid", recipient: SOMEONE }, code: "integration_request_id_invalid" },
      // 收件人必填：服务端没有任何缺省收件人。缺失或不是字符串一律 invalid_request。
      { payload: { confirm: true, request_id: randomUUID() }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: null }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: 42 }, code: "invalid_request" },
      // 收件人格式：空、纯空白、带空格、带 @、超长、含中文，一律 invalid_request。
      { payload: { confirm: true, request_id: randomUUID(), recipient: "" }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: "   " }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: "z00 99999" }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: "PROBE-RECIPIENT-6e@example.com" }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: "z".repeat(33) }, code: "invalid_request" },
      { payload: { confirm: true, request_id: randomUUID(), recipient: "张三" }, code: "invalid_request" },
    ]
    for (const { payload, code } of rejected) {
      const res = await test(admin, payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(res.json()).toMatchObject({ ok: false, code })
      if (code === "invalid_request") expect(res.json()).toEqual({ ok: false, code, error: "请求体格式不正确" })
      // 固定文案不回显收件人。
      expect(res.body).not.toContain("PROBE-RECIPIENT-6e")
      expect(res.body).not.toContain("张三")
    }
    expect(upstream.calls.length).toBe(before)
    // 确认后：固定正文，使用本人的 Token，收件人（去掉首尾空白后）透传到上游请求体的 receiver。
    const requestId = randomUUID().toUpperCase()
    const sent = await test(admin, { confirm: true, request_id: requestId, recipient: `  ${SOMEONE}  ` })
    expect(sent.statusCode).toBe(200)
    expect(sent.json()).toEqual({ outcome: "accepted", replayed: false })
    expect(upstream.calls.slice(before)).toEqual([{ token: TOKENS[ADMIN], text: XIAOLUBAN_TEST_MESSAGE, recipient: SOMEONE }])
    expect(JSON.parse(xiaolubanRequestBody(XIAOLUBAN_TEST_MESSAGE, TOKENS[ADMIN], SOMEONE))).toEqual({ content: XIAOLUBAN_TEST_MESSAGE, receiver: SOMEONE, auth: TOKENS[ADMIN] })
    // 同一编号重复提交（编号大小写不敏感、收件人相同）：返回已入账的结局，不再发送。
    const again = await test(admin, { confirm: true, request_id: requestId.toLowerCase(), recipient: SOMEONE })
    expect(again.json()).toEqual({ outcome: "accepted", replayed: true })
    // 同一编号换了收件人：拒绝（换收件人需换 request_id），同样不发送。
    const swapped = await test(admin, { confirm: true, request_id: requestId.toLowerCase(), recipient: "t00900003" })
    expect(swapped.statusCode).toBe(409)
    expect(swapped.json().code).toBe("integration_request_conflict")
    expect(upstream.calls.length).toBe(before + 1)
    expect((await adminInject(app, { method: "GET", cookie: admin })).json().connection.lastResult).toMatchObject({ outcome: "accepted", at: expect.any(String) })
  })

  it("MCP 密钥：须先保存 Token；明文只在签发响应里出现一次；名称与数量受限；撤销后立即消失", async () => {
    const peer = cookieOf(auth, PEER)
    const ops = cookieOf(auth, OPS)
    const issue = (cookie: string, name: unknown) => adminInject(app, { method: "POST", url: KEYS_URL, cookie, payload: { name } })
    const early = await issue(peer, "过早签发")
    expect(early.statusCode).toBe(409)
    expect(early.json().code).toBe("integration_not_configured")
    await saveToken(app, peer, TOKENS[PEER])

    const issued = await issue(peer, "  合成密钥 A  ")
    expect(issued.statusCode).toBe(201)
    expect(issued.headers["cache-control"]).toContain("no-store")
    const minted = issued.json() as IssuedKey
    expect(Object.keys(minted).sort()).toEqual(["key", "token"])
    expect(minted.key).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "合成密钥 A", createdAt: expect.any(String) })
    expect(minted.token).toMatch(new RegExp(`^${XIAOLUBAN_MCP_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`))
    // 列表只含契约字段；之后的响应与落盘文件里都不再出现明文。
    expect((await adminInject(app, { method: "GET", cookie: peer })).json().keys).toEqual([minted.key])
    expect(readFileSync(path.join(dir, XIAOLUBAN_KEYS_FILE), "utf8")).not.toContain(minted.token)
    // 名称：1 到 40 个字符，不含换行或控制字符。
    for (const name of ["", "   ", "字".repeat(41), "PROBE-NAME-9b\n换行", "PROBE-NAME-9b\u0000控制符"]) {
      const res = await issue(peer, name)
      expect(res.statusCode, JSON.stringify(name)).toBe(400)
      expect(res.json().code).toBe("integration_key_name_invalid")
      expect(res.body).not.toContain("PROBE-NAME-9b")
    }
    expect((await issue(peer, 42)).json().code).toBe("invalid_request")
    expect(await keyIds(app, peer)).toEqual([minted.key.id])
    // 每个账号最多 5 把，超限拒绝而不挤掉旧密钥；撤销一把后才能再签发。
    // 本用例自行准备：运维账号已保存 Token，且名下没有其它密钥。
    await saveToken(app, ops, TOKENS[OPS])
    const ids: string[] = []
    for (let i = 0; i < XIAOLUBAN_KEYS_PER_ACCOUNT; i++) ids.push((await issueKey(app, ops, `配额键 ${i}`)).key.id)
    const sixth = await issue(ops, "第六把")
    expect(sixth.statusCode).toBe(400)
    expect(sixth.json().code).toBe("integration_key_limit")
    expect((await keyIds(app, ops)).length).toBe(XIAOLUBAN_KEYS_PER_ACCOUNT)
    const revoked = await adminInject(app, { method: "DELETE", url: `${KEYS_URL}/${ids[0]}`, cookie: ops })
    expect(revoked.statusCode).toBe(200)
    expect(revoked.json()).toEqual({ ok: true })
    const twice = await adminInject(app, { method: "DELETE", url: `${KEYS_URL}/${ids[0]}`, cookie: ops })
    expect(twice.statusCode).toBe(404)
    expect(twice.json().code).toBe("integration_key_not_found")
    expect(await keyIds(app, ops)).toEqual(ids.slice(1))
    await issueKey(app, ops, "补签键")
  })

  it("管理员与普通成员都只能操作本人：看不到、删不掉、断不开他人的配置与密钥", async () => {
    const admin = cookieOf(auth, ADMIN)
    const member = cookieOf(auth, MEMBER)
    // 本用例自行准备：两人都已保存 Token，且名下没有其它密钥。
    await saveToken(app, admin, TOKENS[ADMIN])
    await saveToken(app, member, TOKENS[MEMBER])
    const memberKey = await issueKey(app, member, "成员的键")
    const adminKey = await issueKey(app, admin, "管理员的键")
    expect(await keyIds(app, member)).toEqual([memberKey.key.id])
    expect(await keyIds(app, admin)).toEqual([adminKey.key.id])
    // 管理员删成员的密钥：与不存在的密钥同形 404，不透露是否存在。
    const foreign = await adminInject(app, { method: "DELETE", url: `${KEYS_URL}/${memberKey.key.id}`, cookie: admin })
    const missing = await adminInject(app, { method: "DELETE", url: `${KEYS_URL}/${randomUUID()}`, cookie: admin })
    expect(foreign.statusCode).toBe(404)
    expect(foreign.json()).toEqual(missing.json())
    expect(await keyIds(app, member)).toEqual([memberKey.key.id])
    // 请求里没有任何可以指定账号的入口。
    const spoof = await adminInject(app, { method: "PUT", cookie: admin, payload: { token: TOKENS[ADMIN], accountId: MEMBER } })
    expect(spoof.statusCode).toBe(400)
    expect(spoof.json().code).toBe("invalid_request")
    // 成员断开只影响自己；成员的测试发送用的是成员自己的 Token。
    expect((await adminInject(app, { method: "DELETE", cookie: member })).statusCode).toBe(200)
    expect((await adminInject(app, { method: "GET", cookie: admin })).json().connection.configured).toBe(true)
    expect(await keyIds(app, member)).toEqual([])
    await saveToken(app, member, TOKENS[MEMBER])
    await adminInject(app, { method: "POST", url: TEST_URL, cookie: member, payload: { confirm: true, request_id: randomUUID(), recipient: SOMEONE } })
    expect(upstream.calls.at(-1)).toEqual({ token: TOKENS[MEMBER], text: XIAOLUBAN_TEST_MESSAGE, recipient: SOMEONE })
  })

  it("管理写操作审计：类别为外部集成，只记本人的账号标识、固定动作与结果，不含 Token、密钥名称或原始输入", async () => {
    const peer = cookieOf(auth, PEER)
    // 只看本用例新增的记录。
    const start = readAdminAudit(base, 10_000).length
    const added = () => readAdminAudit(base, 10_000).slice(start)
    const mine = () => added().filter((record) => record.category === "外部集成")

    // 没有账号身份的请求（未登录、仅全局 Bearer、未完成首次改密）不留审计。
    await adminInject(app, { method: "PUT", payload: { token: TOKENS[PEER] } })
    await adminInject(app, { method: "PUT", headers: bearer(SHARED_ADMIN_TOKEN), payload: { token: TOKENS[PEER] } })
    await adminInject(app, { method: "POST", url: KEYS_URL, headers: { cookie: cookieOf(auth, FRESH) }, payload: { name: "PROBE-KEY-NAME-3c" } })
    expect(mine()).toEqual([])

    await saveToken(app, peer, TOKENS[PEER])
    const issued = await issueKey(app, peer, "PROBE-KEY-NAME-3c")
    // 被拒绝的写操作同样留痕：结果是固定文案或固定错误码，不含原始输入。
    const rawId = randomUUID()
    const rejected: Array<{ call: AdminCall; status: number; scope: string }> = [
      { call: { method: "PUT", cookie: peer, payload: { token: TOKENS[PEER], note: "PROBE-INPUT-3c" } }, status: 400, scope: "请求被拒绝" },
      { call: { method: "PUT", cookie: peer, payload: { token: "PROBE-TOKEN-3c has space" } }, status: 400, scope: "integration_token_invalid" },
      { call: { method: "POST", url: KEYS_URL, cookie: peer, payload: { name: "PROBE-KEY-NAME-3c\n第二行" } }, status: 400, scope: "integration_key_name_invalid" },
      { call: { method: "DELETE", url: `${KEYS_URL}/${rawId}`, cookie: peer }, status: 404, scope: "integration_key_not_found" },
    ]
    for (const { call, status, scope } of rejected) {
      const res = await adminInject(app, call)
      expect(res.statusCode).toBe(status)
      expect(mine().at(-1)).toMatchObject({ operator: usernameOf(PEER), target: "account-4", scope, allowed: false })
    }
    expect((await adminInject(app, { method: "DELETE", url: `${KEYS_URL}/${issued.key.id}`, cookie: peer })).statusCode).toBe(200)
    expect((await adminInject(app, { method: "DELETE", cookie: peer })).statusCode).toBe(200)
    // 只读操作不在审计范围内。
    const writes = mine().length
    await adminInject(app, { method: "GET", cookie: peer })
    expect(mine().length).toBe(writes)

    const records = mine()
    expect(records.map((record) => [record.action, record.scope, record.allowed])).toEqual([
      ["token-save", "操作完成", true],
      ["mcp-key-issue", "操作完成", true],
      ["token-save", "请求被拒绝", false],
      ["token-save", "integration_token_invalid", false],
      ["mcp-key-issue", "integration_key_name_invalid", false],
      ["mcp-key-revoke", "integration_key_not_found", false],
      ["mcp-key-revoke", "操作完成", true],
      ["token-disconnect", "操作完成", true],
    ])
    for (const record of records) {
      expect(record.operator).toBe(usernameOf(PEER))
      expect(record.target).toBe("account-4")
      expect(Object.keys(record).sort()).toEqual(["action", "allowed", "category", "operator", "scope", "target", "ts"])
    }
    // 审计里没有 Token、密钥明文、密钥名称、原始输入，也没有其它账号。
    const text = JSON.stringify(added())
    for (const secret of [TOKENS[PEER], issued.token, "PROBE-KEY-NAME-3c", "PROBE-INPUT-3c", "PROBE-TOKEN-3c", rawId, usernameOf(ADMIN), usernameOf(MEMBER)]) {
      expect(text, secret).not.toContain(secret)
    }
  })
})

describe("MCP 协议（官方 SDK 客户端，回环入口）：发送、重复、严格入参与密钥失效", () => {
  let auth: AuthService
  let upstream: SyntheticUpstream
  let service: XiaolubanService
  let admin: FastifyInstance
  let mcp: McpEntry
  const keys = {} as Record<TokenId, IssuedKey>

  beforeAll(async () => {
    const base = makeBase("mcp")
    const dir = path.join(base, CONFIG_DIR_NAME)
    auth = new AuthService({ dir, env: {} })
    upstream = new SyntheticUpstream()
    service = newService(dir, auth, upstream.handler)
    admin = await bareAdminApp(base, auth, service)
    mcp = await startLoopbackMcp(service, new McpRateLimiter(1000))
    for (const id of ALL) {
      const cookie = cookieOf(auth, id)
      await saveToken(admin, cookie, TOKENS[id])
      keys[id] = await issueKey(admin, cookie, `账号 ${id} 的键`)
    }
  })

  afterAll(async () => { await Promise.all([mcp.app.close(), admin.close()]) })

  const call = (client: Client, args: Record<string, unknown>) => client.callTool({ name: TOOL, arguments: args })
  const validArgs = () => ({ text: "集成测试消息：仅回环", confirm: true, request_id: randomUUID() })

  it("初始化后 listTools 恰好暴露 send_welink_message；入参是正文、确认、编号与可选的收件人；说明里没有固定收件人", async () => {
    const client = await connectMcp(mcp.url, keys[ADMIN].token)
    try {
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name)).toEqual([TOOL])
      const schema = tools[0]!.inputSchema
      expect(schema.additionalProperties).toBe(false)
      // recipient 可选：不传时默认为调用者本人工号。
      expect(schema.required).toEqual(["text", "confirm", "request_id"])
      const properties = schema.properties as Record<string, Record<string, unknown>>
      expect(Object.keys(properties).sort()).toEqual(["confirm", "recipient", "request_id", "text"])
      expect(properties.recipient).toMatchObject({ type: "string" })
      // 说明：收件人默认为调用者本人工号、可指定他人；发送前须展示收件人与完整正文并取得确认；
      // 不再出现“仅给某个固定收件人”的表述；request_id、不自动重发、已受理不代表已送达的语义保留。
      const description = String(tools[0]!.description)
      expect(description).not.toMatch(/h00914276|仅给/)
      expect(description).toContain("收件人默认为调用者本人工号、可指定他人")
      expect(description).toContain("向用户展示收件人与完整正文并取得确认")
      expect(description).toContain("request_id")
      expect(description).toContain("不要自动重发")
      expect(description).toContain("不代表已送达")
      // 这是一次不可撤回的对外发送：如实标注为有副作用。
      expect(tools[0]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true })
    } finally { await client.close() }
  })

  it("发送：确认后把密钥所属账号的 Token、正文与收件人交给上游；三种结局分别回报，上游异常内容不回显", async () => {
    const client = await connectMcp(mcp.url, keys[MEMBER].token)
    try {
      const accepted = await call(client, validArgs())
      expect(isErrorOf(accepted)).toBe(false)
      expect(payloadOf(accepted)).toEqual({ ok: true, outcome: "accepted", replayed: false, message: expect.any(String) })
      expect(upstream.calls.at(-1)).toEqual({ token: TOKENS[MEMBER], text: "集成测试消息：仅回环", recipient: usernameOf(MEMBER) })
      upstream.outcome = "rejected"
      const rejected = await call(client, validArgs())
      expect(isErrorOf(rejected)).toBe(true)
      expect(payloadOf(rejected)).toEqual({ ok: false, outcome: "rejected", replayed: false, message: expect.any(String) })
      // 上游抛出的任何内容（地址、返回正文、异常信息）都不进入响应。
      const detail = "UPSTREAM-INTERNAL-DETAIL-9c1d"
      upstream.outcome = new Error(detail)
      const unknown = await call(client, validArgs())
      expect(isErrorOf(unknown)).toBe(true)
      expect(payloadOf(unknown)).toEqual({ ok: false, outcome: "unknown", replayed: false, message: expect.any(String) })
      expect(JSON.stringify(unknown)).not.toContain(detail)
      expect(JSON.stringify(unknown)).not.toContain(TOKENS[MEMBER])
    } finally {
      await client.close()
      upstream.outcome = "accepted"
    }
    // 每把密钥只代表签发它的账号：管理员密钥使用管理员自己的 Token，缺省收件人也是管理员自己的用户名。
    const asAdmin = await connectMcp(mcp.url, keys[ADMIN].token)
    try { await call(asAdmin, { ...validArgs(), text: "管理员的发送" }) } finally { await asAdmin.close() }
    expect(upstream.calls.at(-1)).toEqual({ token: TOKENS[ADMIN], text: "管理员的发送", recipient: usernameOf(ADMIN) })
  })

  it("收件人是请求级的：不传 recipient 时默认为密钥所属账号的用户名；显式指定时按指定发送（去掉首尾空白）", async () => {
    const before = upstream.calls.length
    const asMember = await connectMcp(mcp.url, keys[MEMBER].token)
    try {
      expect(payloadOf(await call(asMember, validArgs()))).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
    } finally { await asMember.close() }
    expect(upstream.calls.at(-1)).toEqual({ token: TOKENS[MEMBER], text: validArgs().text, recipient: usernameOf(MEMBER) })
    const asOps = await connectMcp(mcp.url, keys[OPS].token)
    try {
      expect(payloadOf(await call(asOps, { ...validArgs(), recipient: `  ${SOMEONE}  ` }))).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
    } finally { await asOps.close() }
    expect(upstream.calls.at(-1)).toEqual({ token: TOKENS[OPS], text: validArgs().text, recipient: SOMEONE })
    expect(upstream.calls.length).toBe(before + 2)
  })

  it("重复 request_id：返回已入账的结局且不重发；同一编号换了内容被拒；新编号才再次发送", async () => {
    const client = await connectMcp(mcp.url, keys[ADMIN].token)
    try {
      const args = { text: "幂等验证", confirm: true, request_id: randomUUID() }
      const before = upstream.calls.length
      expect(payloadOf(await call(client, args))).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
      const again = await call(client, args)
      expect(isErrorOf(again)).toBe(false)
      expect(payloadOf(again)).toMatchObject({ ok: true, outcome: "accepted", replayed: true })
      expect(upstream.calls.length).toBe(before + 1)
      // 同一编号换了内容：多半是调用方弄错了，不能冒充重放，也不发送。
      const conflict = await call(client, { ...args, text: "PROBE-TEXT-4d 换过的正文" })
      expect(isErrorOf(conflict)).toBe(true)
      expect(payloadOf(conflict).code).toBe("integration_request_conflict")
      expect(JSON.stringify(conflict)).not.toContain("PROBE-TEXT-4d")
      expect(upstream.calls.length).toBe(before + 1)
      expect(payloadOf(await call(client, { ...args, request_id: randomUUID() }))).toMatchObject({ ok: true, replayed: false })
      expect(upstream.calls.length).toBe(before + 2)
      // 结果未确认的发送重复提交：只回放“仍未确认”，不自动重发。
      upstream.outcome = new Error("UPSTREAM-INTERNAL-DETAIL-9c1d")
      const uncertain = { text: "未确认验证", confirm: true, request_id: randomUUID() }
      expect(payloadOf(await call(client, uncertain))).toMatchObject({ ok: false, outcome: "unknown", replayed: false })
      expect(payloadOf(await call(client, uncertain))).toMatchObject({ ok: false, outcome: "unknown", replayed: true })
      expect(upstream.calls.length).toBe(before + 3)
    } finally {
      upstream.outcome = "accepted"
      await client.close()
    }
  })

  it("同一 request_id 换收件人：不重复发送，按 integration_request_conflict 拒绝；换新编号才发给新收件人", async () => {
    const client = await connectMcp(mcp.url, keys[ADMIN].token)
    try {
      const args = { text: "换收件人验证", confirm: true, request_id: randomUUID(), recipient: SOMEONE }
      const before = upstream.calls.length
      expect(payloadOf(await call(client, args))).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
      // 同一编号换成另一个显式收件人：收件人与登记时不同，不能冒充重放，也不发送。
      const swapped = await call(client, { ...args, recipient: "h00900003" })
      expect(isErrorOf(swapped)).toBe(true)
      expect(payloadOf(swapped).code).toBe("integration_request_conflict")
      // 同一编号不传 recipient（即默认收件人）：同样与登记时的收件人不同，同样被拒。
      const omitted = await call(client, { text: args.text, confirm: true, request_id: args.request_id })
      expect(isErrorOf(omitted)).toBe(true)
      expect(payloadOf(omitted).code).toBe("integration_request_conflict")
      expect(upstream.calls.length).toBe(before + 1)
      // 换收件人需换 request_id：新编号才真正发给新收件人。
      expect(payloadOf(await call(client, { ...args, request_id: randomUUID(), recipient: "h00900003" }))).toMatchObject({ ok: true, replayed: false })
      expect(upstream.calls.length).toBe(before + 2)
      expect(upstream.calls.slice(before)).toEqual([
        { token: TOKENS[ADMIN], text: args.text, recipient: SOMEONE },
        { token: TOKENS[ADMIN], text: args.text, recipient: "h00900003" },
      ])
    } finally { await client.close() }
  })

  it("严格入参：缺确认、非 true、非 UUID v4 编号、类型不对的 recipient、未知字段、非法正文都被拒，且不触发上游", async () => {
    const client = await connectMcp(mcp.url, keys[ADMIN].token)
    try {
      const valid = validArgs()
      const rejectedByShape: unknown[] = [
        { ...valid, confirm: false },
        { ...valid, confirm: "true" },
        { text: valid.text, request_id: valid.request_id },
        { ...valid, request_id: NIL_UUID },
        { ...valid, request_id: NOT_VERSION_4 },
        { ...valid, request_id: NOT_VARIANT_8_TO_B },
        { ...valid, request_id: "not-a-uuid" },
        // recipient 是可选的字符串：其它类型（含 null）与其它名字的字段都不接受。
        { ...valid, recipient: null },
        { ...valid, recipient: 42 },
        { ...valid, to: "PROBE-RECIPIENT-6e" },
        { ...valid, text: "字".repeat(XIAOLUBAN_TEXT_MAX + 1) },
        { ...valid, text: 42 },
        // 空正文在入口的数据模式处即被拒绝。
        { ...valid, text: "" },
      ]
      // 这些正文能通过入口的数据模式，由核心在发送前判为非法。
      const rejectedByText: unknown[] = [
        { ...valid, text: " \n\t " },
        { ...valid, text: "PROBE-TEXT-7f\u0000" },
        { ...valid, text: "\ud800" },
      ]
      const before = upstream.calls.length
      for (const args of rejectedByShape) {
        const result = await call(client, args as Record<string, unknown>)
        expect(isErrorOf(result), JSON.stringify(args)).toBe(true)
        expect(payloadOf(result)).toMatchObject({ ok: false, code: "invalid_request" })
      }
      for (const args of rejectedByText) {
        const result = await call(client, args as Record<string, unknown>)
        expect(isErrorOf(result), JSON.stringify(args)).toBe(true)
        expect(payloadOf(result)).toMatchObject({ ok: false, code: "integration_text_invalid" })
      }
      // 错误响应不回显提交的内容。
      const unknownTool = await client.callTool({ name: "send_message", arguments: valid })
      expect(isErrorOf(unknownTool)).toBe(true)
      expect(payloadOf(unknownTool).code).toBe("tool_not_found")
      expect(upstream.calls.length).toBe(before)
    } finally { await client.close() }
  })

  it("收件人传了就必须合规：空、纯空白、带空格、带 @、超长、含中文一律 invalid_request（固定文案，不回显），不触发上游", async () => {
    const client = await connectMcp(mcp.url, keys[ADMIN].token)
    try {
      const before = upstream.calls.length
      for (const recipient of ["", "   ", "z00 99999", "PROBE-RECIPIENT-6e@example.com", "z".repeat(33), "张三"]) {
        const result = await call(client, { ...validArgs(), recipient })
        expect(isErrorOf(result), JSON.stringify(recipient)).toBe(true)
        expect(payloadOf(result)).toEqual({ ok: false, code: "invalid_request", error: "收件人格式无效：须为 3 到 32 位英文字母或数字（工号）" })
        expect(JSON.stringify(result)).not.toContain("PROBE-RECIPIENT-6e")
        expect(JSON.stringify(result)).not.toContain("张三")
      }
      expect(upstream.calls.length).toBe(before)
    } finally { await client.close() }
  })

  it("正文上限按 Unicode 码点计：6000 个 emoji 可以发送，6001 个被拒绝", async () => {
    // 独立签发一把密钥：不与其它用例共用账号的发送额度。
    const edge = await issueKey(admin, cookieOf(auth, OPS), "正文边界用键")
    const client = await connectMcp(mcp.url, edge.token)
    try {
      // 工具对外声明的上限仍是 6000（JSON Schema 的长度按码点计）。
      const tool = (await client.listTools()).tools[0]!
      expect((tool.inputSchema.properties as Record<string, Record<string, unknown>>).text).toMatchObject({ minLength: 1, maxLength: XIAOLUBAN_TEXT_MAX })
      // 每个 emoji 是 1 个码点、2 个 UTF-16 单元、4 个 UTF-8 字节。
      const emoji = "\u{1F600}"
      const atLimit = emoji.repeat(XIAOLUBAN_TEXT_MAX)
      const before = upstream.calls.length
      const accepted = await call(client, { text: atLimit, confirm: true, request_id: randomUUID() })
      expect(isErrorOf(accepted)).toBe(false)
      expect(payloadOf(accepted)).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
      expect(upstream.calls.length).toBe(before + 1)
      expect(upstream.calls.at(-1)?.text).toBe(atLimit)
      const over = await call(client, { text: emoji.repeat(XIAOLUBAN_TEXT_MAX + 1), confirm: true, request_id: randomUUID() })
      expect(isErrorOf(over)).toBe(true)
      expect(payloadOf(over)).toMatchObject({ ok: false, code: "invalid_request" })
      expect(upstream.calls.length).toBe(before + 1)
    } finally { await client.close() }
  })

  it("入口安全：只认 Bearer 小鲁班密钥；GET/DELETE 405；批量与超大请求体拒绝；异源被拒；局域网可达但需密钥", async () => {
    const key = keys[ADMIN].token
    // 只认 Bearer 小鲁班密钥：其它任何凭据都是 401，响应固定文案。
    const stranger = "SYNTHETIC-UNKNOWN-KEY-PROBE"
    const unauthorized = [
      {},
      bearer(SHARED_ADMIN_TOKEN),
      { cookie: cookieOf(auth, ADMIN) },
      { authorization: `Basic ${Buffer.from(`${usernameOf(ADMIN)}:pw-1`).toString("base64")}` },
      bearer(`smcp_${"x".repeat(43)}`),
      bearer(`${XIAOLUBAN_MCP_TOKEN_PREFIX}${"x".repeat(43)}`),
      bearer(stranger),
    ]
    for (const headers of unauthorized) {
      const res = await postInitialize(mcp.app, mcp.port, headers)
      expect(res.status, JSON.stringify(headers)).toBe(401)
      expect(res.headers["www-authenticate"]).toBe("Bearer")
      expect(res.body).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "无效的 MCP 密钥", data: { code: "unauthorized" } } })
      expect(JSON.stringify(res.body)).not.toContain(stranger)
    }
    // Bearer 方案名大小写不敏感。
    expect((await postInitialize(mcp.app, mcp.port, { authorization: `bearer ${key}` })).status).toBe(200)
    // GET/DELETE 一律 405，并声明只允许 POST。
    for (const method of ["GET", "DELETE"] as const) {
      const res = await mcp.app.inject({ method, url: XIAOLUBAN_MCP_PATH, headers: { host: `127.0.0.1:${mcp.port}`, ...bearer(key) } })
      expect(res.statusCode).toBe(405)
      expect(res.headers["allow"]).toBe("POST")
      expect((res.json() as RpcFailure).error.data.code).toBe("method_not_allowed")
    }
    const post = (payload: string, headers: Record<string, string> = {}, remoteAddress?: string) => mcp.app.inject({
      method: "POST", url: XIAOLUBAN_MCP_PATH, payload,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: `127.0.0.1:${mcp.port}`, ...bearer(key), ...headers },
      ...(remoteAddress ? { remoteAddress } : {}),
    })
    // 一个请求只处理一条消息：批量数组与非对象消息都被拒绝，不能绕过按请求限流。
    const batch = await post(JSON.stringify([initializeMessage(), initializeMessage()]))
    expect(batch.statusCode).toBe(400)
    expect((batch.json() as RpcFailure).error).toMatchObject({ code: -32600, data: { code: "invalid_request" } })
    expect((await post("null")).statusCode).toBe(400)
    // 请求体上限 64 KiB。
    const huge = await post(JSON.stringify({ ...initializeMessage(), params: { pad: "x".repeat(70 * 1024) } }))
    expect(huge.statusCode).toBe(413)
    expect((huge.json() as RpcFailure).error.data.code).toBe("request_too_large")
    // 明文入口经使用者确认对局域网开放：伪装 Host / 非回环来源不再 404，但仍需有效密钥（此处带密钥 → 200）。
    for (const [headers, remoteAddress] of [
      [{ host: "xiaoluban.example:443" }, undefined], [{ host: "10.0.0.8:3111" }, undefined], [{}, "10.0.0.9"],
    ] as Array<[Record<string, string>, string | undefined]>) {
      const res = await post(JSON.stringify(initializeMessage()), headers, remoteAddress)
      expect(res.statusCode, JSON.stringify(headers)).toBe(200)
    }
    // 非回环来源不带密钥：401（入口开放但权限仍由密钥把关）。
    const lanNoKey = await mcp.app.inject({
      method: "POST", url: XIAOLUBAN_MCP_PATH, payload: JSON.stringify(initializeMessage()),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "10.0.0.8:3111" },
      remoteAddress: "10.0.0.9",
    })
    expect(lanNoKey.statusCode).toBe(401)
    // 异源：Origin 与访问地址不同源，或浏览器标记为跨站。
    const foreign: Array<Record<string, string>> = [{ origin: "http://evil.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]
    for (const headers of foreign) {
      const res = await post(JSON.stringify(initializeMessage()), headers)
      expect(res.statusCode, JSON.stringify(headers)).toBe(403)
      expect((res.json() as RpcFailure).error.data.code).toBe("origin_rejected")
    }
    // 入口路径精确匹配：尾斜杠或查询串都不是同一个入口。
    for (const url of [`${XIAOLUBAN_MCP_PATH}/`, `${XIAOLUBAN_MCP_PATH}?probe=1`]) {
      const res = await mcp.app.inject({ method: "POST", url, headers: { host: `127.0.0.1:${mcp.port}`, ...bearer(key) }, payload: JSON.stringify(initializeMessage()) })
      expect(res.statusCode, url).toBe(404)
    }
    // 对照：不带 Origin（本地客户端）或同源 Origin 都放行。
    expect((await post(JSON.stringify(initializeMessage()))).statusCode).toBe(200)
    expect((await post(JSON.stringify(initializeMessage()), { origin: `http://127.0.0.1:${mcp.port}` })).statusCode).toBe(200)
  })

  it("限流：每个账号每分钟 20 次请求；超限 429 并带 retry-after；其它账号不受影响；窗口过后恢复", async () => {
    let clock = 1_000_000
    const limited = await startLoopbackMcp(service, new McpRateLimiter(20, 60_000, () => clock))
    try {
      let last = await postInitialize(limited.app, limited.port, bearer(keys[PEER].token))
      for (let i = 1; i < 20; i++) last = await postInitialize(limited.app, limited.port, bearer(keys[PEER].token))
      expect(last.status).toBe(200)
      const blocked = await postInitialize(limited.app, limited.port, bearer(keys[PEER].token))
      expect(blocked.status).toBe(429)
      expect(blocked.headers["retry-after"]).toBe("60")
      expect((blocked.body as RpcFailure).error.data.code).toBe("rate_limited")
      // 限流按账号计：另一个账号照常。
      expect((await postInitialize(limited.app, limited.port, bearer(keys[OPS].token))).status).toBe(200)
      // 窗口过后恢复。
      clock += 60_001
      expect((await postInitialize(limited.app, limited.port, bearer(keys[PEER].token))).status).toBe(200)
    } finally { await limited.app.close() }
  })

  it("回环入口没有总量闸门：大量未带凭据的请求始终 401，之后有效密钥照常使用", async () => {
    for (let i = 0; i < 300; i++) {
      expect((await postInitialize(mcp.app, mcp.port)).status, `第 ${i + 1} 个`).toBe(401)
    }
    expect((await postInitialize(mcp.app, mcp.port, bearer(keys[OPS].token))).status).toBe(200)
  })

  it("撤销密钥后立即失效：入口 401，官方客户端无法初始化", async () => {
    const cookie = cookieOf(auth, ADMIN)
    const spare = await issueKey(admin, cookie, "待撤销的键")
    expect((await postInitialize(mcp.app, mcp.port, bearer(spare.token))).status).toBe(200)
    expect((await adminInject(admin, { method: "DELETE", url: `${KEYS_URL}/${spare.key.id}`, cookie })).statusCode).toBe(200)
    expect((await postInitialize(mcp.app, mcp.port, bearer(spare.token))).status).toBe(401)
    await expect(connectMcp(mcp.url, spare.token)).rejects.toThrow()
  })

  it("本人改密后旧密钥失效；用保留下来的会话重新签发的新密钥才可用", async () => {
    const stale = keys[MEMBER].token
    const session = auth.createSession(MEMBER)
    const cookie = `${SESSION_COOKIE}=${session.token}`
    expect(auth.changePassword(MEMBER, "pw-2", "pw-2-renewed", session.token)).toBe("ok")
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
    await expect(connectMcp(mcp.url, stale)).rejects.toThrow()
    expect(await keyIds(admin, cookie)).toEqual([])
    const renewed = await connectMcp(mcp.url, (await issueKey(admin, cookie, "改密后重新签发")).token)
    await renewed.close()
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
  })

  it("管理员重置密码后旧密钥失效；完成首次改密后须重新签发，旧密钥不复活", async () => {
    const stale = keys[PEER].token
    const reset = auth.resetPlatformPassword(PEER)
    if (!reset.ok) throw new Error("合成账号重置密码失败")
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
    // 用一次性初始密码建立的会话受首次改密门禁：不能管理集成。
    const gated = await adminInject(admin, { method: "GET", cookie: cookieOf(auth, PEER) })
    expect(gated.statusCode).toBe(403)
    expect(gated.json().code).toBe("password_change_required")
    expect(auth.changePassword(PEER, reset.initialPassword, "pw-4-after-reset")).toBe("ok")
    const cookie = cookieOf(auth, PEER)
    expect(await keyIds(admin, cookie)).toEqual([])
    const reissued = await connectMcp(mcp.url, (await issueKey(admin, cookie, "重置后重新签发")).token)
    await reissued.close()
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
  })

  it("停用后旧密钥失效；重新启用也不会复活旧密钥", async () => {
    const stale = keys[OPS].token
    expect(auth.setPlatformUserEnabled(OPS, false, ADMIN)).toMatchObject({ ok: true })
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
    expect(auth.setPlatformUserEnabled(OPS, true, ADMIN)).toMatchObject({ ok: true })
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
    const cookie = cookieOf(auth, OPS)
    expect(await keyIds(admin, cookie)).toEqual([])
    const reissued = await connectMcp(mcp.url, (await issueKey(admin, cookie, "启用后重新签发")).token)
    await reissued.close()
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
  })

  it("更换或断开连接会撤销密钥；重新保存（即使 Token 相同）后旧密钥同样不会复活", async () => {
    const cookie = cookieOf(auth, ADMIN)
    const stale = keys[ADMIN].token
    const swapped = "synthetic-upstream-token-admin-0001-swapped"
    await saveToken(admin, cookie, swapped)
    expect((await postInitialize(mcp.app, mcp.port, bearer(stale))).status).toBe(401)
    expect(await keyIds(admin, cookie)).toEqual([])
    const afterSwap = await issueKey(admin, cookie, "更换后签发")
    const client = await connectMcp(mcp.url, afterSwap.token)
    try { await call(client, { ...validArgs(), text: "更换后的发送" }) } finally { await client.close() }
    expect(upstream.calls.at(-1)).toEqual({ token: swapped, text: "更换后的发送", recipient: usernameOf(ADMIN) })
    // 断开：当前密钥随之失效；重新保存开启新的连接代次。
    expect((await adminInject(admin, { method: "DELETE", cookie })).statusCode).toBe(200)
    expect((await postInitialize(mcp.app, mcp.port, bearer(afterSwap.token))).status).toBe(401)
    await saveToken(admin, cookie, swapped)
    for (const token of [stale, afterSwap.token]) {
      expect((await postInitialize(mcp.app, mcp.port, bearer(token))).status).toBe(401)
    }
    expect(await keyIds(admin, cookie)).toEqual([])
    // 再保存一次相同的 Token 同样按更换处理：刚才那一把随之失效。
    const reconnected = await issueKey(admin, cookie, "重新连接后签发")
    expect((await postInitialize(mcp.app, mcp.port, bearer(reconnected.token))).status).toBe(200)
    await saveToken(admin, cookie, swapped)
    expect((await postInitialize(mcp.app, mcp.port, bearer(reconnected.token))).status).toBe(401)
  })
})

describe("新旧凭据隔离：三个 MCP 入口注册在同一应用时各认各的密钥", () => {
  let app: FastifyInstance
  let auth: AuthService
  let stub: W3DirectoryStub
  let xiaolubanToken: string
  let legacySecret: string
  let pushToken: string

  beforeAll(async () => {
    const base = makeBase("coexist")
    const dir = path.join(base, CONFIG_DIR_NAME)
    auth = new AuthService({ dir, env: {} })
    const service = newService(dir, auth, null)
    // 推送入口需要员工目录：用本地桩服务与合成人员，绝不触网。
    stub = new W3DirectoryStub([{ name: "张三", employeeNo: "90001", account: "t00900001", active: true }])
    writeFileSync(path.join(dir, W3_COOKIE_FILE), STUB_COOKIE)
    const push = new MessagePushService({
      baseDir: base, mode: "outbox", messenger: new Messenger(new OutboxTransport(null)),
      directory: new W3EmployeeDirectory({ baseDir: base, url: await stub.start(), cacheTtlMs: 0, maxConcurrent: 8 }),
    })
    app = Fastify()
    await registerAdminRoutes(app, productionAdminDeps(base, auth, service))
    await registerMcpMessageRoutes(app, { baseDir: base, auth, push })
    registerXiaolubanMcpRoutes(app, { service, limiter: new McpRateLimiter(1000) })
    const cookie = cookieOf(auth, ADMIN)
    await saveToken(app, cookie, TOKENS[ADMIN])
    xiaolubanToken = (await issueKey(app, cookie, "小鲁班键")).token
    const legacy = await app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers: { cookie }, payload: { name: "旧入口令牌" } })
    expect(legacy.statusCode).toBe(200)
    legacySecret = legacy.json().secret as string
    pushToken = new McpTokenStore(mcpTokensPath(base))
      .create({ name: "旧推送键", scope: "whitelist", recipients: ["t00900001"], createdBy: ADMIN }).token
  })

  afterAll(async () => {
    await app.close()
    await stub.stop()
  })

  it("三种凭据形态互不相同，并且各自只被自己的入口接受", async () => {
    expect(xiaolubanToken.startsWith(XIAOLUBAN_MCP_TOKEN_PREFIX)).toBe(true)
    expect(legacySecret.startsWith(MCP_TOKEN_PREFIX)).toBe(true)
    expect(pushToken.startsWith("smcp_")).toBe(true)
    const rpc = (url: string, headers: Record<string, string>) => app.inject({
      method: "POST", url, payload: JSON.stringify(initializeMessage()),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "127.0.0.1:3111", ...headers },
    })
    const status = async (url: string, headers: Record<string, string>) => (await rpc(url, headers)).statusCode
    // 小鲁班入口只认小鲁班密钥：旧令牌、推送密钥、全局 Bearer、Cookie 会话一律 401。
    expect(await status(XIAOLUBAN_MCP_PATH, bearer(xiaolubanToken))).toBe(200)
    for (const headers of [bearer(legacySecret), bearer(pushToken), bearer(SHARED_ADMIN_TOKEN), { cookie: cookieOf(auth, ADMIN) }]) {
      expect(await status(XIAOLUBAN_MCP_PATH, headers), JSON.stringify(headers)).toBe(401)
    }
    // 旧角色入口与推送入口都不认小鲁班密钥。
    expect(await status("/mcp", bearer(legacySecret))).toBe(200)
    expect(await status("/mcp", bearer(xiaolubanToken))).toBe(401)
    expect(await status("/mcp", bearer(pushToken))).toBe(401)
    expect(await status(PUSH_MCP_ENDPOINT, bearer(pushToken))).toBe(200)
    expect(await status(PUSH_MCP_ENDPOINT, bearer(xiaolubanToken))).toBe(401)
    expect(await status(PUSH_MCP_ENDPOINT, bearer(legacySecret))).toBe(401)
  })
})

describe("专用 HTTPS 监听：只挂一个路由，TLS 校验保持开启，Host 与同源校验", () => {
  let tls: SyntheticTls
  let auth: AuthService
  let upstream: SyntheticUpstream
  let service: XiaolubanService
  let admin: FastifyInstance
  let httpsApp: FastifyInstance
  let httpsPort: number
  let publicUrl: URL
  let loopback: McpEntry
  let key: IssuedKey

  beforeAll(async () => {
    tls = syntheticTls()
    const base = makeBase("https")
    const dir = path.join(base, CONFIG_DIR_NAME)
    auth = new AuthService({ dir, env: {} })
    upstream = new SyntheticUpstream()
    service = newService(dir, auth, upstream.handler)
    admin = await bareAdminApp(base, auth, service)
    httpsPort = await freePort()
    publicUrl = new URL(`https://127.0.0.1:${httpsPort}${XIAOLUBAN_MCP_PATH}`)
    httpsApp = createXiaolubanHttpsApp(
      { host: "127.0.0.1", port: httpsPort, url: publicUrl, cert: tls.cert, key: tls.key }, service, new McpRateLimiter(1000))
    await httpsApp.listen({ host: "127.0.0.1", port: httpsPort })
    const cookie = cookieOf(auth, ADMIN)
    await saveToken(admin, cookie, TOKENS[ADMIN])
    key = await issueKey(admin, cookie, "专用监听用键")
    // 对照用的回环入口：同一个服务，按回环规则校验。
    loopback = await startLoopbackMcp(service, new McpRateLimiter(1000))
  })

  afterAll(async () => { await Promise.all([httpsApp.close(), loopback.app.close(), admin.close()]) })

  /**
   * 经严格校验的 TLS 向专用监听发一条 initialize。默认带专用密钥并只信任测试 CA；
   * authenticated:false 表示不带任何凭据。
   */
  const post = (options: { headers?: Record<string, string>; authenticated?: boolean } = {}) => probeTls(httpsPort, XIAOLUBAN_MCP_PATH, tls.ca, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(options.authenticated === false ? {} : bearer(key.token)), ...options.headers,
    },
    body: JSON.stringify(initializeMessage()),
  })

  it("只挂一个路由：管理接口、旧入口、根路径与静态回退都不存在", async () => {
    for (const method of ["GET", "POST", "DELETE"] as const) {
      expect(httpsApp.hasRoute({ method, url: XIAOLUBAN_MCP_PATH })).toBe(true)
    }
    const absent = [
      ["GET", XIAOLUBAN_ADMIN_PATH], ["PUT", XIAOLUBAN_ADMIN_PATH], ["DELETE", XIAOLUBAN_ADMIN_PATH],
      ["POST", TEST_URL], ["POST", KEYS_URL], ["POST", "/mcp"], ["POST", PUSH_MCP_ENDPOINT],
      ["GET", "/"], ["GET", "/api/admin/health"], ["POST", "/api/auth/login"],
    ] as const
    for (const [method, url] of absent) {
      expect(httpsApp.hasRoute({ method, url }), `${method} ${url}`).toBe(false)
      expect(statusOf(await probeTls(httpsPort, url, tls.ca, { method })), `${method} ${url}`).toBe(404)
    }
  })

  it("TLS 校验没有被关闭：默认信任库与无关材料都被拒，只有合成测试 CA 能通过", async () => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...bearer(key.token) }
    const body = JSON.stringify(initializeMessage())
    // 系统默认信任库里没有这张合成 CA：握手阶段即被拒。
    expect(rejectionOf(await probeTls(httpsPort, XIAOLUBAN_MCP_PATH, undefined, { method: "POST", headers, body }))).toMatch(TLS_REJECTED)
    // 只信任一张无关证书同样被拒：不是关掉校验，而是只认测试 CA。
    expect(rejectionOf(await probeTls(httpsPort, XIAOLUBAN_MCP_PATH, tls.cert, { method: "POST", headers, body }))).toMatch(TLS_REJECTED)
    expect(statusOf(await probeTls(httpsPort, XIAOLUBAN_MCP_PATH, tls.ca, { method: "POST", headers, body }))).toBe(200)
  })

  it("官方 SDK 客户端经专用 HTTPS 完成初始化、列出、发送与重复；不传 recipient 时同样默认为密钥所属账号的用户名", async () => {
    const client = await connectMcp(publicUrl.href, key.token, strictTlsFetch(tls.ca))
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([TOOL])
      const before = upstream.calls.length
      const args = { text: "专用监听发送验证", confirm: true, request_id: randomUUID() }
      expect(payloadOf(await client.callTool({ name: TOOL, arguments: args }))).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
      expect(payloadOf(await client.callTool({ name: TOOL, arguments: args }))).toMatchObject({ ok: true, outcome: "accepted", replayed: true })
      expect(upstream.calls.length).toBe(before + 1)
      // 专用监听另行装配 MCP 路由：缺省收件人取自同一个服务实例上注入的账号查询，与回环入口行为一致。
      expect(upstream.calls.at(-1)).toEqual({ token: TOKENS[ADMIN], text: "专用监听发送验证", recipient: usernameOf(ADMIN) })
    } finally { await client.close() }
  })

  it("Host 必须与对外地址一致：伪造 Host 一律 404，即使密钥有效", async () => {
    expect(statusOf(await post())).toBe(200)
    for (const host of [`127.0.0.1:${httpsPort + 1}`, "127.0.0.1", "localhost", "xiaoluban.example", "xiaoluban.example:443"]) {
      expect(statusOf(await post({ headers: { host } })), host).toBe(404)
    }
  })

  it("异源拒绝：Origin 的协议或主机与对外地址不符、浏览器标记跨站，都是 403；同源放行", async () => {
    const foreign: Array<Record<string, string>> = [
      { origin: "https://evil.example" }, { origin: `http://127.0.0.1:${httpsPort}` },
      { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" },
    ]
    for (const headers of foreign) {
      expect(statusOf(await post({ headers })), JSON.stringify(headers)).toBe(403)
    }
    expect(statusOf(await post({ headers: { origin: publicUrl.origin } }))).toBe(200)
  })

  it("入口安全同样成立：只认 Bearer 小鲁班密钥；GET/DELETE 405", async () => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" }
    const body = JSON.stringify(initializeMessage())
    expect(statusOf(await post({ authenticated: false }))).toBe(401)
    expect(statusOf(await post({ headers: bearer(SHARED_ADMIN_TOKEN) }))).toBe(401)
    expect(statusOf(await post({ authenticated: false, headers: { cookie: cookieOf(auth, ADMIN) } }))).toBe(401)
    for (const method of ["GET", "DELETE"] as const) {
      expect(statusOf(await probeTls(httpsPort, XIAOLUBAN_MCP_PATH, tls.ca, { method, headers: bearer(key.token) }))).toBe(405)
    }
  })

  it("公网专用入口的来源闸门：同一来源每分钟 120 个请求，第 121 个 429 且不读取密钥表，即使带着有效密钥", async () => {
    // 独立的监听实例：闸门按实例在内存中计数，不与其它用例共用额度。
    const gatePort = await freePort()
    const gated = createXiaolubanHttpsApp(
      { host: "127.0.0.1", port: gatePort, url: new URL(`https://127.0.0.1:${gatePort}${XIAOLUBAN_MCP_PATH}`), cert: tls.cert, key: tls.key },
      service, new McpRateLimiter(1000))
    await gated.listen({ host: "127.0.0.1", port: gatePort })
    const authenticate = vi.spyOn(service, "authenticate")
    try {
      const send = (headers: Record<string, string> = {}) => probeTls(gatePort, XIAOLUBAN_MCP_PATH, tls.ca, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(initializeMessage()),
      })
      // 未带凭据的请求不读密钥表（始终 401），但同样计入本来源的额度。
      for (let i = 0; i < 120; i++) expect(statusOf(await send()), `第 ${i + 1} 个`).toBe(401)
      expect(authenticate).not.toHaveBeenCalled()
      // 第 121 个请求即使带着有效密钥，也被挡在读取密钥表之前。
      const blocked = await send(bearer(key.token))
      expect("status" in blocked).toBe(true)
      if (!("status" in blocked)) throw new Error("应当收到 HTTP 响应")
      expect(blocked.status).toBe(429)
      expect(blocked.headers["retry-after"]).toBeTruthy()
      expect(JSON.parse(blocked.text)).toMatchObject({ error: { data: { code: "rate_limited" } } })
      expect(authenticate).not.toHaveBeenCalled()
    } finally {
      authenticate.mockRestore()
      await gated.close()
    }
  }, 60_000)

  it("来源之间互不影响：来源只按真实连接地址区分（不看 X-Forwarded-For），被限流的来源不妨碍其它来源到达鉴权", async () => {
    const entry = await simulatedPublicEntry(service)
    const authenticate = vi.spyOn(service, "authenticate")
    try {
      // 来源 A：120 个请求通过闸门；期间不断更换 X-Forwarded-For 也不能扩大额度。
      for (let i = 0; i < 120; i++) {
        expect(await entry.post("10.0.0.1", { "x-forwarded-for": `10.9.${i >> 8}.${i & 255}` }), `第 ${i + 1} 个`).toBe(401)
      }
      expect(await entry.post("10.0.0.1")).toBe(429)
      expect(await entry.post("10.0.0.1", bearer(key.token))).toBe(429)
      expect(authenticate).not.toHaveBeenCalled()
      // 来源 B：独立计数，带着有效密钥的请求照常到达鉴权。
      expect(await entry.post("10.0.0.2", bearer(key.token))).toBe(200)
      expect(authenticate).toHaveBeenCalledTimes(1)
    } finally {
      authenticate.mockRestore()
      await entry.close()
    }
  }, 60_000)

  it("来源表有上限：记满 1024 个来源后只拒绝新来源，已有来源照常；表满时会先清理过期的来源", async () => {
    const entry = await simulatedPublicEntry(service)
    // 闸门按真实时钟计时：这里接管 Date.now，才能验证窗口过期后的清理。
    let now = Date.now()
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
    try {
      const source = (i: number) => `10.${(i >> 8) & 255}.${i & 255}.1`
      for (let i = 0; i < 1024; i++) expect(await entry.post(source(i)), `来源 ${i + 1}`).toBe(401)
      // 表已记满：新来源被拒绝，已有来源的额度不受影响。
      expect(await entry.post(source(1024))).toBe(429)
      expect(await entry.post(source(0))).toBe(401)
      // 窗口过后：表满时先清理过期的来源，新来源重新可以进入。
      now += 60_001
      expect(await entry.post(source(1024))).toBe(401)
    } finally {
      clock.mockRestore()
      await entry.close()
    }
  }, 60_000)

  it("IPv6 按规范化后的 /64 计数：同一 /64 内轮换地址共用一份额度，也只占来源表的一项；不同 /64 互相独立", async () => {
    const entry = await simulatedPublicEntry(service)
    try {
      // 同一 /64 内换了 120 个不同的地址，每个只发一次：合计仍是这一份额度。
      const rotated = (i: number) => `2001:db8:aa:bb::${i.toString(16)}`
      for (let i = 1; i <= 120; i++) expect(await entry.post(rotated(i)), `地址 ${i}`).toBe(401)
      expect(await entry.post(rotated(121))).toBe(429)
      expect(await entry.post("2001:db8:aa:bb:1:2:3:4")).toBe(429)
      // 不同 /64：独立计数，带着有效密钥的请求照常到达鉴权。
      expect(await entry.post("2001:db8:aa:bc::121", bearer(key.token))).toBe(200)
      // 轮换过的地址只占来源表的一项：其余来源仍可逐个登记，登记满之后新来源才被拒绝。
      for (let i = 0; i < 1022; i++) {
        expect(await entry.post(`2001:${(i >> 8) & 255}:${i & 255}:1::1`), `来源 ${i + 1}`).toBe(401)
      }
      expect(await entry.post("2001:db8:ff:ff::1")).toBe(429)
    } finally {
      await entry.close()
    }
  }, 60_000)

  it("IPv6 的不同写法得到同一个来源：压缩、完整、大写与前导零写法共用一份额度", async () => {
    const entry = await simulatedPublicEntry(service)
    try {
      // 三种写法是同一个地址：2001:db8:aa:bb::。
      const spellings = ["2001:db8:aa:bb::", "2001:0DB8:00AA:00BB:0000:0000:0000:0000", "2001:db8:aa:bb:0:0:0:0"]
      for (let i = 0; i < 120; i++) expect(await entry.post(spellings[i % 3]!), `第 ${i + 1} 个`).toBe(401)
      for (const spelling of spellings) expect(await entry.post(spelling), spelling).toBe(429)
      // 同一个 /64 里换了主机部分也一样；别的 /64 不受影响。
      expect(await entry.post("2001:DB8:AA:BB::FFFF")).toBe(429)
      expect(await entry.post("2001:db8:aa:bd::")).toBe(401)
    } finally {
      await entry.close()
    }
  }, 60_000)

  it("IPv4 仍按单个地址计数：IPv4 映射形式的 IPv6 按其中的 IPv4 地址计数，与对应的 IPv4 连接共用额度", async () => {
    const entry = await simulatedPublicEntry(service)
    try {
      for (let i = 0; i < 120; i++) expect(await entry.post("10.20.30.40")).toBe(401)
      // ::ffff:10.20.30.40 的点分写法与十六进制写法（::ffff:0a14:1e28）都是同一个 IPv4 来源。
      expect(await entry.post("::ffff:10.20.30.40")).toBe(429)
      expect(await entry.post("::ffff:0a14:1e28")).toBe(429)
      expect(await entry.post("::FFFF:0A14:1E28")).toBe(429)
      // 另一个 IPv4 地址独立计数，带着有效密钥的请求照常到达鉴权。
      expect(await entry.post("10.20.30.41", bearer(key.token))).toBe(200)
    } finally {
      await entry.close()
    }
  }, 60_000)

  it("明文入口对局域网开放（使用者确认）：仍需密钥；非回环来源按来源限流；回环来源不受来源额度限制", async () => {
    const host = `127.0.0.1:${loopback.port}`
    const inject = (headers: Record<string, string>, remoteAddress?: string) => loopback.app.inject({
      method: "POST", url: XIAOLUBAN_MCP_PATH, payload: JSON.stringify(initializeMessage()),
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", ...bearer(key.token), ...headers,
      },
      ...(remoteAddress ? { remoteAddress } : {}),
    })
    expect((await inject({ host })).statusCode).toBe(200)
    // 入口不再按 Host / 来源拒绝：伪装 Host、非回环来源带有效密钥都可达。
    for (const forged of ["xiaoluban.example:443", "10.0.0.8:3111"]) {
      expect((await inject({ host: forged })).statusCode, forged).toBe(200)
    }
    expect((await inject({ host }, "10.0.0.9")).statusCode).toBe(200)
    expect((await httpProbe(loopback.port, { ...bearer(key.token), host: "xiaoluban.example:443" })).status).toBe(200)
    expect((await httpProbe(loopback.port, bearer(key.token))).status).toBe(200)
    // 非回环来源不带密钥：401；且该来源受每分钟 120 的来源闸门约束。
    const noKey = (remote: string) => loopback.app.inject({
      method: "POST", url: XIAOLUBAN_MCP_PATH, payload: JSON.stringify(initializeMessage()),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "10.0.0.8:3111" },
      remoteAddress: remote,
    })
    expect((await noKey("10.0.0.9")).statusCode).toBe(401)
    for (let i = 0; i < 120; i++) expect((await noKey("10.0.0.77")).statusCode).toBe(401)
    expect((await noKey("10.0.0.77")).statusCode).toBe(429)
    // 回环来源不占来源额度：连续多次仍到达鉴权（带密钥 200）。
    for (let i = 0; i < 130; i++) expect((await inject({ host })).statusCode).toBe(200)
  })
})

describe("专用监听的配置读取与生产装配（startServers）", () => {
  const RESERVED = [DEV_DEFAULT_PORTS.callback, DEV_DEFAULT_PORTS.admin, DEV_DEFAULT_PORTS.ui, 4080]
  const ENV_KEYS = [
    "SMBOT_XIAOLUBAN_MCP_HTTPS", "SMBOT_XIAOLUBAN_MCP_BIND", "SMBOT_XIAOLUBAN_MCP_PORT",
    "SMBOT_XIAOLUBAN_MCP_URL", "SMBOT_XIAOLUBAN_MCP_CERT_FILE", "SMBOT_XIAOLUBAN_MCP_KEY_FILE",
  ] as const
  type EnvPatch = Partial<Record<(typeof ENV_KEYS)[number], string>>

  /** 临时设置与小鲁班监听有关的环境变量，结束后恢复原值（不影响其它用例）。 */
  async function withEnv<T>(patch: EnvPatch, run: () => Promise<T>): Promise<T> {
    const original = ENV_KEYS.map((name) => [name, process.env[name]] as const)
    for (const name of ENV_KEYS) delete process.env[name]
    Object.assign(process.env, patch)
    try {
      return await run()
    } finally {
      for (const name of ENV_KEYS) delete process.env[name]
      for (const [name, value] of original) if (value !== undefined) process.env[name] = value
    }
  }

  /**
   * 准备与生产相同的装配参数但不启动：真实监听空闲端口；上游用替身，不读取环境里的上游地址。
   * 返回启动函数，启动失败的场景也能拿到各端口，用来核对它们确已关闭。
   */
  async function prepareAssembly(upstream: XiaolubanUpstream, tag: string, host = "127.0.0.1") {
    const base = makeBase(tag)
    const loader = new ConfigLoader(base)
    loader.load()
    const auth = new AuthService({ dir: path.join(base, CONFIG_DIR_NAME), env: {} })
    const ports = {
      host, callback: await freePort(), admin: await freePort(), ui: await freePort(),
      connectGateway: false, wsUrl: "ws://127.0.0.1:4180",
    }
    const start = () => startServers({
      ports,
      admin: { baseDir: base, loader, token: SHARED_ADMIN_TOKEN, ports, hostDiagnostics: false as const, auth, env: {}, accessPolicy: () => loader.accessPolicy() },
      callback: { disabled: true },
      xiaolubanUpstream: upstream,
    })
    return { start, auth, ports }
  }

  /** 端口上已经没有监听：连接被拒绝时为 true。 */
  async function portClosed(url: string): Promise<boolean> {
    try {
      await fetch(url, { signal: AbortSignal.timeout(3_000) })
      return false
    } catch {
      return true
    }
  }

  /** 占住一个回环端口，让后续的监听失败；返回解除占用的函数。 */
  async function occupy(port: number): Promise<() => Promise<void>> {
    const blocker = createNetServer()
    await new Promise<void>((resolve, reject) => {
      blocker.on("error", reject)
      blocker.listen(port, "127.0.0.1", resolve)
    })
    return () => new Promise<void>((resolve) => blocker.close(() => resolve()))
  }

  const settings = (httpsPort: number, entry: string, certFile: string, keyFile: string): EnvPatch => ({
    SMBOT_XIAOLUBAN_MCP_HTTPS: "1", SMBOT_XIAOLUBAN_MCP_BIND: "127.0.0.1", SMBOT_XIAOLUBAN_MCP_PORT: String(httpsPort),
    SMBOT_XIAOLUBAN_MCP_URL: entry, SMBOT_XIAOLUBAN_MCP_CERT_FILE: certFile, SMBOT_XIAOLUBAN_MCP_KEY_FILE: keyFile,
  })

  it("配置默认关闭；拒绝全零地址、可被解析改写的地址、保留端口与不合规的对外地址；错误文案不回显输入", () => {
    const files = tempDir("smbot-xiaoluban-settings-")
    const certFile = path.join(files, "synthetic-cert.pem")
    const keyFile = path.join(files, "synthetic-key.pem")
    writeFileSync(certFile, "synthetic-cert-material")
    writeFileSync(keyFile, "synthetic-key-material")
    const valid = settings(24443, `https://127.0.0.1:24443${XIAOLUBAN_MCP_PATH}`, certFile, keyFile)
    expect(readXiaolubanHttpsSettings({}, RESERVED)).toBeNull()
    expect(readXiaolubanHttpsSettings({ ...valid, SMBOT_XIAOLUBAN_MCP_HTTPS: "0" }, RESERVED)).toBeNull()
    const accepted = readXiaolubanHttpsSettings(valid, RESERVED)
    expect(accepted).toMatchObject({ host: "127.0.0.1", port: 24443, cert: Buffer.from("synthetic-cert-material"), key: Buffer.from("synthetic-key-material") })
    expect(accepted?.url.href).toBe(valid.SMBOT_XIAOLUBAN_MCP_URL)
    const invalid: EnvPatch[] = [
      { SMBOT_XIAOLUBAN_MCP_BIND: "0.0.0.0" },
      { SMBOT_XIAOLUBAN_MCP_BIND: "::" },
      { SMBOT_XIAOLUBAN_MCP_BIND: "localhost" },
      { SMBOT_XIAOLUBAN_MCP_BIND: "" },
      { SMBOT_XIAOLUBAN_MCP_PORT: String(DEV_DEFAULT_PORTS.ui) },
      { SMBOT_XIAOLUBAN_MCP_PORT: "0" },
      { SMBOT_XIAOLUBAN_MCP_PORT: "65536" },
      { SMBOT_XIAOLUBAN_MCP_URL: `http://127.0.0.1:24443${XIAOLUBAN_MCP_PATH}` },
      { SMBOT_XIAOLUBAN_MCP_URL: `https://user:pw@127.0.0.1:24443${XIAOLUBAN_MCP_PATH}` },
      { SMBOT_XIAOLUBAN_MCP_URL: "https://127.0.0.1:24443/mcp/message-push" },
      { SMBOT_XIAOLUBAN_MCP_URL: `https://127.0.0.1:24443${XIAOLUBAN_MCP_PATH}/` },
      { SMBOT_XIAOLUBAN_MCP_URL: `https://127.0.0.1:24444${XIAOLUBAN_MCP_PATH}` },
      { SMBOT_XIAOLUBAN_MCP_URL: `https://127.0.0.1:24443${XIAOLUBAN_MCP_PATH}#fragment` },
      { SMBOT_XIAOLUBAN_MCP_CERT_FILE: path.join(files, "missing.pem") },
    ]
    for (const patch of invalid) {
      expect(() => readXiaolubanHttpsSettings({ ...valid, ...patch }, RESERVED), JSON.stringify(patch)).toThrow("小鲁班 MCP 专用 HTTPS 配置无效")
    }
    // 失败原因固定为一句文案：不回显证书路径等输入。
    let message = ""
    try {
      readXiaolubanHttpsSettings({ ...valid, SMBOT_XIAOLUBAN_MCP_CERT_FILE: "SYNTHETIC-SECRET-PATH-5e" }, RESERVED)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe("小鲁班 MCP 专用 HTTPS 配置无效")
  })

  it("未配置专用监听：只在回环 UI 入口提供小鲁班 MCP，管理 API 入口不扩展，管理面给出回环地址", async () => {
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-off")
    const servers = await withEnv({}, assembly.start)
    const { auth, ports } = assembly
    try {
      expect((await httpProbe(ports.ui, {})).status).toBe(401)
      expect((await fetch(`http://127.0.0.1:${ports.ui}${XIAOLUBAN_MCP_PATH}`, { method: "GET" })).status).toBe(405)
      const adminSide = await fetch(`http://127.0.0.1:${ports.admin}${XIAOLUBAN_MCP_PATH}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(initializeMessage()),
      })
      expect(adminSide.status).toBe(404)
      const status = await fetch(`http://127.0.0.1:${ports.admin}${XIAOLUBAN_ADMIN_PATH}`, { headers: { cookie: cookieOf(auth, ADMIN) } })
      expect(status.status).toBe(200)
      expect(await status.json()).toMatchObject({
        mcpUrl: `http://127.0.0.1:${ports.ui}${XIAOLUBAN_MCP_PATH}`, remoteMcp: false, upstreamReady: true,
      })
    } finally {
      await servers.close()
    }
  })

  it("生产装配：管理面的缺省收件人是登录账号的用户名；MCP 不传 recipient 时取密钥所属账号的用户名（经 AuthService 的账号视图）", async () => {
    const upstream = new SyntheticUpstream()
    const assembly = await prepareAssembly(upstream.handler, "assembly-default-recipient")
    const servers = await withEnv({}, assembly.start)
    const { auth, ports } = assembly
    try {
      // 经真实监听的管理面保存 Token 并签发密钥（回环连接，不带 Origin 的非浏览器客户端视为同源）。
      const origin = `http://127.0.0.1:${ports.admin}`
      const cookie = cookieOf(auth, ADMIN)
      const adminCall = async (method: string, url: string, payload?: unknown) => {
        const res = await fetch(url, {
          method, headers: { cookie, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        })
        expect(res.status).toBe(method === "POST" ? 201 : 200)
        return res.json() as Promise<Record<string, unknown>>
      }
      expect((await adminCall("GET", `${origin}${XIAOLUBAN_ADMIN_PATH}`)).recipient).toBe(usernameOf(ADMIN))
      await adminCall("PUT", `${origin}${XIAOLUBAN_ADMIN_PATH}`, { token: TOKENS[ADMIN] })
      const key = (await adminCall("POST", `${origin}${XIAOLUBAN_ADMIN_PATH}/keys`, { name: "生产装配用键" })) as unknown as IssuedKey
      // UI 入口上的小鲁班 MCP：不传 recipient，缺省收件人由 startServers 注入的账号查询解析。
      const client = await connectMcp(`http://127.0.0.1:${ports.ui}${XIAOLUBAN_MCP_PATH}`, key.token)
      try {
        const result = await client.callTool({ name: TOOL, arguments: { text: "生产装配下的缺省收件人", confirm: true, request_id: randomUUID() } })
        expect(payloadOf(result)).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
      } finally { await client.close() }
      expect(upstream.calls).toEqual([{ token: TOKENS[ADMIN], text: "生产装配下的缺省收件人", recipient: usernameOf(ADMIN) }])
    } finally {
      await servers.close()
    }
  })

  it("配置后启动专用 HTTPS 监听：只有 MCP 路径，证书仍须被信任；管理面给出对外地址", async () => {
    const tls = syntheticTls()
    const files = tempDir("smbot-xiaoluban-assembly-")
    const certFile = path.join(files, "leaf.pem")
    const keyFile = path.join(files, "leaf.key")
    writeFileSync(certFile, tls.cert)
    writeFileSync(keyFile, tls.key)
    const httpsPort = await freePort()
    const entry = `https://127.0.0.1:${httpsPort}${XIAOLUBAN_MCP_PATH}`
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-on")
    const servers = await withEnv(settings(httpsPort, entry, certFile, keyFile), assembly.start)
    const { auth, ports } = assembly
    try {
      const body = JSON.stringify(initializeMessage())
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" }
      expect(rejectionOf(await probeTls(httpsPort, XIAOLUBAN_MCP_PATH, undefined, { method: "POST", headers, body }))).toMatch(TLS_REJECTED)
      expect(statusOf(await probeTls(httpsPort, XIAOLUBAN_MCP_PATH, tls.ca, { method: "POST", headers, body }))).toBe(401)
      expect(statusOf(await probeTls(httpsPort, XIAOLUBAN_ADMIN_PATH, tls.ca))).toBe(404)
      const status = await fetch(`http://127.0.0.1:${ports.admin}${XIAOLUBAN_ADMIN_PATH}`, { headers: { cookie: cookieOf(auth, ADMIN) } })
      expect(status.status).toBe(200)
      expect(await status.json()).toMatchObject({ mcpUrl: entry, remoteMcp: true })
    } finally {
      await servers.close()
    }
  })

  it("TLS 材料无法构造专用监听：在任何端口开始监听之前失败，报固定文案，不回显证书细节", async () => {
    const files = tempDir("smbot-xiaoluban-badtls-")
    const certFile = path.join(files, "PROBE-CERT-FILE-8a.pem")
    const keyFile = path.join(files, "PROBE-KEY-FILE-8a.pem")
    writeFileSync(certFile, "PROBE-CERT-MATERIAL-8a 这不是证书")
    writeFileSync(keyFile, "PROBE-KEY-MATERIAL-8a 这不是私钥")
    const httpsPort = await freePort()
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-badtls")
    const { ports } = assembly
    let message = ""
    await withEnv(settings(httpsPort, `https://127.0.0.1:${httpsPort}${XIAOLUBAN_MCP_PATH}`, certFile, keyFile), async () => {
      try {
        await assembly.start()
      } catch (error) {
        message = (error as Error).message
      }
    })
    // 文案与固定值完全一致：证书路径、文件内容与底层报错都没有进入错误信息。
    expect(message).toBe("小鲁班 MCP 专用 HTTPS 监听启动失败")
    for (const port of [ports.callback, ports.admin, ports.ui]) {
      expect(await portClosed(`http://127.0.0.1:${port}/`), String(port)).toBe(true)
    }
  })

  it("专用 HTTPS 监听启动失败（端口已被占用）：关闭已启动的各应用，报同一固定文案", async () => {
    const tls = syntheticTls()
    const files = tempDir("smbot-xiaoluban-busy-")
    const certFile = path.join(files, "leaf.pem")
    const keyFile = path.join(files, "leaf.key")
    writeFileSync(certFile, tls.cert)
    writeFileSync(keyFile, tls.key)
    const httpsPort = await freePort()
    const release = await occupy(httpsPort)
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-busy")
    const { ports } = assembly
    let message = ""
    try {
      await withEnv(settings(httpsPort, `https://127.0.0.1:${httpsPort}${XIAOLUBAN_MCP_PATH}`, certFile, keyFile), async () => {
        try {
          await assembly.start()
        } catch (error) {
          message = (error as Error).message
        }
      })
    } finally {
      await release()
    }
    expect(message).toBe("小鲁班 MCP 专用 HTTPS 监听启动失败")
    for (const port of [ports.callback, ports.admin, ports.ui]) {
      expect(await portClosed(`http://127.0.0.1:${port}/`), String(port)).toBe(true)
    }
  })

  it("普通端口监听失败：同样关闭已创建的各应用，并原样报告系统错误", async () => {
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-port-busy")
    const { ports } = assembly
    const release = await occupy(ports.admin)
    let failure: { code?: unknown } | null = null
    try {
      await assembly.start()
    } catch (error) {
      failure = error as { code?: unknown }
    } finally {
      await release()
    }
    expect(failure?.code).toBe("EADDRINUSE")
    // 回调端口先于管理端口开始监听：失败之后它也必须关闭。
    expect(await portClosed(`http://127.0.0.1:${ports.callback}/`)).toBe(true)
    expect(await portClosed(`http://127.0.0.1:${ports.ui}/`)).toBe(true)
  })

  it("以 ::1 监听时，回环入口地址按实际监听主机回显为 http://[::1]，并且该入口经 ::1 可达", async () => {
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-ipv6", "::1")
    const servers = await withEnv({}, assembly.start)
    try {
      const status = await fetch(`http://[::1]:${assembly.ports.admin}${XIAOLUBAN_ADMIN_PATH}`, { headers: { cookie: cookieOf(assembly.auth, ADMIN) } })
      expect(status.status).toBe(200)
      expect(await status.json()).toMatchObject({
        mcpUrl: `http://[::1]:${assembly.ports.ui}${XIAOLUBAN_MCP_PATH}`, remoteMcp: false,
      })
      const entry = await fetch(`http://[::1]:${assembly.ports.ui}${XIAOLUBAN_MCP_PATH}`, {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(initializeMessage()),
      })
      expect(entry.status).toBe(401)
    } finally {
      await servers.close()
    }
  })

  it("非回环绑定（局域网形态）：入口仍挂载，本机回环来源可用且地址随访问主机名；不再因绑定地址而整体缺席", async () => {
    // 监听在非回环地址（127.0.0.2 仍只在本机可达），模拟现网 SMBOT_HOST=0.0.0.0 的装配。
    const assembly = await prepareAssembly(new SyntheticUpstream().handler, "assembly-nonloopback", "127.0.0.2")
    const servers = await withEnv({}, assembly.start)
    // 来源固定为 127.0.0.1、Host 用回环主机名：等价于“在服务器本机打开回环地址”访问非回环监听。
    const local = (port: number, method: string, path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = httpRequest({
          host: "127.0.0.2", port, localAddress: "127.0.0.1", method, path,
          headers: { host: `127.0.0.1:${port}`, ...headers },
        }, (res) => {
          let text = ""
          res.on("data", (chunk) => { text += chunk })
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }))
        })
        req.on("error", reject)
        req.end(body)
      })
    try {
      const entry = await local(assembly.ports.ui, "POST", XIAOLUBAN_MCP_PATH, {
        "content-type": "application/json", accept: "application/json, text/event-stream",
      }, JSON.stringify(initializeMessage()))
      // 入口已挂载：未带密钥是 401，而不是绑定非回环时的整体 404。
      expect(entry.status).toBe(401)
      const status = await local(assembly.ports.admin, "GET", XIAOLUBAN_ADMIN_PATH, { cookie: cookieOf(assembly.auth, ADMIN) })
      expect(status.status).toBe(200)
      // 地址主机名跟随本次访问（回环），端口固定为 UI 入口（MCP 只挂在 UI 应用上）。
      expect(JSON.parse(status.text)).toMatchObject({
        mcpUrl: `http://127.0.0.1:${assembly.ports.ui}${XIAOLUBAN_MCP_PATH}`, remoteMcp: false,
      })
    } finally {
      await servers.close()
    }
  })
})

describe("上游未配置：可以保存与签发，但不能发送", () => {
  let auth: AuthService
  let admin: FastifyInstance
  let mcp: McpEntry
  let key: IssuedKey

  beforeAll(async () => {
    const base = makeBase("not-ready")
    const dir = path.join(base, CONFIG_DIR_NAME)
    auth = new AuthService({ dir, env: {} })
    const service = newService(dir, auth, null)
    admin = await bareAdminApp(base, auth, service)
    mcp = await startLoopbackMcp(service, new McpRateLimiter(1000))
    const cookie = cookieOf(auth, ADMIN)
    await saveToken(admin, cookie, TOKENS[ADMIN])
    key = await issueKey(admin, cookie, "未就绪时的键")
  })

  afterAll(async () => { await Promise.all([mcp.app.close(), admin.close()]) })

  it("界面与 MCP 都如实报告不能发送，不发起任何请求", async () => {
    const cookie = cookieOf(auth, ADMIN)
    expect((await adminInject(admin, { method: "GET", cookie })).json().upstreamReady).toBe(false)
    const sent = await adminInject(admin, { method: "POST", url: TEST_URL, cookie, payload: { confirm: true, request_id: randomUUID(), recipient: SOMEONE } })
    expect(sent.statusCode).toBe(503)
    expect(sent.json().code).toBe("integration_not_ready")
    const client = await connectMcp(mcp.url, key.token)
    try {
      const result = await client.callTool({ name: TOOL, arguments: { text: "未就绪时的发送", confirm: true, request_id: randomUUID() } })
      expect(isErrorOf(result)).toBe(true)
      expect(payloadOf(result).code).toBe("integration_not_ready")
    } finally {
      await client.close()
    }
  })
})

describe("缺省收件人取不到：MCP 不传 recipient 时拒绝（invalid_request），不猜测收件人；显式指定后照常发送", () => {
  /** 合成的存量管理员账号：用户名带连字符，不符合收件人的形态。 */
  const LEGACY_ACCOUNTS = [{ id: ADMIN, username: "legacy-admin", role: "admin", mustChangePassword: false }]
  /** 入口的固定文案：不回显账号信息，只提示显式指定收件人。 */
  const DEFAULT_UNAVAILABLE = "无法确定默认收件人：请用 recipient 指定收件人工号（3 到 32 位英文字母或数字）"

  /** 用指定账号装配一套管理面与 MCP 入口，给管理员保存 Token 并签发一把密钥；send() 经官方客户端发一条消息。 */
  async function entry(tag: string, accounts: typeof ACCOUNTS, withLookup: boolean) {
    const base = makeBase(tag, accounts)
    const dir = path.join(base, CONFIG_DIR_NAME)
    const auth = new AuthService({ dir, env: {} })
    const upstream = new SyntheticUpstream()
    const service = newService(dir, auth, upstream.handler, { defaultRecipient: withLookup })
    const admin = await bareAdminApp(base, auth, service)
    const mcp = await startLoopbackMcp(service, new McpRateLimiter(1000))
    const cookie = cookieOf(auth, ADMIN)
    await saveToken(admin, cookie, TOKENS[ADMIN])
    const key = await issueKey(admin, cookie, "缺省收件人用键")
    const send = async (args: Record<string, unknown>) => {
      const client = await connectMcp(mcp.url, key.token)
      try { return await client.callTool({ name: TOOL, arguments: args }) } finally { await client.close() }
    }
    return { upstream, send, close: () => Promise.all([mcp.app.close(), admin.close()]) }
  }

  it("账号的用户名不符合收件人形态：不传 recipient 时 invalid_request 且不触发上游；显式指定收件人可以发送", async () => {
    const context = await entry("default-legacy", LEGACY_ACCOUNTS, true)
    try {
      const result = await context.send({ text: "缺省收件人取不到", confirm: true, request_id: randomUUID() })
      expect(isErrorOf(result)).toBe(true)
      expect(payloadOf(result)).toEqual({ ok: false, code: "invalid_request", error: DEFAULT_UNAVAILABLE })
      expect(JSON.stringify(result)).not.toContain("legacy-admin")
      expect(context.upstream.calls).toEqual([])
      const explicit = await context.send({ text: "缺省收件人取不到", confirm: true, request_id: randomUUID(), recipient: SOMEONE })
      expect(payloadOf(explicit)).toMatchObject({ ok: true, outcome: "accepted", replayed: false })
      expect(context.upstream.calls).toEqual([{ token: TOKENS[ADMIN], text: "缺省收件人取不到", recipient: SOMEONE }])
    } finally { await context.close() }
  })

  it("装配时没有提供“按账号取用户名”的查询：不传 recipient 同样 invalid_request，不触发上游", async () => {
    const context = await entry("default-missing", ACCOUNTS, false)
    try {
      const result = await context.send({ text: "没有缺省收件人", confirm: true, request_id: randomUUID() })
      expect(isErrorOf(result)).toBe(true)
      expect(payloadOf(result)).toEqual({ ok: false, code: "invalid_request", error: DEFAULT_UNAVAILABLE })
      expect(context.upstream.calls).toEqual([])
    } finally { await context.close() }
  })
})
