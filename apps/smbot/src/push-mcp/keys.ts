/**
 * MCP 密钥管理 API（注册在管理路由内，UI 密钥管理页调用）。
 *
 * 契约（UI API）：
 * - GET  /api/admin/message-push/keys        => { keys: [{id,name,scope,recipients,createdAt}], enabled }
 * - POST /api/admin/message-push/keys        {name,scope,recipients,confirmAll?} => {key,token}（明文 token 只返回一次）
 * - PATCH /api/admin/message-push/keys/:id   {scope,recipients,confirmAll?} => {key}
 * - DELETE /api/admin/message-push/keys/:id  => {ok:true}
 * - 当前监听未启用 MCP 推送入口时，仅允许查询、撤销；错误统一 {error, code}。
 *
 * 安全口径：
 * - 只认有效 Cookie 会话（req.authUser + req.sessionToken，实时重查会话），共享管理 Bearer 不能管理密钥；
 * - 同源校验（isSameOrigin，缺 Origin 视为同源），所有响应 no-store；
 * - 每个签发账号最多 5 把；whitelist 收件人逐个经员工目录确认生效且去重后最多 100 个；all 需 confirmAll:true；
 * - 审计只记密钥 ID、操作账号 ID、范围类型与人数（经 admin-audit，绝不记名称、明文或名单）。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { recordAdminAudit } from "../admin/audit.js"
import { parseCookies, SESSION_COOKIE, type AuthUser } from "../admin/auth.js"
import { isSameOrigin } from "../message-push/origin.js"
import { isRecord, pushErrorResponse, PushError } from "../message-push/errors.js"
import {
  keyViewOf,
  MAX_WHITELIST_RECIPIENTS,
  McpTokenStore,
  mcpTokensPath,
  type McpKeyScope,
} from "./tokens.js"
import type { McpRouteDeps } from "./types.js"

export interface McpKeyRoutesDeps extends McpRouteDeps {
  enabled: boolean
  store?: McpTokenStore
}

const NAME_MAX = 64
const RECIPIENTS_INPUT_MAX = 1000

function badRequest(code: string, error: string): PushError {
  return new PushError(400, code, error)
}

function parseName(value: unknown): string {
  if (typeof value !== "string") throw badRequest("invalid_name", "密钥名称须为 1-64 个字符")
  const name = value.trim()
  if (!name || name.length > NAME_MAX || /[\x00-\x1f\x7f]/.test(name)) {
    throw badRequest("invalid_name", "密钥名称须为 1-64 个字符，且不含控制字符")
  }
  return name
}

/** 范围校验：all 不带名单且必须 confirmAll；whitelist 名单逐个过在线员工目录（须在职）并去重限长。 */
async function parseScope(deps: McpKeyRoutesDeps, body: Record<string, unknown>): Promise<{ scope: McpKeyScope; recipients: string[] }> {
  const scope = body.scope
  const recipients = body.recipients ?? []
  if (!Array.isArray(recipients) || recipients.length > RECIPIENTS_INPUT_MAX) {
    throw badRequest("invalid_recipients", "收件人名单格式不正确")
  }
  if (scope === "all") {
    if (recipients.length > 0) throw badRequest("invalid_recipients", "all 范围不需要收件人名单")
    if (body.confirmAll !== true) throw badRequest("confirm_required", "开启全部范围需要 confirmAll:true 二次确认")
    return { scope: "all", recipients: [] }
  }
  if (scope === "whitelist") {
    if (!recipients.length) throw badRequest("invalid_recipients", "whitelist 范围需要至少 1 个收件人")
    // confirmAll 只属于 all 范围的二次确认；whitelist 忽略该字段。
    // 在线目录逐个核验：并发与去重由目录提供方负责，这里只按入参顺序取第一个无效项。
    const employees = await Promise.all(recipients.map((recipient) => deps.push.directory.find(recipient)))
    const unique = new Map<string, string>()
    for (let i = 0; i < employees.length; i++) {
      const employee = employees[i]
      // 不回显原始入参（可能来自不可信请求体），只给序号定位。
      if (!employee) throw badRequest("recipient_not_active", `第 ${i + 1} 个收件人不在在职员工目录中，请先核对账号`)
      unique.set(employee.account, employee.account)
    }
    const list = [...unique.keys()]
    if (list.length < 1 || list.length > MAX_WHITELIST_RECIPIENTS) {
      throw badRequest("invalid_recipients", `收件人名单去重后须为 1-${MAX_WHITELIST_RECIPIENTS} 个账号`)
    }
    return { scope: "whitelist", recipients: list }
  }
  throw badRequest("invalid_scope", "scope 只能是 all 或 whitelist")
}

function auditScope(scope: McpKeyScope, count: number): string {
  return scope === "all" ? "mcp:all" : `mcp:whitelist:${count}`
}

export async function registerMcpKeyRoutes(app: FastifyInstance, deps: McpKeyRoutesDeps): Promise<void> {
  const store = deps.store ?? new McpTokenStore(mcpTokensPath(deps.baseDir))

  // 兼容独立装配（未经 registerAdminRoutes）：保证 req.authUser/req.sessionToken 装饰存在。
  if (!app.hasRequestDecorator("authUser")) app.decorateRequest("authUser", null)
  if (!app.hasRequestDecorator("sessionToken")) app.decorateRequest("sessionToken", null)

  const privateResponse = {
    onRequest: async (_req: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "no-store")
    },
  }

  /** 会话守卫：同源 + 有效 Cookie 会话（实时重查，登出即失效）；Bearer 方式不算会话。 */
  async function sessionOf(req: FastifyRequest, reply: FastifyReply): Promise<AuthUser | null> {
    if (!isSameOrigin(req)) {
      reply.code(403).send({ error: "跨源请求被拒绝", code: "cross_origin" })
      return null
    }
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? null
    const user = token ? deps.auth.userBySession(token) : null
    req.sessionToken = token
    req.authUser = user
    if (!user || !token) {
      reply.code(401).send({ error: "请先登录（密钥管理仅支持管理会话）", code: "unauthorized" })
      return null
    }
    return user
  }

  function requireEnabled() {
    if (!deps.enabled) throw new PushError(503, "mcp_unavailable", "当前监听未启用消息推送 MCP 入口")
  }

  app.get("/api/admin/message-push/keys", privateResponse, async (req, reply) => {
    const user = await sessionOf(req, reply)
    if (!user) return reply
    try {
      return { keys: store.list(user.id), enabled: deps.enabled }
    } catch (error) {
      const { status, body } = pushErrorResponse(error)
      return reply.code(status).send(body)
    }
  })

  app.post("/api/admin/message-push/keys", privateResponse, async (req, reply) => {
    const user = await sessionOf(req, reply)
    if (!user) return reply
    try {
      requireEnabled()
      if (!isRecord(req.body)) throw badRequest("invalid_body", "请求体格式不正确")
      const name = parseName(req.body.name)
      const { scope, recipients } = await parseScope(deps, req.body)
      const { record, token } = store.create({ name, scope, recipients, createdBy: user.id })
      recordAdminAudit({
        baseDir: deps.baseDir,
        operator: String(user.id),
        category: "名单与策略",
        action: "mcp-key-create",
        target: record.id,
        scope: auditScope(record.scope, record.recipients.length),
      })
      return reply.code(201).send({ key: keyViewOf(record), token })
    } catch (error) {
      const { status, body } = pushErrorResponse(error)
      return reply.code(status).send(body)
    }
  })

  app.patch("/api/admin/message-push/keys/:id", privateResponse, async (req, reply) => {
    const user = await sessionOf(req, reply)
    if (!user) return reply
    try {
      requireEnabled()
      const id = String((req.params as Record<string, unknown>).id ?? "")
      if (!isRecord(req.body)) throw badRequest("invalid_body", "请求体格式不正确")
      const { scope, recipients } = await parseScope(deps, req.body)
      // 只允许改本人的密钥；他人/未知 ID 同样 404。
      const record = store.update(id, { scope, recipients }, user.id)
      recordAdminAudit({
        baseDir: deps.baseDir,
        operator: String(user.id),
        category: "名单与策略",
        action: "mcp-key-update",
        target: record.id,
        scope: auditScope(record.scope, record.recipients.length),
      })
      return { key: keyViewOf(record) }
    } catch (error) {
      const { status, body } = pushErrorResponse(error)
      return reply.code(status).send(body)
    }
  })

  app.delete("/api/admin/message-push/keys/:id", privateResponse, async (req, reply) => {
    const user = await sessionOf(req, reply)
    if (!user) return reply
    try {
      const id = String((req.params as Record<string, unknown>).id ?? "")
      // 删除前留档范围类型与人数（按本人作用域重查一次；他人密钥在此即 404，不审计他人元数据）。
      const before = store.findById(id, user.id)
      store.remove(id, user.id)
      recordAdminAudit({
        baseDir: deps.baseDir,
        operator: String(user.id),
        category: "名单与策略",
        action: "mcp-key-delete",
        target: id,
        scope: before ? auditScope(before.scope, before.recipients.length) : "mcp:none",
      })
      return { ok: true }
    } catch (error) {
      const { status, body } = pushErrorResponse(error)
      return reply.code(status).send(body)
    }
  })
}
