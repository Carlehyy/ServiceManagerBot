/**
 * MCP 消息推送端独立集成用例（隔离工作树内验证，绝不真实外发）。
 *
 * 覆盖口径：
 * 1. 官方 SDK 客户端走真实回环 HTTP：initialize / listTools / callTool 全链路（无状态 JSON 响应）；
 * 2. 入口安全：仅回环（Host+socket）、同源校验、只认 Bearer MCP 密钥（共享管理 Bearer 与 Cookie 会话均 401）、
 *    GET/DELETE 405、每有效密钥 20 请求/分；
 * 3. 工具语义：list_recipients 只检索授权范围内；send_message 单目标纯文本 + confirm:true + request_id UUID 幂等；
 *    工具错误结构化且不泄露范围/正文/密钥；
 * 4. 密钥管理（生产接线：registerAdminRoutes 的 messagePush/messagePushMcpEnabled，不二次注册密钥路由）：
 *    Cookie 会话 + 同源 + no-store（成功与错误响应都带，且不外溢到无关管理路由）；GET 返回 {keys, enabled}；
 *    whitelist 逐个过在线员工目录（本地桩服务）且去重限 100；all 需 confirmAll；每账号最多 5 把；明文只返回一次、落盘只存 SHA256；
 *    范围修改/删除/签发账号删除即时生效（每次重查）；审计只含 ID/操作账号 ID/范围类型与人数；
 *    停用（enabled:false，对应管理 API 监听）时 GET/DELETE 自有键仍可用，POST/PATCH 一律 503 mcp_unavailable（先过鉴权与同源）；
 * 5. 新旧入口隔离：/mcp/message-push（推送密钥）与旧 /mcp（角色令牌）注册在同一应用时互拒对方密钥，
 *    旧入口 / 旧令牌管理 / 旧 /api/admin/dispatch 的既有口径保持；
 * 6. 真实监听装配（startServers）：回环 UI 监听启用推送 MCP（密钥面 enabled:true）；
 *    管理 API 监听（兼作另一 UI 监听）停用（enabled:false、POST 503），推送端点不注册且不被 SPA 回退吞掉（404 JSON）；
 * 7. 存储损坏 fail closed：鉴权全拒、管理变更报错且不覆写文件。
 *
 * 测试装配：完整 registerAdminRoutes（主会话接线方式，密钥管理路由随 messagePush 接线）；
 * MessagePushService 用 OutboxTransport（内存，合成工号，不读真实账号配置，不产生任何真实消息）；
 * 员工目录用本地桩服务（合成人员、合成 Cookie，绝不触网）。
 */
import Fastify, { type FastifyInstance } from "fastify"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createServer as createNetServer, type AddressInfo } from "node:net"
import { createHash, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, hashPassword, SESSION_COOKIE, USERS_FILE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { startServers } from "../src/http/server.js"
import { Messenger, OutboxTransport, type Transport } from "../src/chat/sender.js"
import type { ActionFrame } from "../src/gateway/protocol.js"
import { MessagePushService } from "../src/message-push/service.js"
import { W3_COOKIE_FILE, W3EmployeeDirectory } from "../src/message-push/w3-directory.js"
import { STUB_COOKIE, W3DirectoryStub } from "./w3-directory-stub.js"
import { PushError } from "../src/message-push/errors.js"
import { MCP_TOKEN_PREFIX } from "../src/mcp/tokens.js"
import { McpTokenStore, registerMcpMessageRoutes, mcpTokensPath, MCP_TOKENS_FILE, PUSH_MCP_ENDPOINT } from "../src/push-mcp/index.js"

const SHARED_ADMIN_TOKEN = "shared-admin-bearer-token"
const KEYS_URL = "/api/admin/message-push/keys"

// 合成员工：账号只落在测试正则形态内，绝不是任何真实 WeLink 账号配置。
const EMPLOYEES = [
  { name: "张三", employeeNo: "90001", account: "t00900001", active: true },
  { name: "李四", employeeNo: "90002", account: "t00900002", active: true },
  { name: "王五", employeeNo: "90003", account: "t00900003", active: false },
  { name: "赵六", employeeNo: "90004", account: "t00900004", active: true },
]

/** withPolicy：写入空权限策略，让 registerAdminRoutes 按生产治理装配挂出旧 /mcp 与旧令牌管理。 */
function makeBase(tag: string, withPolicy = false): string {
  const base = mkdtempSync(path.join(tmpdir(), `smbot-mcp-${tag}-`))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "t00900001",
    ...(withPolicy ? { access_policy: emptyAccessPolicy() } : {}),
    dm_whitelist: [],
    dm_blacklist: [],
    sender_whitelist: [],
    sender_blacklist: [],
  }, null, 2))
  writeFileSync(path.join(base, "eabot_config", "config.schema.json"), JSON.stringify({ properties: {} }))
  const ts = new Date().toISOString()
  writeFileSync(path.join(base, "eabot_config", USERS_FILE), JSON.stringify({
    users: [1, 2, 3, 4].map((id) => ({
      id,
      username: `mcp-admin-${id}`,
      passwordHash: hashPassword(`pw-mcp-${id}`),
      // 管理接口按角色授权：无角色的旧账号迁为普通成员，这里显式声明为管理员。
      role: "admin" as const,
      enabled: true,
      mustChangePassword: false,
      createdAt: ts,
      updatedAt: ts,
    })),
  }, null, 2))
  return base
}

const stubs: W3DirectoryStub[] = []
afterAll(async () => {
  for (const stub of stubs.splice(0)) await stub.stop()
})

/** 在线员工目录：起一个本地桩服务并写好合成 Cookie 文件，返回注入用的目录提供方。 */
async function startDirectory(base: string): Promise<W3EmployeeDirectory> {
  const stub = new W3DirectoryStub(EMPLOYEES)
  await stub.start()
  stubs.push(stub)
  writeFileSync(path.join(base, "eabot_config", W3_COOKIE_FILE), STUB_COOKIE)
  return new W3EmployeeDirectory({ baseDir: base, url: stub.url, cacheTtlMs: 0, maxConcurrent: 8 })
}

interface KeyIssued {
  key: { id: string; name: string; scope: string; recipients: string[]; createdAt: string }
  token: string
}

/** 确定性分片间注入：装填后在「下一个分片」发出前触发一次并自动清空（每条用例独立装填）。 */
class NextFragmentHookTransport implements Transport {
  readonly name = "next-fragment-hook"
  constructor(
    private readonly inner: OutboxTransport,
    private readonly takeHook: () => (() => void) | null,
  ) {}
  async send(frame: ActionFrame): Promise<boolean> {
    this.takeHook()?.()
    return this.inner.send(frame)
  }
}

const initializeMessage = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "inject-client", version: "1.0.0" } },
}

/** 拿一个空闲回环端口后立即释放（只用于 startServers 的临时监听，绝不碰现网端口）。 */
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

describe("MCP 消息推送端：官方 SDK 客户端 + 密钥管理（隔离集成，零真实外发）", () => {
  let base: string
  let auth: AuthService
  let push: MessagePushService
  let outbox: OutboxTransport
  let adminApp: FastifyInstance
  let mcpApp: FastifyInstance
  let mcpPort: number
  // 分片间重查专用：小分片 + 首片回调注入的独立 MCP 入口（同一密钥存储）。
  let mcpApp2: FastifyInstance
  let mcpPort2: number
  let probeOutbox: OutboxTransport
  let firstFragmentHook: (() => void) | null = null
  let cookieAdmin: string
  let cookieOps: string
  let keyW: KeyIssued
  let keyAll: KeyIssued
  let keyRevoke: KeyIssued

  async function createKey(cookie: string, body: Record<string, unknown>): Promise<KeyIssued> {
    const r = await adminApp.inject({
      method: "POST",
      url: KEYS_URL,
      headers: { cookie },
      payload: body,
    })
    expect(r.statusCode).toBe(201)
    return r.json() as KeyIssued
  }

  async function mcpClient(token: string, port: number = mcpPort): Promise<Client> {
    const client = new Client({ name: "smbot-mcp-itest", version: "1.0.0" }, { capabilities: {} })
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${PUSH_MCP_ENDPOINT}`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
    await client.connect(transport)
    return client
  }

  /** 工具调用的文本内容（第一个 text 块）。SDK 结果带索引签名，按 unknown 收窄。 */
  function textOf(result: unknown): string {
    const content = (result as { content?: unknown }).content
    expect(Array.isArray(content)).toBe(true)
    const first = (content as Array<{ type?: string; text?: string }>).find((c) => c.type === "text")
    expect(first?.text).toBeTruthy()
    return first!.text!
  }

  /** 工具调用的结构化 JSON 返回（第一个 text 块解析）。 */
  function payloadOf(result: unknown): Record<string, unknown> {
    return JSON.parse(textOf(result)) as Record<string, unknown>
  }

  function isErrorOf(result: unknown): boolean {
    return Boolean((result as { isError?: boolean }).isError)
  }

  function mcpInject(headers: Record<string, string>, body: unknown, method: "POST" | "GET" | "DELETE" = "POST") {
    return mcpApp.inject({
      method,
      url: PUSH_MCP_ENDPOINT,
      headers: {
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        accept: "application/json, text/event-stream",
        host: `127.0.0.1:${mcpPort}`,
        ...headers,
      },
      payload: method === "POST" ? JSON.stringify(body) : undefined,
    })
  }

  beforeAll(async () => {
    base = makeBase("main")
    auth = new AuthService({ dir: path.join(base, "eabot_config") })
    outbox = new OutboxTransport(null)
    const directory = await startDirectory(base)
    push = new MessagePushService({ baseDir: base, mode: "outbox", messenger: new Messenger(outbox), directory })

    const loader = new ConfigLoader(base)
    loader.load()
    adminApp = Fastify()
    // 生产接线：密钥管理路由由 registerAdminRoutes 的 messagePush/messagePushMcpEnabled 挂出（UI 监听形态），不二次注册。
    await registerAdminRoutes(adminApp, {
      baseDir: base,
      loader,
      token: SHARED_ADMIN_TOKEN,
      ports: { host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
      hostDiagnostics: false,
      auth,
      env: {},
      messagePush: push,
      messagePushMcpEnabled: true,
    })

    mcpApp = Fastify()
    await registerMcpMessageRoutes(mcpApp, { baseDir: base, auth, push })
    await mcpApp.listen({ host: "127.0.0.1", port: 0 })
    mcpPort = (mcpApp.server.address() as { port: number }).port

    // 分片间重查专用入口：同一存储与鉴权，只有出站通道换成「首片回调 + 小分片」。
    probeOutbox = new OutboxTransport(null)
    const probePush = new MessagePushService({
      baseDir: base,
      mode: "outbox",
      directory,
      messenger: new Messenger(new NextFragmentHookTransport(probeOutbox, () => {
        const hook = firstFragmentHook
        firstFragmentHook = null
        return hook
      }), { chunkChars: 8, chunkGapMs: 0 }),
    })
    mcpApp2 = Fastify()
    await registerMcpMessageRoutes(mcpApp2, { baseDir: base, auth, push: probePush })
    await mcpApp2.listen({ host: "127.0.0.1", port: 0 })
    mcpPort2 = (mcpApp2.server.address() as { port: number }).port

    cookieAdmin = `${SESSION_COOKIE}=${auth.createSession(1).token}`
    cookieOps = `${SESSION_COOKIE}=${auth.createSession(2).token}`

    keyW = await createKey(cookieAdmin, { name: "值班名单键", scope: "whitelist", recipients: ["t00900001", "t00900002"] })
    keyAll = await createKey(cookieOps, { name: "全量只读键", scope: "all", confirmAll: true })
    keyRevoke = await createKey(`${SESSION_COOKIE}=${auth.createSession(4).token}`, { name: "待撤账号键", scope: "whitelist", recipients: ["t00900001"] })
  })

  afterAll(async () => {
    await Promise.all([mcpApp.close(), mcpApp2.close(), adminApp.close()])
  })

  it("官方 SDK 客户端：initialize 后 listTools 恰好暴露两个工具", async () => {
    const client = await mcpClient(keyW.token)
    try {
      const tools = await client.listTools()
      expect(tools.tools.map((t) => t.name).sort()).toEqual(["list_recipients", "send_message"])
      const send = tools.tools.find((t) => t.name === "send_message")!
      expect(Object.keys(send.inputSchema as Record<string, unknown>).sort()).toContain("properties")
    } finally {
      await client.close()
    }
  })

  it("list_recipients 只在授权范围内检索；范围外/未生效账号不返回", async () => {
    const client = await mcpClient(keyW.token)
    try {
      const inScope = payloadOf(await client.callTool({ name: "list_recipients", arguments: { query: "张三" } }))
      expect(inScope.employees).toEqual([{ name: "张三", employeeNo: "90001", account: "t00900001", department: "合成部门" }])

      // 赵六在目录中生效但不在白名单 → 不返回；检索词本身合法（不泄露范围大小）。
      const excluded = payloadOf(await client.callTool({ name: "list_recipients", arguments: { query: "赵六" } }))
      expect(excluded.employees).toEqual([])

      // 王五未生效（active:false）→ 全量键也检索不到。
      const all = payloadOf(await client.callTool({ name: "list_recipients", arguments: { query: "王五" } }))
      expect(all.employees).toEqual([])

      // 检索词过短 → 结构化错误（isError），带 code，不带目录细节。
      const short = await client.callTool({ name: "list_recipients", arguments: { query: "张" } })
      expect(isErrorOf(short)).toBe(true)
      expect(payloadOf(short).code).toBe("invalid_query")

      const allScope = await mcpClient(keyAll.token)
      try {
        const found = payloadOf(await allScope.callTool({ name: "list_recipients", arguments: { query: "赵六" } }))
        expect(found.employees).toEqual([{ name: "赵六", employeeNo: "90004", account: "t00900004", department: "合成部门" }])
      } finally {
        await allScope.close()
      }
    } finally {
      await client.close()
    }
  })

  it("send_message：confirm 缺失 / request_id 非 UUID 由入参校验拒绝", async () => {
    const client = await mcpClient(keyW.token)
    try {
      const missing = await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "缺确认", request_id: randomUUID() },
      })
      expect(isErrorOf(missing)).toBe(true)
      expect(textOf(missing)).toContain("confirm")

      const badId = await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "坏ID", confirm: true, request_id: "not-a-uuid" },
      })
      expect(isErrorOf(badId)).toBe(true)
      expect(textOf(badId)).toContain("request_id")
    } finally {
      await client.close()
    }
  })

  it("send_message：范围外收件人结构化拒绝（不泄露名单）", async () => {
    const client = await mcpClient(keyW.token)
    try {
      const denied = await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900004", text: "越权测试", confirm: true, request_id: randomUUID() },
      })
      expect(isErrorOf(denied)).toBe(true)
      const body = payloadOf(denied)
      expect(body.code).toBe("recipient_out_of_scope")
      expect(JSON.stringify(body)).not.toContain("t00900001")
    } finally {
      await client.close()
    }
  })

  it("send_message：确认后经 OutboxTransport 投递单分片；相同 request_id 幂等不重发", async () => {
    const client = await mcpClient(keyW.token)
    try {
      const before = outbox.frames.length
      const requestId = randomUUID()
      const sent = payloadOf(await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "集成测试消息：仅回环", confirm: true, request_id: requestId },
      }))
      expect(sent).toMatchObject({ ok: true, mode: "outbox", status: "submitted", sentChunks: 1, totalChunks: 1 })
      expect(outbox.frames.length).toBe(before + 1)
      expect(String(outbox.frames[outbox.frames.length - 1]!.params.text)).toContain("集成测试消息：仅回环")

      // 相同 request_id 重试：服务层幂等，重复不发（409 duplicate_request 结构化错误）。
      const again = await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "集成测试消息：仅回环", confirm: true, request_id: requestId },
      })
      expect(isErrorOf(again)).toBe(true)
      expect(payloadOf(again).code).toBe("duplicate_request")
      expect(outbox.frames.length).toBe(before + 1)
    } finally {
      await client.close()
    }
  })

  it("入口安全：无认证/共享管理 Bearer/Cookie 会话均 401；GET/DELETE 405（先过回环/同源）；非回环 Host 404；跨源 403；批量数组与超大请求体拒绝", async () => {
    // 独立新密钥，避免与前面用例共享限流窗口。
    const probe = await createKey(cookieAdmin, { name: "入口检查键", scope: "whitelist", recipients: ["t00900002"] })
    const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
    expect((await mcpInject({}, initializeMessage)).statusCode).toBe(401)
    expect((await mcpInject(bearer(SHARED_ADMIN_TOKEN), initializeMessage)).statusCode).toBe(401)
    expect((await mcpInject({ cookie: cookieAdmin }, initializeMessage)).statusCode).toBe(401)

    expect((await mcpInject(bearer(probe.token), null, "GET")).statusCode).toBe(405)
    expect((await mcpInject(bearer(probe.token), null, "DELETE")).statusCode).toBe(405)
    // GET/DELETE 同样先过回环与同源校验。
    expect((await mcpInject({ host: "evil.example" }, null, "GET")).statusCode).toBe(404)
    expect((await mcpInject({ origin: "http://evil.example" }, null, "DELETE")).statusCode).toBe(403)

    expect((await mcpInject({ ...bearer(probe.token), host: "evil.example" }, initializeMessage)).statusCode).toBe(404)
    expect((await mcpInject({ ...bearer(probe.token), origin: "http://evil.example" }, initializeMessage)).statusCode).toBe(403)

    // JSON-RPC 批量数组：一个 HTTP 请求塞多条消息被拒，不能绕过按请求限流。
    const batch = await mcpApp.inject({
      method: "POST", url: PUSH_MCP_ENDPOINT,
      headers: { "content-type": "application/json", host: `127.0.0.1:${mcpPort}`, authorization: `Bearer ${probe.token}` },
      payload: JSON.stringify([initializeMessage, { ...initializeMessage, id: 2 }]),
    })
    expect(batch.statusCode).toBe(400)
    expect(batch.json().code).toBe("batch_not_supported")

    // 请求体上限 64 KiB（超限 413，进不了传输层）。
    const huge = await mcpApp.inject({
      method: "POST", url: PUSH_MCP_ENDPOINT,
      headers: { "content-type": "application/json", host: `127.0.0.1:${mcpPort}`, authorization: `Bearer ${probe.token}` },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x".repeat(70 * 1024), version: "1" } } }),
    })
    expect(huge.statusCode).toBe(413)

    // 本地 SDK 不带 Origin 允许；带同源 Origin 也允许。
    const ok = await mcpInject({ ...bearer(probe.token), origin: `http://127.0.0.1:${mcpPort}` }, initializeMessage)
    expect(ok.statusCode).toBe(200)
    expect(ok.headers["content-type"]).toContain("application/json")
  })

  it("限流：每有效密钥 20 请求/分，第 21 个请求 429（带 retry-after）", async () => {
    const created = await createKey(cookieAdmin, { name: "限流键", scope: "whitelist", recipients: ["t00900002"] })
    let last: Awaited<ReturnType<typeof mcpInject>> | undefined
    for (let i = 0; i < 20; i++) last = await mcpInject({ authorization: `Bearer ${created.token}` }, { ...initializeMessage, id: 100 + i })
    expect(last?.statusCode).toBe(200)
    const blocked = await mcpInject({ authorization: `Bearer ${created.token}` }, { ...initializeMessage, id: 999 })
    expect(blocked.statusCode).toBe(429)
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0)
    expect(blocked.json().code).toBe("rate_limited")
  })

  it("密钥管理：仅 Cookie 会话可用（Bearer 401）；跨源 403；响应 no-store（含错误）且不外溢到无关管理路由；GET 返回 {keys, enabled}", async () => {
    const bearerOnly = await adminApp.inject({
      method: "GET", url: KEYS_URL, headers: { authorization: `Bearer ${SHARED_ADMIN_TOKEN}` },
    })
    expect(bearerOnly.statusCode).toBe(401)
    // 错误响应同样 no-store（密钥面响应不得被中间层缓存）。
    expect(bearerOnly.headers["cache-control"]).toContain("no-store")

    const cross = await adminApp.inject({
      method: "GET", url: KEYS_URL,
      headers: { cookie: cookieAdmin, origin: "http://evil.example", host: "127.0.0.1:3111" },
    })
    expect(cross.statusCode).toBe(403)
    expect(cross.json().code).toBe("cross_origin")
    expect(cross.headers["cache-control"]).toContain("no-store")

    const ok = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie: cookieAdmin } })
    expect(ok.statusCode).toBe(200)
    expect(ok.headers["cache-control"]).toContain("no-store")
    // 契约：{keys, enabled}，enabled 反映当前监听是否提供推送 MCP 传输。
    expect(Object.keys(ok.json()).sort()).toEqual(["enabled", "keys"])
    expect(ok.json().enabled).toBe(true)
    const sameOrigin = await adminApp.inject({
      method: "GET", url: KEYS_URL,
      headers: { cookie: cookieAdmin, origin: "http://127.0.0.1:3111", host: "127.0.0.1:3111" },
    })
    expect(sameOrigin.statusCode).toBe(200)

    // 无关管理路由不因密钥管理接线而加上 no-store（生产装配不改变其它管理面的缓存口径）。
    const health = await adminApp.inject({ method: "GET", url: "/api/admin/health" })
    expect(health.statusCode).toBe(200)
    expect(health.headers["cache-control"]).toBeUndefined()
  })

  it("密钥管理：GET 只暴露契约字段；明文 token 只返回一次；落盘只存 SHA256", async () => {
    const list = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie: cookieAdmin } })
    expect(list.statusCode).toBe(200)
    const keys = list.json().keys as Array<Record<string, unknown>>
    expect(keys.length).toBeGreaterThan(0)
    for (const k of keys) {
      expect(Object.keys(k).sort()).toEqual(["createdAt", "id", "name", "recipients", "scope"])
    }
    const mine = keys.find((k) => k.id === keyW.key.id)
    expect(mine).toMatchObject({ name: "值班名单键", scope: "whitelist", recipients: ["t00900001", "t00900002"] })

    const raw = readFileSync(mcpTokensPath(base), "utf8")
    expect(raw).not.toContain(keyW.token)
    const stored = JSON.parse(raw) as { version: number; keys: Array<{ tokenHash: string }> }
    expect(stored.version).toBe(1)
    expect(stored.keys.find((k) => k.tokenHash === createHash("sha256").update(keyW.token, "utf8").digest("hex"))).toBeTruthy()
  })

  it("密钥管理：whitelist 逐个过员工目录（未生效/未知拒绝、大小写归一并去重）；all 需 confirmAll", async () => {
    const inactive = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie: cookieAdmin }, payload: { name: "坏名单", scope: "whitelist", recipients: ["t00900003"] },
    })
    expect(inactive.statusCode).toBe(400)
    expect(inactive.json().code).toBe("recipient_not_active")

    const unknown = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie: cookieAdmin }, payload: { name: "坏名单", scope: "whitelist", recipients: ["x00999999"] },
    })
    expect(unknown.statusCode).toBe(400)

    const noConfirm = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie: cookieAdmin }, payload: { name: "全量缺确认", scope: "all" },
    })
    expect(noConfirm.statusCode).toBe(400)
    expect(noConfirm.json().code).toBe("confirm_required")

    const withRecipients = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie: cookieAdmin }, payload: { name: "全量带名单", scope: "all", recipients: ["t00900001"] },
    })
    expect(withRecipients.statusCode).toBe(400)

    // 大小写与前后空白归一后去重：T00900001 与 t00900001 视为同一账号。
    const normalized = await createKey(cookieAdmin, { name: "归一键", scope: "whitelist", recipients: ["T00900001", " t00900001 "] })
    expect(normalized.key.recipients).toEqual(["t00900001"])
    await adminApp.inject({ method: "DELETE", url: `${KEYS_URL}/${normalized.key.id}`, headers: { cookie: cookieAdmin } })
  })

  it("密钥管理：每账号最多 5 把（建议上限），删除后可再签发", async () => {
    const cookie3 = `${SESSION_COOKIE}=${auth.createSession(3).token}`
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const r = await adminApp.inject({
        method: "POST", url: KEYS_URL,
        headers: { cookie: cookie3 }, payload: { name: `配额键${i}`, scope: "whitelist", recipients: ["t00900004"] },
      })
      expect(r.statusCode).toBe(201)
      ids.push(r.json().key.id)
    }
    const sixth = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie: cookie3 }, payload: { name: "第六把", scope: "whitelist", recipients: ["t00900004"] },
    })
    expect(sixth.statusCode).toBe(400)
    expect(sixth.json().code).toBe("too_many_keys")

    expect((await adminApp.inject({ method: "DELETE", url: `${KEYS_URL}/${ids[0]}`, headers: { cookie: cookie3 } })).statusCode).toBe(200)
    const again = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie: cookie3 }, payload: { name: "补签键", scope: "whitelist", recipients: ["t00900004"] },
    })
    expect(again.statusCode).toBe(201)
  })

  it("作用域实时生效：PATCH 收窄/放宽立即影响 MCP 检索与发送（每次重查密钥）", async () => {
    const created = await createKey(cookieOps, { name: "范围变更键", scope: "whitelist", recipients: ["t00900001"] })
    const client = await mcpClient(created.token)
    try {
      expect(payloadOf(await client.callTool({ name: "list_recipients", arguments: { query: "赵六" } })).employees).toEqual([])
      const widened = await adminApp.inject({
        method: "PATCH", url: `${KEYS_URL}/${created.key.id}`,
        headers: { cookie: cookieOps }, payload: { scope: "whitelist", recipients: ["t00900001", "t00900004"] },
      })
      expect(widened.statusCode).toBe(200)
      expect(widened.json().key.recipients).toEqual(["t00900001", "t00900004"])
      const found = payloadOf(await client.callTool({ name: "list_recipients", arguments: { query: "赵六" } })).employees as unknown[]
      expect(found.length).toBe(1)
      const sent = payloadOf(await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900004", text: "范围放宽后发送", confirm: true, request_id: randomUUID() },
      }))
      expect(sent.status).toBe("submitted")
    } finally {
      await client.close()
    }
  })

  it("密钥归属隔离：两个登录会话各管各的，跨 owner 的 list/patch/delete 不可见或 404，密钥仍可经 MCP 使用", async () => {
    // 两个独立 Web 会话（不同登录账号），不只是两把密钥。
    const sessionA = `${SESSION_COOKIE}=${auth.createSession(1).token}`
    const sessionB = `${SESSION_COOKIE}=${auth.createSession(2).token}`
    const keyB = await createKey(sessionB, { name: "B 的私有键", scope: "whitelist", recipients: ["t00900002"] })

    // A 的列表看不到 B 的密钥；B 自己可见。
    const listA = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie: sessionA } })
    const listB = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie: sessionB } })
    expect((listA.json().keys as Array<{ id: string }>).some((k) => k.id === keyB.key.id)).toBe(false)
    expect((listB.json().keys as Array<{ id: string }>).some((k) => k.id === keyB.key.id)).toBe(true)

    // A 改/删 B 的密钥：与未知 ID 同样 404，不区分存在性。
    const patched = await adminApp.inject({
      method: "PATCH", url: `${KEYS_URL}/${keyB.key.id}`,
      headers: { cookie: sessionA }, payload: { scope: "all", confirmAll: true },
    })
    expect(patched.statusCode).toBe(404)
    expect(patched.json().code).toBe("key_not_found")
    const deleted = await adminApp.inject({ method: "DELETE", url: `${KEYS_URL}/${keyB.key.id}`, headers: { cookie: sessionA } })
    expect(deleted.statusCode).toBe(404)
    expect(deleted.json().code).toBe("key_not_found")

    // B 的密钥未被触碰，且仍可经 MCP 正常使用。
    const listB2 = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie: sessionB } })
    const untouched = (listB2.json().keys as Array<{ id: string; scope: string; recipients: string[] }>).find((k) => k.id === keyB.key.id)
    expect(untouched).toMatchObject({ scope: "whitelist", recipients: ["t00900002"] })
    const client = await mcpClient(keyB.token)
    try {
      const found = payloadOf(await client.callTool({ name: "list_recipients", arguments: { query: "李四" } }))
      expect(found.employees).toEqual([{ name: "李四", employeeNo: "90002", account: "t00900002", department: "合成部门" }])
    } finally {
      await client.close()
    }

    // A 对 B 密钥的失败尝试不产生任何审计记录（不审计他人元数据）。
    const foreign = readAdminAudit(base, 500).filter((r) => r.target === keyB.key.id && r.operator === "1")
    expect(foreign).toEqual([])
  })

  it("两把独立作用域密钥并存；request_id 幂等按密钥独立（服务层按 key+requestId 去重）", async () => {
    const keyA = await createKey(cookieAdmin, { name: "幂等键A", scope: "whitelist", recipients: ["t00900001"] })
    const keyB = await createKey(cookieOps, { name: "幂等键B", scope: "whitelist", recipients: ["t00900002"] })
    const requestId = randomUUID()
    const clientA = await mcpClient(keyA.token)
    const clientB = await mcpClient(keyB.token)
    try {
      const first = payloadOf(await clientA.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "幂等验证A", confirm: true, request_id: requestId },
      }))
      expect(first.status).toBe("submitted")
      // 相同 request_id 换一把密钥：作用域与幂等键都独立，正常发送而非 duplicate_request。
      const second = payloadOf(await clientB.callTool({
        name: "send_message",
        arguments: { recipient: "t00900002", text: "幂等验证B", confirm: true, request_id: requestId },
      }))
      expect(second.status).toBe("submitted")
      // 同一把密钥重复同一 request_id：幂等拒绝（409 duplicate_request 结构化错误）。
      const dup = await clientA.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "幂等验证A", confirm: true, request_id: requestId },
      })
      expect(isErrorOf(dup)).toBe(true)
      expect(payloadOf(dup).code).toBe("duplicate_request")
    } finally {
      await clientA.close()
      await clientB.close()
    }
  })

  it("分片间收窄即时生效：首片落地后收紧白名单，后续分片按 recipient_out_of_scope 中止（partial）", async () => {
    const cookie4 = `${SESSION_COOKIE}=${auth.createSession(4).token}`
    const key = await createKey(cookie4, { name: "分片收窄键", scope: "whitelist", recipients: ["t00900001"] })
    firstFragmentHook = () => {
      // 真实存储收窄：第一片已发出，重查后 t00900001 不再在名单内。
      new McpTokenStore(mcpTokensPath(base)).update(key.key.id, { scope: "whitelist", recipients: ["t00900002"] }, 4)
    }
    try {
      const client = await mcpClient(key.token, mcpPort2)
      const before = probeOutbox.frames.length
      const res = await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "分片收窄验证文本一二三四五六七八九十", confirm: true, request_id: randomUUID() },
      })
      expect(isErrorOf(res)).toBe(true)
      const body = payloadOf(res)
      expect(body.code).toBe("recipient_out_of_scope")
      expect(body.status).toBe("partial")
      expect(body.sentChunks).toBe(1)
      expect(body.totalChunks as number).toBeGreaterThan(1)
      expect(probeOutbox.frames.length).toBe(before + 1)
      await client.close()
    } finally {
      firstFragmentHook = null
    }
  })

  it("分片间凭据绑定：首片后同 ID 换哈希（模拟撤销重签），check() 拒绝 ID 复用并按 source_revoked 中止", async () => {
    const cookie4 = `${SESSION_COOKIE}=${auth.createSession(4).token}`
    const key = await createKey(cookie4, { name: "分片换绑键", scope: "whitelist", recipients: ["t00900001"] })
    const storeFile = mcpTokensPath(base)
    firstFragmentHook = () => {
      // 保留 ID、替换哈希：若 check() 只认 ID 就会被骗过；必须绑定入口放行时的令牌哈希。
      const raw = JSON.parse(readFileSync(storeFile, "utf8")) as { keys: Array<{ id: string; tokenHash: string }> }
      for (const k of raw.keys) {
        if (k.id === key.key.id) k.tokenHash = createHash("sha256").update("re-issued-other-token").digest("hex")
      }
      writeFileSync(storeFile, JSON.stringify(raw, null, 2))
    }
    try {
      const client = await mcpClient(key.token, mcpPort2)
      const before = probeOutbox.frames.length
      const res = await client.callTool({
        name: "send_message",
        arguments: { recipient: "t00900001", text: "分片换绑验证文本一二三四五六七八九十", confirm: true, request_id: randomUUID() },
      })
      expect(isErrorOf(res)).toBe(true)
      const body = payloadOf(res)
      expect(body.code).toBe("source_revoked")
      expect(body.status).toBe("partial")
      expect(body.sentChunks).toBe(1)
      expect(probeOutbox.frames.length).toBe(before + 1)
      await client.close()
      // 原令牌随之失效：入口认证按哈希比对，换绑后的存储不再认它。
      expect((await mcpApp.inject({
        method: "POST", url: PUSH_MCP_ENDPOINT,
        headers: { "content-type": "application/json", host: `127.0.0.1:${mcpPort}`, authorization: `Bearer ${key.token}` },
        payload: JSON.stringify(initializeMessage),
      })).statusCode).toBe(401)
    } finally {
      firstFragmentHook = null
    }
  })

  it("撤销即时生效：DELETE 密钥后该 Bearer 立即 401；不存在的密钥操作 404", async () => {
    const created = await createKey(cookieOps, { name: "待删除键", scope: "whitelist", recipients: ["t00900001"] })
    expect((await mcpInject({ authorization: `Bearer ${created.token}` }, initializeMessage)).statusCode).toBe(200)

    const gone = await adminApp.inject({ method: "DELETE", url: `${KEYS_URL}/${created.key.id}`, headers: { cookie: cookieOps } })
    expect(gone.statusCode).toBe(200)
    expect(gone.json()).toEqual({ ok: true })
    expect((await mcpInject({ authorization: `Bearer ${created.token}` }, initializeMessage)).statusCode).toBe(401)

    const patchMissing = await adminApp.inject({
      method: "PATCH", url: `${KEYS_URL}/${created.key.id}`,
      headers: { cookie: cookieOps }, payload: { scope: "all", confirmAll: true },
    })
    expect(patchMissing.statusCode).toBe(404)
    expect(patchMissing.json().code).toBe("key_not_found")
  })

  it("签发账号删除后密钥即失效（入口认证与工具 check() 都重查账号存在）", async () => {
    const usersFile = path.join(base, "eabot_config", USERS_FILE)
    const raw = JSON.parse(readFileSync(usersFile, "utf8")) as { users: Array<{ id: number }> }
    writeFileSync(usersFile, JSON.stringify({ users: raw.users.filter((u) => u.id !== 4) }, null, 2))

    // 入口最小认证即重查签发账号：initialize 直接 401，官方客户端 connect 被拒。
    expect((await mcpInject({ authorization: `Bearer ${keyRevoke.token}` }, initializeMessage)).statusCode).toBe(401)
    await expect(mcpClient(keyRevoke.token)).rejects.toThrow()
  })

  it("审计：密钥管理动作只含密钥 ID、操作账号 ID、范围类型与人数（无名称/明文/名单）", async () => {
    const records = readAdminAudit(base, 500).filter((r) => r.action.startsWith("mcp-key-"))
    expect(records.length).toBeGreaterThan(0)
    const tokensJson = JSON.stringify(records)
    for (const issued of [keyW, keyAll, keyRevoke]) {
      expect(tokensJSONHas(tokensJson, issued)).toBe(false)
    }
    expect(tokensJson).not.toContain("值班名单键")
    expect(tokensJson).not.toContain("t009000")
    for (const r of records) {
      expect(r.operator).toMatch(/^\d+$/)
      expect(r.scope).toMatch(/^mcp:(all|whitelist:\d+|none)$/)
      if (r.action !== "mcp-key-delete") expect(r.target).toMatch(/^[0-9a-f-]{36}$/)
    }
    const create = records.find((r) => r.action === "mcp-key-create" && r.target === keyW.key.id)
    expect(create?.scope).toBe("mcp:whitelist:2")
    expect(create?.operator).toBe("1")
  })

  it("服务层发送审计走脱敏口径（对外派发，账号仅尾四位）", async () => {
    const sends = readAdminAudit(base, 500).filter((r) => r.action === "message_push")
    expect(sends.length).toBeGreaterThan(0)
    for (const r of sends) expect(r.target.startsWith("***")).toBe(true)
    expect(JSON.stringify(sends)).not.toContain("集成测试消息")
  })
})

function tokensJSONHas(json: string, issued: KeyIssued): boolean {
  return json.includes(issued.token) || json.includes(issued.key.name)
}

describe("MCP 密钥管理（生产装配停用形态）：GET/DELETE 自有键仍可用；POST/PATCH 503 mcp_unavailable（先过鉴权）", () => {
  // 与 http/server.ts 的管理 API 监听同形态：messagePush 接线但 messagePushMcpEnabled=false。
  let base: string
  let auth: AuthService
  let adminApp: FastifyInstance
  let cookie: string
  let preexistingId: string

  beforeAll(async () => {
    base = makeBase("disabled")
    auth = new AuthService({ dir: path.join(base, "eabot_config") })
    const push = new MessagePushService({ baseDir: base, mode: "outbox", messenger: new Messenger(new OutboxTransport(null)), directory: await startDirectory(base) })

    const loader = new ConfigLoader(base)
    loader.load()
    adminApp = Fastify()
    await registerAdminRoutes(adminApp, {
      baseDir: base, loader, token: SHARED_ADMIN_TOKEN,
      ports: { host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
      hostDiagnostics: false, auth, env: {},
      messagePush: push, messagePushMcpEnabled: false,
    })
    cookie = `${SESSION_COOKIE}=${auth.createSession(1).token}`

    // 停用前签发的存量键：直接经同一落盘存储预置（同一 baseDir 的密钥文件）。
    const created = new McpTokenStore(mcpTokensPath(base)).create({ name: "停用前签发键", scope: "whitelist", recipients: ["t00900001"], createdBy: 1 })
    preexistingId = created.record.id
  })

  afterAll(async () => {
    await adminApp.close()
  })

  it("GET 返回 {keys, enabled:false}；POST/PATCH 一律 503 mcp_unavailable；DELETE 自有键仍可用", async () => {
    const list = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie } })
    expect(list.statusCode).toBe(200)
    expect(Object.keys(list.json()).sort()).toEqual(["enabled", "keys"])
    expect(list.json().enabled).toBe(false)
    expect((list.json().keys as Array<{ id: string }>).map((k) => k.id)).toEqual([preexistingId])
    expect(list.headers["cache-control"]).toContain("no-store")

    // 鉴权与同源先于停用判断：无会话 401、跨源 403（而不是一律 503）。
    expect((await adminApp.inject({
      method: "POST", url: KEYS_URL,
      payload: { name: "停用期新键", scope: "whitelist", recipients: ["t00900002"] },
    })).statusCode).toBe(401)
    const cross = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie, origin: "http://evil.example", host: "127.0.0.1:3111" },
      payload: { name: "停用期新键", scope: "whitelist", recipients: ["t00900002"] },
    })
    expect(cross.statusCode).toBe(403)
    // 经 registerAdminRoutes 装配时，全局路由守卫先于密钥路由自己的同源校验拒绝（同为 403）。
    expect(cross.json().code).toBe("origin_rejected")
    expect(cross.headers["cache-control"]).toContain("no-store")

    const post = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie }, payload: { name: "停用期新键", scope: "whitelist", recipients: ["t00900002"] },
    })
    expect(post.statusCode).toBe(503)
    expect(post.json().code).toBe("mcp_unavailable")
    expect(post.headers["cache-control"]).toContain("no-store")

    const patch = await adminApp.inject({
      method: "PATCH", url: `${KEYS_URL}/${preexistingId}`,
      headers: { cookie }, payload: { scope: "all", confirmAll: true },
    })
    expect(patch.statusCode).toBe(503)
    expect(patch.json().code).toBe("mcp_unavailable")

    // 停用不改动存量数据：范围保持原样，之后仍可删除自有键（管理 API 监听上的运维口径）。
    const after = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie } })
    expect(after.json().keys).toEqual([expect.objectContaining({ id: preexistingId, scope: "whitelist", recipients: ["t00900001"] })])

    const gone = await adminApp.inject({ method: "DELETE", url: `${KEYS_URL}/${preexistingId}`, headers: { cookie } })
    expect(gone.statusCode).toBe(200)
    expect(gone.json()).toEqual({ ok: true })
    expect((await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie } })).json().keys).toEqual([])
  })

  it("错误响应同样 no-store；无关管理路由不因此加 no-store", async () => {
    const unauth = await adminApp.inject({ method: "GET", url: KEYS_URL })
    expect(unauth.statusCode).toBe(401)
    expect(unauth.headers["cache-control"]).toContain("no-store")

    const health = await adminApp.inject({ method: "GET", url: "/api/admin/health" })
    expect(health.statusCode).toBe(200)
    expect(health.headers["cache-control"]).toBeUndefined()
  })
})

describe("新旧 MCP 入口同应用共存（生产装配）：互拒对方密钥，旧入口与旧管理口径保持", () => {
  // 与 UI 回环监听同形态：registerAdminRoutes（治理装配挂出旧 /mcp 与旧令牌管理 + 新密钥管理）
  // 与 registerMcpMessageRoutes（推送 MCP 传输）注册在同一个应用上。
  let app: FastifyInstance
  let cookie: string
  let legacySecret: string
  let pushToken: string

  const rpc = (url: string, token: string) => app.inject({
    method: "POST", url,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "127.0.0.1:3111", authorization: `Bearer ${token}` },
    payload: JSON.stringify(initializeMessage),
  })

  beforeAll(async () => {
    const base = makeBase("coexist", true)
    const loader = new ConfigLoader(base)
    loader.load()
    const auth = new AuthService({ dir: path.join(base, "eabot_config") })
    const push = new MessagePushService({ baseDir: base, mode: "outbox", messenger: new Messenger(new OutboxTransport(null)), directory: await startDirectory(base) })
    app = Fastify()
    await registerAdminRoutes(app, {
      baseDir: base, loader, token: SHARED_ADMIN_TOKEN,
      ports: { host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
      hostDiagnostics: false, auth, env: {},
      accessPolicy: () => loader.accessPolicy(),
      messagePush: push, messagePushMcpEnabled: true,
    })
    await registerMcpMessageRoutes(app, { baseDir: base, auth, push })
    cookie = `${SESSION_COOKIE}=${auth.createSession(1).token}`

    // 旧入口令牌（/api/admin/mcp-tokens，角色派发口径）与新推送密钥（消息推送口径）各签发一把。
    const legacy = await app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers: { cookie }, payload: { name: "旧入口令牌" } })
    expect(legacy.statusCode).toBe(200)
    legacySecret = legacy.json().secret as string
    const fresh = await app.inject({
      method: "POST", url: KEYS_URL, headers: { cookie },
      payload: { name: "新入口键", scope: "whitelist", recipients: ["t00900001"] },
    })
    expect(fresh.statusCode).toBe(201)
    pushToken = fresh.json().token as string
  })

  afterAll(async () => {
    await app.close()
  })

  it("两套凭据形态不同（smbmcp_ 前缀 vs smcp_ 前缀），且互相不能打通对方入口", async () => {
    expect(legacySecret.startsWith(MCP_TOKEN_PREFIX)).toBe(true)
    expect(pushToken.startsWith("smcp_")).toBe(true)

    // 旧令牌进新入口：推送密钥存储里没有它 → 401。
    expect((await rpc(PUSH_MCP_ENDPOINT, legacySecret)).statusCode).toBe(401)
    // 新密钥进旧入口：旧令牌存储里没有它 → 401。
    expect((await rpc("/mcp", pushToken)).statusCode).toBe(401)

    // 各自入口照常工作（同一应用、同一登录账号，仅凭据体系隔离）。
    expect((await rpc("/mcp", legacySecret)).statusCode).toBe(200)
    expect((await rpc(PUSH_MCP_ENDPOINT, pushToken)).statusCode).toBe(200)
  })

  it("旧管理口径保持：旧令牌仍只认登录会话；旧 /api/admin/dispatch 仍走治理链（不因新接线改变）", async () => {
    // 旧令牌管理：共享管理 Bearer 依旧 403，登录会话依旧可用。
    expect((await app.inject({ method: "GET", url: "/api/admin/mcp-tokens", headers: { authorization: `Bearer ${SHARED_ADMIN_TOKEN}` } })).statusCode).toBe(403)
    const mine = await app.inject({ method: "GET", url: "/api/admin/mcp-tokens", headers: { cookie } })
    expect(mine.statusCode).toBe(200)
    expect((mine.json().tokens as Array<{ name: string }>).map((t) => t.name)).toEqual(["旧入口令牌"])

    // 旧派发入口：无登录 401；登录后仍进 governedDispatch（本夹具空策略未绑定工号 → 403 actor_not_allowed）。
    // 完整旧派发矩阵已由 access-policy-admin.test.ts / mcp.test.ts 覆盖，这里只验证共存不变形。
    expect((await app.inject({
      method: "POST", url: "/api/admin/dispatch",
      payload: { recipient: "t00900001", text: "共存冒烟", confirm: true },
    })).statusCode).toBe(401)
    const legacy = await app.inject({
      method: "POST", url: "/api/admin/dispatch", headers: { cookie },
      payload: { recipient: "t00900001", text: "共存冒烟", confirm: true },
    })
    expect(legacy.statusCode).toBe(403)
    expect(legacy.json().code).toBe("dispatch_actor_not_allowed")
  })
})

describe("真实监听装配（startServers）：回环 UI 启用推送 MCP；管理 API/另一 UI 监听停用且无 SPA 回退", () => {
  // 与生产 http/server.ts 完全同一条装配路径：真实监听回环端口 + 合成前端静态目录。
  let servers: Awaited<ReturnType<typeof startServers>>
  let uiPort: number
  let adminPort: number
  let cookie: string
  let pushToken: string
  let pushKeyId: string
  let legacySecret: string

  async function req(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: unknown) {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, headers: res.headers, text }
  }

  beforeAll(async () => {
    const base = makeBase("assembly", true)
    // 合成前端产物：只需 index.html 供 SPA 回退（绝不使用真实 dist）。
    const webDir = mkdtempSync(path.join(tmpdir(), "smbot-mcp-web-"))
    writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>smbot-ui</title>synthetic-ui-marker")

    const loader = new ConfigLoader(base)
    loader.load()
    const auth = new AuthService({ dir: path.join(base, "eabot_config") })
    const push = new MessagePushService({ baseDir: base, mode: "outbox", messenger: new Messenger(new OutboxTransport(null)), directory: await startDirectory(base) })
    const ports = {
      host: "127.0.0.1", callback: await freePort(), admin: await freePort(), ui: await freePort(),
      connectGateway: false, wsUrl: "ws://127.0.0.1:4180",
    }
    adminPort = ports.admin
    uiPort = ports.ui
    servers = await startServers({
      ports, webDir,
      admin: {
        baseDir: base, loader, token: SHARED_ADMIN_TOKEN, ports, hostDiagnostics: false, auth, env: {},
        accessPolicy: () => loader.accessPolicy(), messagePush: push,
      },
      callback: { disabled: true },
    })
    cookie = `${SESSION_COOKIE}=${auth.createSession(1).token}`
  })

  afterAll(async () => {
    await servers.close()
  })

  it("回环 UI 监听：推送 MCP 已注册且密钥面 enabled:true；真回环 socket 过入口校验", async () => {
    // 端点存在（未带密钥 → 401，而不是 404）。
    expect((await req(uiPort, "POST", PUSH_MCP_ENDPOINT, { accept: "application/json, text/event-stream" }, initializeMessage)).status).toBe(401)
    expect((await req(uiPort, "GET", PUSH_MCP_ENDPOINT)).status).toBe(405)

    const keys = await req(uiPort, "GET", KEYS_URL, { cookie })
    expect(keys.status).toBe(200)
    expect(JSON.parse(keys.text).enabled).toBe(true)

    const created = await req(uiPort, "POST", KEYS_URL, { cookie }, { name: "装配验证键", scope: "whitelist", recipients: ["t00900001"] })
    expect(created.status).toBe(201)
    pushToken = JSON.parse(created.text).token as string
    pushKeyId = JSON.parse(created.text).key.id as string

    // 真实回环连接（Host + socket 均回环）携带有效密钥：initialize 成功。
    const ok = await req(uiPort, "POST", PUSH_MCP_ENDPOINT, { authorization: `Bearer ${pushToken}`, accept: "application/json, text/event-stream" }, initializeMessage)
    expect(ok.status).toBe(200)
    expect(ok.headers.get("content-type")).toContain("application/json")
    expect(JSON.parse(ok.text).result.serverInfo.name).toBeTruthy()
  })

  it("管理 API 监听（兼作另一 UI 监听）：推送端点未注册且不被 SPA 回退吞掉；密钥面停用", async () => {
    // 推送端点未注册：404 JSON（isApiPath 覆盖 PUSH_MCP_ENDPOINT），绝不能回退成 index.html。
    const post = await req(adminPort, "POST", PUSH_MCP_ENDPOINT, { authorization: `Bearer ${pushToken}`, accept: "application/json, text/event-stream" }, initializeMessage)
    expect(post.status).toBe(404)
    expect(post.headers.get("content-type")).toContain("application/json")
    expect(post.text.toLowerCase()).not.toContain("<!doctype")
    expect((await req(adminPort, "GET", PUSH_MCP_ENDPOINT)).status).toBe(404)

    // 密钥面停用：GET 返回 {keys, enabled:false}（UI 监听签发的键同一份存储可见），POST 一律 503 mcp_unavailable（鉴权先过）。
    const keys = await req(adminPort, "GET", KEYS_URL, { cookie })
    expect(keys.status).toBe(200)
    expect(JSON.parse(keys.text).enabled).toBe(false)
    expect((JSON.parse(keys.text).keys as Array<{ id: string }>).map((k) => k.id)).toContain(pushKeyId)
    const blocked = await req(adminPort, "POST", KEYS_URL, { cookie }, { name: "管理口新键", scope: "whitelist", recipients: ["t00900002"] })
    expect(blocked.status).toBe(503)
    expect(JSON.parse(blocked.text).code).toBe("mcp_unavailable")
    expect((await req(adminPort, "POST", KEYS_URL, {}, { name: "x", scope: "whitelist", recipients: ["t00900002"] })).status).toBe(401)

    // SPA 回退本身仍工作（普通前端路径回 index.html），只是不吞推送端点。
    const spa = await req(adminPort, "GET", "/synthetic-frontend-route")
    expect(spa.status).toBe(200)
    expect(spa.headers.get("content-type")).toContain("text/html")
    expect(spa.text).toContain("synthetic-ui-marker")
  })

  it("两个监听都保留旧 /mcp（生产治理装配不因推送 MCP 接线改变）", async () => {
    const legacy = await req(uiPort, "POST", "/api/admin/mcp-tokens", { cookie }, { name: "装配旧令牌" })
    expect(legacy.status).toBe(200)
    legacySecret = JSON.parse(legacy.text).secret as string

    for (const port of [uiPort, adminPort]) {
      const res = await req(port, "POST", "/mcp", { authorization: `Bearer ${legacySecret}` }, initializeMessage)
      expect(res.status).toBe(200)
    }
    // 旧令牌进不了新入口（与管理 API 监听上的未注册端点无关，UI 监听上同样拒绝）。
    expect((await req(uiPort, "POST", PUSH_MCP_ENDPOINT, { authorization: `Bearer ${legacySecret}`, accept: "application/json, text/event-stream" }, initializeMessage)).status).toBe(401)
  })
})

describe("MCP 密钥存储损坏：fail closed 且不覆写", () => {
  let base: string
  let auth: AuthService
  let push: MessagePushService
  let adminApp: FastifyInstance
  let mcpApp: FastifyInstance

  beforeAll(async () => {
    base = makeBase("corrupt")
    writeFileSync(mcpTokensPath(base), "{ not-json", "utf8")
    auth = new AuthService({ dir: path.join(base, "eabot_config") })
    push = new MessagePushService({ baseDir: base, mode: "outbox", messenger: new Messenger(new OutboxTransport(null)), directory: await startDirectory(base) })

    const loader = new ConfigLoader(base)
    loader.load()
    adminApp = Fastify()
    await registerAdminRoutes(adminApp, {
      baseDir: base, loader, token: SHARED_ADMIN_TOKEN,
      ports: { host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
      hostDiagnostics: false, auth, env: {},
      messagePush: push, messagePushMcpEnabled: true,
    })

    mcpApp = Fastify()
    await registerMcpMessageRoutes(mcpApp, { baseDir: base, auth, push })
  })

  afterAll(async () => {
    await Promise.all([mcpApp.close(), adminApp.close()])
  })

  it("鉴权一律失败（fail closed），管理读写报错且原文件保持不变", async () => {
    const cookie = `${SESSION_COOKIE}=${auth.createSession(1).token}`
    const list = await adminApp.inject({ method: "GET", url: KEYS_URL, headers: { cookie } })
    expect(list.statusCode).toBe(500)
    expect(list.json().code).toBe("token_store_corrupt")

    const create = await adminApp.inject({
      method: "POST", url: KEYS_URL,
      headers: { cookie }, payload: { name: "坏库签发", scope: "whitelist", recipients: ["t00900001"] },
    })
    expect(create.statusCode).toBe(500)
    expect(create.json().code).toBe("token_store_corrupt")

    // 坏文件不被覆写（仍是原始内容），MCP 侧任何 Bearer 都 401。
    expect(readFileSync(mcpTokensPath(base), "utf8")).toBe("{ not-json")
    const res = await mcpApp.inject({
      method: "POST", url: PUSH_MCP_ENDPOINT,
      headers: { "content-type": "application/json", host: "127.0.0.1:3111", authorization: "Bearer smcp_anything" },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    })
    expect(res.statusCode).toBe(401)
  })

  it("密钥文件路径固定在 gitignored 的 eabot_config 下", async () => {
    expect(path.basename(mcpTokensPath(base))).toBe(MCP_TOKENS_FILE)
    expect(path.dirname(mcpTokensPath(base)).endsWith("eabot_config")).toBe(true)
  })
})

describe("MCP 密钥存储写前限长：接近上限时拒绝新写入且文件保持可读", () => {
  it("逼近读取上限的合法存储：新增写入被拒（token_store_full），文件不变、未损坏", () => {
    const base = makeBase("sizecap")
    const file = mcpTokensPath(base)
    const CAP = 512 * 1024 // 与实现的读取/写入上限一致（tokens.ts MAX_FILE_BYTES）。
    const ts = new Date().toISOString()

    // 伪造一批合法形态的小记录（每条 ~330B，收件人为归一账号形态、哈希互异、createdBy=2），
    // 逐步加到「再放一条就会超过 CAP-400」为止：文件本身仍可正常读取。
    const forgeKey = (i: number) => ({
      id: randomUUID(),
      name: "k",
      scope: "whitelist",
      recipients: [`t00${String(i % 100).padStart(6, "0")}`],
      tokenHash: createHash("sha256").update(`sizecap-${i}`).digest("hex"),
      createdBy: 2,
      createdAt: ts,
      updatedAt: ts,
    })
    const serialized = (keys: unknown[]) => Buffer.byteLength(JSON.stringify({ version: 1, keys }, null, 2) + "\n", "utf8")
    const keys: ReturnType<typeof forgeKey>[] = [forgeKey(0), forgeKey(1)]
    const perKey = (serialized([forgeKey(2), forgeKey(3), forgeKey(4), forgeKey(5), forgeKey(6), forgeKey(7), forgeKey(8), forgeKey(9), forgeKey(10), forgeKey(11)]) - serialized([forgeKey(0), forgeKey(1)])) / 10
    for (let i = 2; serialized([...keys, forgeKey(i)]) <= CAP - 400; i++) keys.push(forgeKey(i))
    const original = JSON.stringify({ version: 1, keys }, null, 2) + "\n"
    expect(Buffer.byteLength(original, "utf8")).toBeLessThanOrEqual(CAP)
    writeFileSync(file, original)

    const store = new McpTokenStore(file)
    expect(store.list(1)).toEqual([]) // 仍可读（未损坏）。

    // 用 100 收件人的大记录触发写前限长：写入被 400 拒绝，磁盘内容不变。
    const accounts = Array.from({ length: 100 }, (_, i) => `t00${String(i).padStart(6, "0")}`)
    let caught: PushError | undefined
    try {
      store.create({ name: "超限键", scope: "whitelist", recipients: accounts, createdBy: 1 })
    } catch (e) {
      caught = e as PushError
    }
    expect(caught?.code).toBe("token_store_full")
    expect(readFileSync(file, "utf8")).toBe(original)
    expect(store.list(1)).toEqual([]) // 拒绝后存储未损坏、未入账。
  })
})
