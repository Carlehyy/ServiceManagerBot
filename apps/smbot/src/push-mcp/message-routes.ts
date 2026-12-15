/**
 * MCP Streamable HTTP 入口（仅注册在 UI 回环应用上，不复用角色派发的 /mcp）。
 *
 * 传输口径：官方 SDK 无状态 Streamable HTTP（sessionIdGenerator: undefined），
 * 每个请求新建 McpServer + 传输并按 JSON 响应返回（enableJsonResponse）；
 * 不建会话，GET/DELETE 一律 405（同样先过回环与同源校验）；请求体上限 64 KiB。
 *
 * 接入安全：
 * - 仅回环：Host 头与实际 socket 双重校验（isLocalRequest），不满足按 404 处理不暴露入口；
 * - 同源：带 Origin 时必须与 Host 同源（isSameOrigin）；本地 SDK 不带 Origin 也允许；
 * - 认证（含 initialize）：只认 Bearer MCP 密钥（随机签发、SHA256 落盘比对）且签发账号仍存在；
 *   共享管理 Bearer 与 Cookie 会话一律不认；密钥存储损坏时 fail closed；
 * - 限流：每有效密钥 20 请求/分（滑动窗口），超限 429；
 * - 不接受 JSON-RPC 批量数组：一个 HTTP 请求只处理一条消息，避免绕过按请求限流。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { isLocalRequest, isSameOrigin } from "../message-push/origin.js"
import { McpRateLimiter } from "./rate-limit.js"
import { buildMcpServer } from "./tools.js"
import { McpTokenStore, mcpTokensPath, type McpKeyRecord } from "./tokens.js"
import type { McpRouteDeps } from "./types.js"

export interface McpMessageRoutesDeps extends McpRouteDeps {
  /** 测试注入：密钥存储实例（默认按 baseDir/eabot_config/smbot_push_mcp_keys.json）。 */
  store?: McpTokenStore
  /** 测试注入：限流窗口的时钟。 */
  now?: () => number
  /** 测试注入：窗口内限额（默认 20/分）。 */
  limitPerMinute?: number
}

export const PUSH_MCP_ENDPOINT = "/mcp/message-push"

/** 请求体上限：6000 字正文按 UTF-8 转义放大后仍有充足余量。 */
const MCP_BODY_LIMIT_BYTES = 64 * 1024

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization
  if (typeof header !== "string") return null
  const match = /^Bearer (\S+)$/i.exec(header.trim())
  return match ? match[1]! : null
}

function methodNotAllowed(reply: FastifyReply): FastifyReply {
  return reply.code(405).header("allow", "POST").send({ error: "Method Not Allowed", code: "method_not_allowed" })
}

export async function registerMcpMessageRoutes(app: FastifyInstance, deps: McpMessageRoutesDeps): Promise<void> {
  const store = deps.store ?? new McpTokenStore(mcpTokensPath(deps.baseDir))
  const limiter = new McpRateLimiter(deps.limitPerMinute ?? 20, 60_000, deps.now)

  /** 入口前置校验：回环 + 同源；不满足分别按 404/403 处理（GET/DELETE 同样先过）。 */
  function entryGuard(req: FastifyRequest, reply: FastifyReply): boolean {
    if (!isLocalRequest(req)) {
      reply.code(404).send({ error: "Not Found", code: "not_found" })
      return false
    }
    if (!isSameOrigin(req)) {
      reply.code(403).send({ error: "跨源请求被拒绝", code: "cross_origin" })
      return false
    }
    return true
  }

  /** 最小认证：有效 Bearer 密钥 + 签发账号仍存在（重查，不缓存）。 */
  function authenticate(req: FastifyRequest, reply: FastifyReply): McpKeyRecord | null {
    const token = bearerToken(req)
    const record = token ? store.findByToken(token) : null
    const ownerAlive = record ? deps.auth.listUsers().some((u) => u.id === record.createdBy) : false
    if (!record || !ownerAlive) {
      reply.code(401).header("www-authenticate", "Bearer").send({ error: "无效的 MCP 密钥", code: "unauthorized" })
      return null
    }
    return record
  }

  // 无会话设计：GET（SSE 流）与 DELETE（会话终结）都不提供。
  app.get(PUSH_MCP_ENDPOINT, async (req, reply) => (entryGuard(req, reply) ? methodNotAllowed(reply) : reply))
  app.delete(PUSH_MCP_ENDPOINT, async (req, reply) => (entryGuard(req, reply) ? methodNotAllowed(reply) : reply))

  app.post(PUSH_MCP_ENDPOINT, { bodyLimit: MCP_BODY_LIMIT_BYTES }, async (req, reply) => {
    if (!entryGuard(req, reply)) return reply
    const record = authenticate(req, reply)
    if (!record) return reply
    const retryAfter = limiter.hit(record.id)
    if (retryAfter > 0) {
      return reply.code(429).header("retry-after", String(retryAfter)).send({ error: "请求过于频繁，请稍后再试", code: "rate_limited", retryAfter })
    }
    // 单请求单消息：批量数组（含多条 callTool）一律拒绝，防止绕过按请求限流。
    if (Array.isArray(req.body)) {
      return reply.code(400).send({ error: "JSON-RPC 批量请求不受支持，请逐条发送", code: "batch_not_supported" })
    }

    const server = buildMcpServer(deps, store, { id: record.id, tokenHash: record.tokenHash })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MCP_BODY_LIMIT_BYTES,
    })
    await server.connect(transport)
    reply.hijack()
    reply.raw.on("close", () => {
      void transport.close()
      void server.close()
    })
    try {
      await transport.handleRequest(req.raw, reply.raw, req.body as unknown)
    } catch {
      // 传输层异常只做兜底收尾，不回显细节。
      if (!reply.raw.headersSent) reply.raw.statusCode = 500
      if (!reply.raw.writableEnded) reply.raw.end()
    }
    return reply
  })
}
