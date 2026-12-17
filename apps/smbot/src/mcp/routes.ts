/**
 * MCP 路由：/mcp（给 MCP 客户端的 JSON-RPC 端点）与 /api/admin/mcp-tokens（后台签发、撤销令牌）。
 *
 * /mcp 挂在 /api/ 之外，不走后台登录钩子，改用每个后台账号自己的 MCP 令牌（Authorization: Bearer）：
 * 无令牌一律 401，连 initialize、tools/list 也不例外；带 Origin 的请求必须同源（防 DNS 重绑定）。
 * 发送经 governedDispatch，与后台手动派发走同一条授权链、记同一份审计。
 */
import { createHash } from "node:crypto"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { AccessPolicy } from "../acl/access-policy.js"
import { recordAdminAudit } from "../admin/audit.js"
import { DISPATCH_TEXT_MAX, describePushAccess, governedDispatch, type DispatchDeps, type DispatchDenyReason, type PushAccessReason } from "../admin/dispatch.js"
import type { AuthService } from "../admin/auth.js"
import { handleMcpMessage, MCP_PROTOCOL_VERSIONS, type McpTools } from "./protocol.js"
import { MCP_TOKEN_NAME_MAX, MCP_TOKENS_PER_USER, type McpTokenStore } from "./tokens.js"

export const MCP_ENDPOINT = "/mcp"
/** send_message 的调用频率上限（按令牌计；规范要求服务端对工具调用限流）。 */
export const MCP_SEND_RATE_MAX = 20
export const MCP_SEND_RATE_WINDOW_MS = 60_000

/** 被拒原因 → 给模型和使用者看的说明。 */
export const DISPATCH_DENY_TEXT: Record<DispatchDenyReason, string> = {
  confirm_missing: "还没有确认发送（需要 confirm=true）。",
  invalid_recipient: "收件人必须是完整工号（如 h00914276），且在人员白名单内。",
  empty_text: "消息内容不能为空。",
  text_too_long: `消息内容超过 ${DISPATCH_TEXT_MAX} 字。`,
  actor_not_allowed: "签发令牌的后台账号没有绑定有效的 WeLink 工号，请联系机主在权限策略（access_policy 的 adminBindings）中补齐绑定。",
  push_not_allowed: "绑定工号所在的角色没有开启即时派发，或推送范围是「仅原路回复」，请先由管理员调整该角色的权限策略。",
  recipient_not_allowed: "收件人不在生效的人员白名单内。",
  recipient_out_of_scope: "收件人不在当前角色的推送范围内。",
  channel_unavailable: "派发通道未启用。",
  policy_not_configured: "权限策略未配置或无效。",
  source_revoked: "发送途中授权被撤销，剩余内容没有发出。",
  send_failed: "发送失败：服务经理智能团队 没有连上 WeLink 网关，或网关拒收了这条消息。",
}

const PUSH_ACCESS_TEXT: Record<PushAccessReason, string> = {
  unbound: "后台账号没有绑定有效的 WeLink 工号。",
  unassigned: "绑定的工号没有有效角色（不在白名单或已拉黑）。",
  push_off: "角色没有开启即时派发。",
  reply_only: "角色的推送范围是「仅原路回复」。",
}

/** 滑动窗口限流（内存实现，单机足够）：窗口内第 max 次之后一律拒绝。 */
class RateLimiter {
  private readonly hits = new Map<string, number[]>()
  constructor(private readonly max: number, private readonly windowMs: number) {}

  /** 记一次调用并判断是否放行。 */
  take(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs)
    recent.push(now)
    this.hits.set(key, recent)
    return recent.length <= this.max
  }
}

/** 规范要求校验 Origin：浏览器带 Origin 的请求必须与访问地址同源；非浏览器客户端不带 Origin，放行。 */
function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === String(req.headers.host ?? "").toLowerCase()
  } catch {
    return false
  }
}

function bearer(header: unknown): string {
  if (typeof header !== "string") return ""
  const [kind, ...rest] = header.split(" ")
  return (kind ?? "").toLowerCase() === "bearer" ? rest.join(" ").trim() : ""
}

function jsonBody(body: unknown): { ok: true; message: unknown } | { ok: false } {
  if (typeof body !== "string") return { ok: true, message: body }
  try {
    return { ok: true, message: JSON.parse(body) }
  } catch {
    return { ok: false }
  }
}

export interface McpRouteDeps {
  baseDir: string
  auth: AuthService
  accessPolicy: () => AccessPolicy | null
  pushDispatch?: DispatchDeps["pushDispatch"]
  tokens: McpTokenStore
  /** 测试注入：send_message 的限流窗口与上限。 */
  rateLimit?: { max: number; windowMs: number }
}

const SESSION_ONLY = "MCP 令牌只能由登录会话管理，管理令牌（Bearer）不能签发或撤销"

export function registerMcpRoutes(app: FastifyInstance, deps: McpRouteDeps): void {
  const maxSends = deps.rateLimit?.max ?? MCP_SEND_RATE_MAX
  const limiter = new RateLimiter(maxSends, deps.rateLimit?.windowMs ?? MCP_SEND_RATE_WINDOW_MS)
  const httpError = (reply: FastifyReply, status: 400 | 401 | 403, code: number, message: string) =>
    reply.code(status).send({ jsonrpc: "2.0", id: null, error: { code, message } })

  app.post(MCP_ENDPOINT, async (req, reply) => {
    if (!sameOrigin(req)) return httpError(reply, 403, -32001, "Origin 与服务地址不同源，已拒绝")
    const version = req.headers["mcp-protocol-version"]
    if (version !== undefined && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(String(version))) {
      return httpError(reply, 400, -32602, `不支持的 MCP-Protocol-Version：${String(version)}`)
    }
    const token = bearer(req.headers.authorization)
    const identity = token ? deps.tokens.verify(token) : null
    if (!identity) return httpError(reply, 401, -32001, "需要有效的 MCP 令牌（Authorization: Bearer）")
    deps.tokens.touch(token)

    const user = deps.auth.listUsers().find((item) => item.id === identity.userId)
    // 后台账号已删除时，它名下的令牌一并失效（绑定是按账号 ID 认的，不能让已删除的账号继续派发）。
    if (!user) return httpError(reply, 401, -32001, "令牌对应的后台账号已不存在，令牌无效")

    const body = jsonBody(req.body)
    if (!body.ok) return httpError(reply, 400, -32600, "请求体不是合法的 JSON")

    const operator = `${user.username} · ${identity.name}`
    const tokenKey = createHash("sha256").update(token).digest("hex")
    const audit = (allowed: boolean, target: string, scope: string) =>
      recordAdminAudit({ baseDir: deps.baseDir, operator, category: "对外派发", action: "mcp-dispatch", target, scope, allowed })

    const tools: McpTools = {
      describe: () => {
        const access = describePushAccess(deps.accessPolicy(), identity.userId)
        const blocked = access.reason ? { reason: access.reason, message: PUSH_ACCESS_TEXT[access.reason] } : {}
        const detail = access.reason ? PUSH_ACCESS_TEXT[access.reason] : ""
        return {
          text: access.canSend
            ? `当前身份 ${access.actor}（${access.roleName}）可以给以下同事发私聊：${access.recipients.join("、")}。`
            : `当前身份不能主动发送：${detail}`,
          data: { actor: access.actor, role: access.roleName, canSend: access.canSend, recipients: access.recipients, ...blocked },
        }
      },
      send: async (args) => {
        const recipient = args.recipient.trim()
        if (!limiter.take(tokenKey)) {
          audit(false, recipient || "-", "触发限流，拒绝派发")
          return {
            text: `未发送：发送过于频繁（每分钟最多 ${maxSends} 次），请稍后再试。`,
            isError: true,
            data: { ok: false, recipient, reason: "rate_limited" },
          }
        }
        const outcome = await governedDispatch(
          { baseDir: deps.baseDir, accessPolicy: deps.accessPolicy, pushDispatch: deps.pushDispatch },
          {
            recipient: args.recipient,
            text: args.text,
            confirm: args.confirm,
            operator,
            operatorId: identity.userId,
            action: "mcp-dispatch",
            sourceValid: () => deps.tokens.verify(token)?.userId === identity.userId,
          },
        )
        if (outcome.ok) return { text: `已发送给 ${outcome.recipient}。`, data: { ok: true, recipient: outcome.recipient } }
        return { text: `未发送：${DISPATCH_DENY_TEXT[outcome.reason]}`, isError: true, data: { ok: false, recipient, reason: outcome.reason } }
      },
    }

    const result = await handleMcpMessage(body.message, tools)
    return result.body === undefined ? reply.code(result.status).send() : reply.code(result.status).send(result.body)
  })

  // 无状态服务不提供 SSE 流，也不分配会话：GET / DELETE 按规范回 405。
  app.get(MCP_ENDPOINT, (_req, reply) =>
    reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "本服务不提供 SSE 流，请用 POST 发送消息" } }))
  app.delete(MCP_ENDPOINT, (_req, reply) =>
    reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "本服务无会话，无需终止" } }))

  // ---- 令牌管理：只能由登录会话管理自己的令牌；管理令牌（Bearer）没有账号身份，一律 403 ----

  app.get("/api/admin/mcp-tokens", async (req, reply) => {
    const user = req.authUser
    if (!user) return reply.code(403).send({ ok: false, error: SESSION_ONLY })
    return { ok: true, tokens: deps.tokens.list(user.id) }
  })

  app.post("/api/admin/mcp-tokens", async (req, reply) => {
    const user = req.authUser
    if (!user) return reply.code(403).send({ ok: false, error: SESSION_ONLY })
    const body = (req.body ?? {}) as { name?: unknown }
    const created = deps.tokens.create(user.id, typeof body.name === "string" ? body.name : "")
    const audit = (allowed: boolean, target: string, scope: string) =>
      recordAdminAudit({ baseDir: deps.baseDir, operator: user.username, category: "名单与策略", action: "mcp-token-create", target, scope, allowed })
    if ("error" in created) {
      // 审计只记账号与结果，绝不记令牌明文。
      const message = created.error === "limit_reached"
        ? `每个后台账号最多保留 ${MCP_TOKENS_PER_USER} 个令牌，请先撤销不用的令牌`
        : `令牌名称不能为空，且不超过 ${MCP_TOKEN_NAME_MAX} 个字符`
      audit(false, user.username, `签发被拒：${message}`)
      return reply.code(400).send({ ok: false, error: message })
    }
    audit(true, `${user.username} / ${created.view.name}`, "签发 MCP 令牌（仅限该账号绑定工号的即时派发范围）")
    // 明文只在这一次响应里出现，之后服务端只留哈希。
    return { ok: true, token: created.view, secret: created.token }
  })

  app.delete("/api/admin/mcp-tokens/:id", async (req, reply) => {
    const user = req.authUser
    if (!user) return reply.code(403).send({ ok: false, error: SESSION_ONLY })
    const id = String((req.params as { id?: string }).id ?? "")
    if (!deps.tokens.revoke(user.id, id)) return reply.code(404).send({ ok: false, error: "令牌不存在或已撤销" })
    recordAdminAudit({ baseDir: deps.baseDir, operator: user.username, category: "名单与策略", action: "mcp-token-revoke", target: `${user.username} / ${id}`, scope: "撤销 MCP 令牌", allowed: true })
    return { ok: true }
  })
}
