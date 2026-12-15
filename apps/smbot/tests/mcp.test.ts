import Fastify, { type FastifyInstance } from "fastify"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { emptyAccessPolicy, type AccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, SESSION_COOKIE, USERS_FILE } from "../src/admin/auth.js"
import { readAdminAudit } from "../src/admin/audit.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { Messenger, OutboxTransport, type PushRecheck } from "../src/chat/sender.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { registerMcpRoutes } from "../src/mcp/routes.js"
import { MCP_TOKEN_PREFIX, MCP_TOKENS_FILE, MCP_TOKENS_PER_USER, McpTokenStore } from "../src/mcp/tokens.js"

// 全部使用合成工号与合成密码；OutboxTransport 落内存，不连网关。
const ACTOR = "a00002001"
const TARGET = "60002002"
const OTHER = "ew30002003"
/** 字母开头的合成工号：用来验证裸 8 位工号 00002004 的后缀补全。 */
const PEER = "h00002004"
const BEARER = { authorization: "Bearer synthetic-management-token" }
const PROTOCOL = { "mcp-protocol-version": "2025-06-18" }

class TestOutbox extends OutboxTransport {
  afterFrame?: () => void

  override async send(frame: Parameters<OutboxTransport["send"]>[0]): Promise<boolean> {
    const sent = await super.send(frame)
    this.afterFrame?.()
    return sent
  }
}

function configuredPolicy(): AccessPolicy {
  const policy = emptyAccessPolicy()
  policy.people = { [ACTOR]: "admin", [TARGET]: "guest", [OTHER]: "guest", [PEER]: "guest" }
  policy.roles.admin!.push = { scope: "selected", recipients: [TARGET, PEER], immediate: true }
  policy.adminBindings = { "1": ACTOR }
  return policy
}

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    rmSync(baseDir, { recursive: true, force: true })
  }
})

interface RpcResult { content: Array<{ type: string; text: string }>; isError: boolean; structuredContent: Record<string, unknown> }

async function setup(policy: AccessPolicy = configuredPolicy(), withSecondOperator = false) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-mcp-"))
  const fixture = { baseDir, apps: [] as FastifyInstance[] }
  fixtures.push(fixture)
  const loader = new ConfigLoader(baseDir)
  atomicWriteJson(loader.configPath(), { access_policy: policy })
  loader.load()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: loader.configDir(), env })
  if (withSecondOperator) {
    const [first] = auth.listUsers()
    atomicWriteJson(path.join(loader.configDir(), USERS_FILE), {
      users: [first!, { ...first!, id: 2, username: "qa-second" }],
    })
  }
  const session = (id = 1) => ({ cookie: `${SESSION_COOKIE}=${auth.createSession(id).token}` })
  const outbox = new TestOutbox()
  const accessPolicy = () => loader.accessPolicy()
  const messenger = new Messenger(outbox, { accessPolicy, chunkGapMs: 0, chunkChars: 50 })
  const pushDispatch = (text: string, recipient: string, actor: string, recheck: PushRecheck) =>
    messenger.push(text, recipient, actor, "immediate", recheck)
  const app = Fastify()
  fixture.apps.push(app)
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: "synthetic-management-token", ports: resolvePorts(env), accessPolicy,
    hostDiagnostics: false, pushDispatch,
  })

  /** 以登录会话为自己的账号签发令牌，返回明文（仅此一次）。 */
  const issue = async (name = "zcode", headers = session()) => {
    const res = await app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers, payload: { name } })
    expect(res.statusCode).toBe(200)
    return res.json<{ token: { id: string; name: string }; secret: string }>()
  }
  const rpc = (message: Record<string, unknown> | string, headers: Record<string, string> = {}) => app.inject({
    method: "POST", url: "/mcp", headers: { ...PROTOCOL, ...headers }, payload: message,
  })
  const call = (secret: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${secret}`, ...headers })
  const result = (res: Awaited<ReturnType<typeof call>>): RpcResult => res.json().result

  return { app, baseDir, loader, auth, env, outbox, messenger, accessPolicy, pushDispatch, session, issue, rpc, call, result }
}

describe("MCP 接入：握手与工具清单", () => {
  it("initialize 回显受支持的协议版本并声明 tools 能力；通知回 202 无 body；ping 与未知方法符合 JSON-RPC", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const init = await f.rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "synthetic-client", version: "0" } } }, { authorization: `Bearer ${secret}`, "mcp-protocol-version": "2025-11-25" })
    expect(init.statusCode).toBe(200)
    expect(init.headers["content-type"]).toContain("application/json")
    expect(init.json()).toEqual({
      jsonrpc: "2.0", id: 1,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "smbot-messaging", version: "1.0.0" },
        instructions: expect.stringContaining("confirm=true"),
      },
    })
    // 客户端请求不认识的版本：回落到默认版本，由客户端决定是否断开
    const fallback = await f.rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, { authorization: `Bearer ${secret}` })
    expect(fallback.json().result.protocolVersion).toBe("2025-06-18")

    const notice = await f.rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { authorization: `Bearer ${secret}` })
    expect(notice.statusCode).toBe(202)
    expect(notice.body).toBe("")

    const ping = await f.rpc({ jsonrpc: "2.0", id: 3, method: "ping" }, { authorization: `Bearer ${secret}` })
    expect(ping.json()).toEqual({ jsonrpc: "2.0", id: 3, result: {} })

    const unknown = await f.rpc({ jsonrpc: "2.0", id: 4, method: "resources/list" }, { authorization: `Bearer ${secret}` })
    expect(unknown.json().error.code).toBe(-32601)
    const badRpc = await f.rpc({ jsonrpc: "1.0", id: 5, method: "ping" }, { authorization: `Bearer ${secret}` })
    expect(badRpc.json().error.code).toBe(-32600)
    expect(f.outbox.frames).toHaveLength(0)
  })

  it("tools/list 只公开 list_recipients 与 send_message；send_message 必须带 confirm", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const res = await f.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${secret}` })
    const tools = res.json().result.tools as Array<{ name: string; inputSchema: { required: string[] }; annotations: Record<string, boolean> }>
    expect(tools.map((tool) => tool.name)).toEqual(["list_recipients", "send_message"])
    const send = tools.find((tool) => tool.name === "send_message")!
    expect(send.inputSchema.required).toEqual(["recipient", "text", "confirm"])
    expect(send.inputSchema).toHaveProperty("additionalProperties", false)
    expect(tools[0]!.annotations).toMatchObject({ readOnlyHint: true })
    expect(send.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true })
  })

  it("参数类型不对回 -32602，未知工具回 -32602，非法 JSON 回 400", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const badArgs = await f.call(secret, "send_message", { recipient: TARGET, text: "synthetic", confirm: "yes" })
    expect(badArgs.json().error.code).toBe(-32602)
    const unknownTool = await f.call(secret, "send_email", { to: TARGET })
    expect(unknownTool.json().error.code).toBe(-32602)
    const broken = await f.rpc("{not json", { authorization: `Bearer ${secret}`, "content-type": "text/plain" })
    expect(broken.statusCode).toBe(400)
    expect(broken.json().error.code).toBe(-32600)
    // 文本类型的 JSON 请求体也要能解析（部分客户端不带 application/json）
    const textBody = await f.rpc(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }), { authorization: `Bearer ${secret}`, "content-type": "text/plain" })
    expect(textBody.json()).toEqual({ jsonrpc: "2.0", id: 9, result: {} })
    expect(f.outbox.frames).toHaveLength(0)
  })
})

describe("MCP 接入：/mcp 的访问控制", () => {
  it("没有令牌、令牌错误、令牌已撤销一律 401（握手也不例外）；管理令牌不能当 MCP 令牌用", async () => {
    const f = await setup()
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }
    expect((await f.rpc(init)).statusCode).toBe(401)
    expect((await f.rpc(init, { authorization: "Bearer smbmcp_not-a-real-token" })).statusCode).toBe(401)
    expect((await f.rpc(init, BEARER)).statusCode).toBe(401)
    // 后台登录会话的 Cookie 也不能代替 MCP 令牌
    expect((await f.rpc(init, f.session())).statusCode).toBe(401)

    const { token, secret } = await f.issue()
    expect((await f.rpc(init, { authorization: `Bearer ${secret}` })).statusCode).toBe(200)
    const revoke = await f.app.inject({ method: "DELETE", url: `/api/admin/mcp-tokens/${token.id}`, headers: f.session() })
    expect(revoke.statusCode).toBe(200)
    expect((await f.rpc(init, { authorization: `Bearer ${secret}` })).statusCode).toBe(401)
    expect(f.outbox.frames).toHaveLength(0)
  })

  it("带 Origin 的跨站请求 403，同源放行；不支持的 MCP-Protocol-Version 回 400；GET / DELETE 回 405", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const auth = { authorization: `Bearer ${secret}` }
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" }
    expect((await f.rpc(ping, { ...auth, origin: "http://attacker.example", host: "127.0.0.1:3111" })).statusCode).toBe(403)
    expect((await f.rpc(ping, { ...auth, origin: "http://127.0.0.1:3111", host: "127.0.0.1:3111" })).statusCode).toBe(200)
    expect((await f.rpc(ping, { ...auth, "mcp-protocol-version": "1999-01-01" })).statusCode).toBe(400)
    // 没带版本头按规范放行（视为旧版本）
    expect((await f.rpc(ping, { authorization: `Bearer ${secret}` })).statusCode).toBe(200)

    const get = await f.app.inject({ method: "GET", url: "/mcp", headers: auth })
    expect(get.statusCode).toBe(405)
    expect(get.headers.allow).toBe("POST")
    expect((await f.app.inject({ method: "DELETE", url: "/mcp", headers: auth })).statusCode).toBe(405)
    expect(f.outbox.frames).toHaveLength(0)
  })
})

describe("MCP 接入：list_recipients 与 send_message", () => {
  it("list_recipients 给出签发账号的发起工号与可发收件人；不能发送时给出原因", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const ok = f.result(await f.call(secret, "list_recipients"))
    expect(ok.isError).toBe(false)
    expect(ok.structuredContent).toMatchObject({ actor: ACTOR, canSend: true, recipients: [ACTOR, TARGET, PEER] })
    expect(ok.content[0]!.text).toContain(TARGET)

    // 关掉即时派发后，同一令牌立刻看到不能发送的原因
    const view = (await f.app.inject({ method: "GET", url: "/api/admin/access-policy", headers: f.session() })).json()
    view.policy.roles.admin.push.immediate = false
    const saved = await f.app.inject({ method: "PUT", url: "/api/admin/access-policy", headers: f.session(), payload: { policy: view.policy, revision: view.revision } })
    expect(saved.statusCode).toBe(200)
    const off = f.result(await f.call(secret, "list_recipients"))
    expect(off.structuredContent).toMatchObject({ actor: ACTOR, canSend: false, recipients: [], reason: "push_off" })
    expect(off.isError).toBe(false)
    expect(f.outbox.frames).toHaveLength(0)
  })

  it("send_message 经同一条授权链发出一条私聊帧，结果与审计都不含正文和令牌明文", async () => {
    const f = await setup()
    const { secret } = await f.issue("zcode")
    const text = "synthetic mcp body must not reach audit"
    const res = await f.call(secret, "send_message", { recipient: TARGET, text, confirm: true })
    expect(res.statusCode).toBe(200)
    const tool = f.result(res)
    expect(tool.isError).toBe(false)
    expect(tool.content[0]).toEqual({ type: "text", text: `已发送给 ${TARGET}。` })
    expect(tool.structuredContent).toEqual({ ok: true, recipient: TARGET })
    expect(f.outbox.frames).toEqual([expect.objectContaining({
      action: "im_send_text_message_to_single", params: { account: TARGET, text },
    })])
    const audit = JSON.stringify(readAdminAudit(f.baseDir))
    expect(audit).not.toContain(text)
    expect(audit).not.toContain(secret)
    expect(readAdminAudit(f.baseDir).filter((record) => record.action === "mcp-dispatch")).toEqual([expect.objectContaining({
      category: "对外派发", action: "mcp-dispatch", operator: "admin · zcode", target: TARGET, allowed: true, scope: expect.stringContaining(`发起工号 ${ACTOR}`),
    })])
  })

  it("没有 confirm=true 不发送；越权收件人、黑名单人员、群号都不发送并说明原因", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const send = (args: Record<string, unknown>) => f.call(secret, "send_message", args).then(f.result)

    expect((await send({ recipient: TARGET, text: "synthetic", confirm: false })).structuredContent).toMatchObject({ ok: false, reason: "confirm_missing" })
    // 连 confirm 字段都没传：协议层直接按参数错误拒绝
    expect((await f.call(secret, "send_message", { recipient: TARGET, text: "synthetic" })).json().error.code).toBe(-32602)
    expect((await send({ recipient: TARGET, text: "   ", confirm: true })).structuredContent).toMatchObject({ ok: false, reason: "empty_text" })
    expect((await send({ recipient: TARGET, text: "x".repeat(6001), confirm: true })).structuredContent).toMatchObject({ ok: false, reason: "text_too_long" })

    const outside = await send({ recipient: OTHER, text: "synthetic", confirm: true })
    expect(outside.isError).toBe(true)
    expect(outside.structuredContent).toMatchObject({ ok: false, recipient: OTHER, reason: "recipient_out_of_scope" })
    expect(outside.content[0]!.text).toContain("推送范围")
    const group = await send({ recipient: "900002005", text: "synthetic", confirm: true })
    expect(group.structuredContent).toMatchObject({ ok: false, reason: "invalid_recipient" })

    // 拉黑收件人后立即拒发（拉黑会同时撤销指派，原因比「不在范围」更具体）
    const view = (await f.app.inject({ method: "GET", url: "/api/admin/access-policy", headers: f.session() })).json()
    view.policy.blocked.push(TARGET)
    expect((await f.app.inject({ method: "PUT", url: "/api/admin/access-policy", headers: f.session(), payload: { policy: view.policy, revision: view.revision } })).statusCode).toBe(200)
    expect((await send({ recipient: TARGET, text: "synthetic", confirm: true })).structuredContent).toMatchObject({ ok: false, reason: "recipient_not_allowed" })

    expect(f.outbox.frames).toHaveLength(0)
    const denied = readAdminAudit(f.baseDir).filter((record) => record.action === "mcp-dispatch")
    // 七次调用里有一次停在协议层（参数错误，不进工具），其余六次各留一条被拒审计
    expect(denied).toHaveLength(6)
    expect(denied.every((record) => !record.allowed)).toBe(true)
    expect(JSON.stringify(denied)).not.toContain("synthetic")
  })

  it("裸 8 位工号只在生效白名单内唯一后缀匹配时补全；匹配不到或不唯一都拒绝", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const send = (recipient: string) => f.call(secret, "send_message", { recipient, text: "synthetic bare", confirm: true }).then(f.result)
    const save = async (edit: (policy: AccessPolicy) => void) => {
      const view = (await f.app.inject({ method: "GET", url: "/api/admin/access-policy", headers: f.session() })).json()
      edit(view.policy)
      expect((await f.app.inject({ method: "PUT", url: "/api/admin/access-policy", headers: f.session(), payload: { policy: view.policy, revision: view.revision } })).statusCode).toBe(200)
    }

    // h00002004 以 00002004 结尾且唯一 → 补全后按完整工号授权并发送
    expect((await send(" 00002004 ")).structuredContent).toEqual({ ok: true, recipient: PEER })
    expect(f.outbox.frames).toHaveLength(1)
    expect(f.outbox.frames[0]!.params.account).toBe(PEER)

    // 白名单里没有以 00009999 结尾的人
    const miss = await send("00009999")
    expect(miss.isError).toBe(true)
    expect(miss.structuredContent).toMatchObject({ ok: false, reason: "invalid_recipient" })
    expect(miss.content[0]!.text).toContain("完整工号")

    // 已拉黑的人不参与补全
    await save((policy) => { policy.blocked.push(PEER) })
    expect((await send("00002004")).structuredContent).toMatchObject({ ok: false, reason: "invalid_recipient" })

    // 两个同后缀的有效人员 → 不唯一，必须写完整工号（解黑不会自动恢复指派，需重新列名）
    await save((policy) => { policy.blocked = []; policy.people[PEER] = "guest"; policy.people["b00002004"] = "guest" })
    const ambiguous = await send("00002004")
    expect(ambiguous.structuredContent).toMatchObject({ ok: false, reason: "invalid_recipient" })
    expect(ambiguous.content[0]!.text).toContain("h00914276")
    expect(f.outbox.frames).toHaveLength(1)
  })

  it("未绑定工号的账号：令牌可签发但只能看到不能发送的原因，发送被拒且零帧", async () => {
    const f = await setup(configuredPolicy(), true)
    const { secret } = await f.issue("second", f.session(2))
    const list = f.result(await f.call(secret, "list_recipients"))
    expect(list.structuredContent).toMatchObject({ actor: null, canSend: false, recipients: [], reason: "unbound" })
    const send = f.result(await f.call(secret, "send_message", { recipient: ACTOR, text: "synthetic", confirm: true }))
    expect(send.isError).toBe(true)
    expect(send.structuredContent).toMatchObject({ ok: false, reason: "actor_not_allowed" })
    expect(f.outbox.frames).toHaveLength(0)
  })

  it("发送途中解绑操作人或撤销令牌：已发分片不可撤回，剩余分片零帧并报告 source_revoked", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const text = "synthetic multipart content ".repeat(12)
    const send = (key: string) => f.call(key, "send_message", { recipient: TARGET, text, confirm: true }).then(f.result)
    const save = async (edit: (policy: AccessPolicy) => void) => {
      const view = (await f.app.inject({ method: "GET", url: "/api/admin/access-policy", headers: f.session() })).json()
      edit(view.policy)
      const res = await f.app.inject({ method: "PUT", url: "/api/admin/access-policy", headers: f.session(), payload: { policy: view.policy, revision: view.revision } })
      expect(res.statusCode).toBe(200)
    }

    // 第一片发出后解绑操作人：复核发现绑定变化，后续分片零帧（复核与分片之间只隔一个 tick，解绑必须同步落盘）
    const before = (await f.app.inject({ method: "GET", url: "/api/admin/access-policy", headers: f.session() })).json()
    f.outbox.afterFrame = () => {
      f.outbox.afterFrame = undefined
      before.policy.adminBindings = {}
      expect(f.loader.writeAccessPolicy(before.policy, before.revision, new Set(["1"])).ok).toBe(true)
    }
    const unbound = await send(secret)
    expect(unbound.structuredContent).toMatchObject({ ok: false, reason: "source_revoked" })
    expect(f.outbox.frames).toHaveLength(1)
    // 解绑后同一令牌不能再发起
    expect((await send(secret)).structuredContent).toMatchObject({ ok: false, reason: "actor_not_allowed" })
    expect(f.outbox.frames).toHaveLength(1)

    // 重新绑定后换令牌：第一片发出后撤销令牌，同样停在已发分片，令牌随即失效
    await save((policy) => { policy.adminBindings = { "1": ACTOR } })
    const again = await f.issue("retry")
    const store = new McpTokenStore(f.loader.configDir())
    f.outbox.afterFrame = () => {
      f.outbox.afterFrame = undefined
      expect(store.revoke(1, again.token.id)).toBe(true)
    }
    expect((await send(again.secret)).structuredContent).toMatchObject({ ok: false, reason: "source_revoked" })
    expect(f.outbox.frames).toHaveLength(2)
    expect((await f.call(again.secret, "ping")).statusCode).toBe(401)
  })
})

describe("MCP 接入：限流与令牌管理", () => {
  it("send_message 按令牌限流，超限的调用不发送并留审计", async () => {
    const f = await setup()
    const { secret } = await f.issue()
    const limited = Fastify()
    fixtures.at(-1)!.apps.push(limited)
    registerMcpRoutes(limited, {
      baseDir: f.baseDir, auth: f.auth, accessPolicy: f.accessPolicy, pushDispatch: f.pushDispatch,
      tokens: new McpTokenStore(f.loader.configDir()), rateLimit: { max: 2, windowMs: 60_000 },
    })
    const call = () => limited.inject({
      method: "POST", url: "/mcp", headers: { ...PROTOCOL, authorization: `Bearer ${secret}` },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_message", arguments: { recipient: TARGET, text: "synthetic", confirm: true } } },
    })
    expect((await call()).statusCode).toBe(200)
    expect((await call()).statusCode).toBe(200)
    const third = (await call()).json()
    expect(third.result.isError).toBe(true)
    expect(third.result.structuredContent).toEqual({ ok: false, recipient: TARGET, reason: "rate_limited" })
    expect(f.outbox.frames).toHaveLength(2)
    expect(readAdminAudit(f.baseDir).at(-1)).toMatchObject({ action: "mcp-dispatch", allowed: false, scope: expect.stringContaining("限流") })
  })

  it("令牌只能由登录会话管理：匿名 401、管理令牌 403；看不到也撤销不了别人的令牌", async () => {
    const f = await setup(configuredPolicy(), true)
    const mine = await f.issue("mine")
    await f.issue("theirs", f.session(2))

    expect((await f.app.inject({ method: "GET", url: "/api/admin/mcp-tokens" })).statusCode).toBe(401)
    expect((await f.app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers: BEARER, payload: { name: "x" } })).statusCode).toBe(403)
    expect((await f.app.inject({ method: "GET", url: "/api/admin/mcp-tokens", headers: BEARER })).statusCode).toBe(403)

    const mineList = (await f.app.inject({ method: "GET", url: "/api/admin/mcp-tokens", headers: f.session() })).json()
    expect(mineList.tokens.map((item: { name: string }) => item.name)).toEqual(["mine"])
    expect(JSON.stringify(mineList)).not.toContain("secret")
    expect(JSON.stringify(mineList)).not.toContain(mine.secret)
    // 他人令牌：撤销返回 404，且不产生影响
    const theirs = (await f.app.inject({ method: "GET", url: "/api/admin/mcp-tokens", headers: f.session(2) })).json().tokens[0]
    expect((await f.app.inject({ method: "DELETE", url: `/api/admin/mcp-tokens/${theirs.id}`, headers: f.session() })).statusCode).toBe(404)
    // 令牌的记录 ID 不是凭据：拿它当 Bearer 用一律 401
    expect((await f.call(theirs.id, "ping")).statusCode).toBe(401)
  })

  it("令牌文件只存哈希：明文带固定前缀、文件里搜不到明文；名称与数量有上限；签发和撤销留审计", async () => {
    const f = await setup()
    const created = await f.issue("zcode")
    const file = path.join(f.loader.configDir(), MCP_TOKENS_FILE)
    const raw = readFileSync(file, "utf8")
    expect(created.secret.startsWith(MCP_TOKEN_PREFIX)).toBe(true)
    expect(created.secret.length).toBeGreaterThan(40)
    expect(raw).not.toContain(created.secret)
    expect(JSON.parse(raw).tokens[0].tokenHash).toBe(createHash("sha256").update(created.secret).digest("hex"))

    // 使用一次后记录最近使用时间，文件里依然没有明文
    await f.call(created.secret, "list_recipients")
    const used = JSON.parse(readFileSync(file, "utf8")).tokens[0]
    expect(used.lastUsedAt).toBeTruthy()
    expect(readFileSync(file, "utf8")).not.toContain(created.secret)

    expect((await f.app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers: f.session(), payload: { name: "   " } })).statusCode).toBe(400)
    expect((await f.app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers: f.session(), payload: { name: "x".repeat(41) } })).statusCode).toBe(400)
    for (let i = 0; i < MCP_TOKENS_PER_USER - 1; i += 1) await f.issue(`extra-${i}`)
    const overflow = await f.app.inject({ method: "POST", url: "/api/admin/mcp-tokens", headers: f.session(), payload: { name: "one-too-many" } })
    expect(overflow.statusCode).toBe(400)
    expect(overflow.json().error).toContain(String(MCP_TOKENS_PER_USER))

    // 文件损坏时按「没有令牌」处理：谁都发不了
    atomicWriteJson(file, { tokens: "corrupt" })
    expect((await f.call(created.secret, "ping")).statusCode).toBe(401)

    const tokenAudit = readAdminAudit(f.baseDir).filter((record) => record.action.startsWith("mcp-token-"))
    expect(tokenAudit.map((record) => record.action)).toContain("mcp-token-create")
    expect(JSON.stringify(tokenAudit)).not.toContain(created.secret)
  })

  it("后台账号被删除后，它名下的令牌随之失效", async () => {
    const f = await setup(configuredPolicy(), true)
    const { secret } = await f.issue("second", f.session(2))
    expect((await f.call(secret, "ping")).statusCode).toBe(200)
    atomicWriteJson(path.join(f.loader.configDir(), USERS_FILE), { users: f.auth.listUsers().filter((user) => user.id !== 2) })
    expect((await f.call(secret, "ping")).statusCode).toBe(401)
  })
})
