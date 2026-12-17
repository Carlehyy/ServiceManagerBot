import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { isIP } from "node:net"
import { isLocalRequest, isSameOrigin } from "../message-push/origin.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import {
  INTEGRATION_ERRORS, XIAOLUBAN_MCP_PATH, XIAOLUBAN_TEXT_MAX, IntegrationError, normalizeXiaolubanRecipient,
} from "./contracts.js"
import type { XiaolubanService } from "./service.js"

const BODY_LIMIT = 64 * 1024
const SEND_TOOL: Tool = {
  name: "send_welink_message",
  title: "小鲁班发送 WeLink 私聊",
  description: "以小鲁班名义发 WeLink 私聊，单向且不可撤回。收件人默认为调用者本人工号、可指定他人；调用前向用户展示收件人与完整正文并取得确认再传 confirm: true。请保留 request_id；结果未确认时先到 WeLink 核对，不要自动重发或换一个 ID 再发。同一 request_id 只对应一次发送，换收件人或改正文都须换新的 request_id。服务已受理不代表已送达。",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", minLength: 1, maxLength: 6000, description: "用户确认的纯文本正文" },
      // 这里不写 pattern / 长度：服务端的规则是“去首尾空白后再校验”，数据模式若卡原始长度会把服务端接受的写法提前拒掉。
      recipient: { type: "string", description: "收件人工号（3 到 32 位英文字母或数字）；不传时默认为调用者本人工号" },
      confirm: { const: true, description: "已取得用户对收件人和正文的确认" },
      request_id: { type: "string", format: "uuid", description: "为这次发送生成并保留的 UUID v4" },
    },
    required: ["text", "confirm", "request_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
}
const sendArgs = z.strictObject({
  text: z.string().min(1).refine(text => Array.from(text).length <= XIAOLUBAN_TEXT_MAX),
  recipient: z.string().optional(),
  confirm: z.literal(true),
  request_id: z.uuidv4(),
})
/** 收件人不合规时的固定文案（与核心的固定错误同文）。 */
const RECIPIENT_INVALID = INTEGRATION_ERRORS.integration_recipient_invalid.message
/** 缺省收件人取不到时的固定文案：不回显账号信息，只提示显式指定。 */
const RECIPIENT_DEFAULT_UNAVAILABLE = "无法确定默认收件人：请用 recipient 指定收件人工号（3 到 32 位英文字母或数字）"

function toolError(code: string, error: string) {
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code, error }) }] }
}

/**
 * 公网入口限流的来源键，只由真实连接地址得出（不读取 X-Forwarded-For）：
 * - IPv4 按单个地址计数；IPv4 映射形式的 IPv6（::ffff:a.b.c.d）按其中的 IPv4 地址计数；
 * - IPv6 按规范化后的 /64 计数：同一前缀内轮换地址共用一份额度，也只占来源表的一项，
 *   压缩、完整、大小写或前导零等不同写法得到同一个键；
 * - 无法识别的写法按原字符串计数。
 */
function entrySourceKey(remote: string | undefined): string {
  const raw = (remote ?? "unknown").split("%")[0]!.toLowerCase()
  const kind = isIP(raw)
  if (kind !== 6) return raw
  let canonical = raw
  // 与 readXiaolubanHttpsSettings 相同的做法：借 URL 的主机名解析得到 IPv6 的规范写法。
  try {
    canonical = new URL(`http://[${raw}]/`).hostname.slice(1, -1)
  } catch {
    // 解析不了时按原写法继续。
  }
  // 展开成 8 组，才能在压缩写法下可靠地取到前 64 位。
  const [head = "", tail] = canonical.split("::")
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
  if (groups.length !== 8) return raw
  // IPv4 映射形式：前 80 位为 0、接着 16 位为 1。规范写法是十六进制，所以按组识别。
  if (groups[5] === "ffff" && groups.slice(0, 5).every((group) => group === "0")) {
    const high = Number.parseInt(groups[6]!, 16)
    const low = Number.parseInt(groups[7]!, 16)
    return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join(".")
  }
  return `6:${groups.slice(0, 4).join(":")}`
}

/** accountId 是这把密钥所属的账号（入口已鉴权）：不传 recipient 时，缺省收件人按它解析。 */
function buildServer(service: XiaolubanService, token: string, accountId: number): Server {
  const server = new Server({ name: "smbot-xiaoluban", version: "1.0.0" }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [SEND_TOOL] }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name !== SEND_TOOL.name) return toolError("tool_not_found", "此 MCP 不提供该工具")
    const parsed = sendArgs.safeParse(params.arguments)
    if (!parsed.success) return toolError("invalid_request", "只接受正文、显式确认、UUID v4 请求编号和可选的收件人工号")
    try {
      // 收件人是请求级的：传了就按约定形态校验；不传则取密钥所属账号的本人用户名。
      // 两种情况都得不到合规的收件人时一律拒绝，绝不退回到任何固定收件人。
      const explicit = parsed.data.recipient
      const recipient = explicit === undefined ? service.defaultRecipient(accountId) : normalizeXiaolubanRecipient(explicit)
      if (recipient === null) return toolError("invalid_request", explicit === undefined ? RECIPIENT_DEFAULT_UNAVAILABLE : RECIPIENT_INVALID)
      const result = await service.sendWithKey(token, parsed.data.text, parsed.data.request_id, recipient)
      const ok = result.outcome === "accepted"
      const message = ok ? "小鲁班已受理，请到 WeLink 核对是否收到"
        : result.outcome === "unknown" ? "结果未确认，请先到 WeLink 核对，不要自动重发" : "小鲁班未受理本次发送"
      return { isError: !ok, content: [{ type: "text" as const, text: JSON.stringify({ ok, ...result, message }) }] }
    } catch (error) {
      return error instanceof IntegrationError ? toolError(error.code, error.message)
        : toolError("tool_failed", "结果未确认，请先到 WeLink 核对，不要自动重发")
    }
  })
  return server
}

export function registerXiaolubanMcpRoutes(app: FastifyInstance, deps: {
  service: XiaolubanService
  limiter: McpRateLimiter
  /** 只有独立 HTTPS 应用可传入；明文入口与后台同 origins 提供（含局域网），非回环来源按来源限流。 */
  publicUrl?: URL
}): void {
  // 来源限流闸门：专用 HTTPS 入口对所有来源生效；明文入口经使用者确认对局域网开放后，
  // 仅对非回环来源生效（回环本机不受来源额度限制，仍受每账号额度约束），以约束局域网未鉴权探测。
  const entryLimiter = new McpRateLimiter(120, 60_000, () => Date.now(), 1024)
  const failure = (reply: FastifyReply, status: number, kind: string, error: string) =>
    reply.code(status).send({ jsonrpc: "2.0", id: null, error: { code: status === 400 ? -32600 : -32000, message: error, data: { code: kind } } })

  const onRequest = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store")
    const authority = req.headers.host?.toLowerCase()
    const target = deps.publicUrl
    // 专用 HTTPS 入口校验协议与对外 Host；明文入口与后台同 origins 提供（含局域网，使用者已确认），
    // 不再按回环拒绝——权限仍由 Bearer 密钥与同源校验把关。
    const reachable = target
      ? req.protocol === "https" && (authority === target.host || (!target.port && authority === `${target.host}:443`))
      : true
    if (!reachable || req.url !== XIAOLUBAN_MCP_PATH) return failure(reply, 404, "not_found", "入口不存在")
    const fetchSite = req.headers["sec-fetch-site"]
    if (fetchSite === "cross-site" || fetchSite === "same-site" || !isSameOrigin(req)) {
      return failure(reply, 403, "origin_rejected", "不允许跨站请求")
    }
    const applyEntryLimit = target ? true : !isLocalRequest(req)
    if (applyEntryLimit) {
      const retryAfter = entryLimiter.hit(entrySourceKey(req.socket.remoteAddress))
      if (retryAfter) return failure(reply.header("retry-after", String(retryAfter)), 429, "rate_limited", "请求过于频繁，请稍后重试")
    }
  }
  const methodNotAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    failure(reply.header("allow", "POST"), 405, "method_not_allowed", "仅支持 POST")

  app.get(XIAOLUBAN_MCP_PATH, { onRequest }, methodNotAllowed)
  app.delete(XIAOLUBAN_MCP_PATH, { onRequest }, methodNotAllowed)
  app.post(XIAOLUBAN_MCP_PATH, {
    onRequest,
    bodyLimit: BODY_LIMIT,
    errorHandler(error, _req, reply) {
      const status = error.statusCode ?? 500
      if (status === 413) return failure(reply, 413, "request_too_large", "请求体过大")
      if (status === 400 || status === 415) return failure(reply, 400, "invalid_request", "请求体格式不正确")
      return failure(reply, 500, "transport_failed", "MCP 请求未完成")
    },
  }, async (req, reply) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1]
    let account
    try {
      account = token ? deps.service.authenticate(token) : null
    } catch {
      return failure(reply, 503, "integration_unavailable", "外部集成暂时不可用")
    }
    if (!account || !token) return failure(reply.header("www-authenticate", "Bearer"), 401, "unauthorized", "无效的 MCP 密钥")
    const retryAfter = deps.limiter.hit(String(account.id))
    if (retryAfter) return failure(reply.header("retry-after", String(retryAfter)), 429, "rate_limited", "请求过于频繁，请稍后重试")
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return failure(reply, 400, "invalid_request", "每个请求只支持一条 JSON-RPC 消息")
    }

    const server = buildServer(deps.service, token, account.id)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: BODY_LIMIT,
    })
    await server.connect(transport)
    reply.hijack()
    reply.raw.setHeader("cache-control", "no-store")
    reply.raw.once("close", () => { void server.close().catch(() => undefined) })
    try {
      await transport.handleRequest(req.raw, reply.raw, req.body)
    } catch {
      if (!reply.raw.headersSent) reply.raw.statusCode = 500
      if (!reply.raw.writableEnded) reply.raw.end()
    }
    return reply
  })
}
