/**
 * MCP 的 JSON-RPC 处理（纯函数，不碰 HTTP）：无状态 Streamable HTTP——
 * 每个 POST 一条消息、直接回一个 JSON 对象；不开 SSE、不分配会话（GET/DELETE 由路由层回 405）。
 * 工具执行失败（越权、网关拒收等）走 result.isError，让模型能据此改正；协议层错误才用 JSON-RPC error。
 */

/** 支持的协议版本；客户端请求其中之一就原样回显，否则回落到默认版本。 */
export const MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"] as const
export const MCP_DEFAULT_PROTOCOL_VERSION = "2025-06-18"
export const MCP_SERVER_INFO = { name: "smbot-messaging", version: "1.0.0" } as const
export const MCP_SERVER_INSTRUCTIONS = [
  "这是服务经理智能团队的消息通道：以签发令牌的后台账号身份，给该账号推送范围内的同事发 WeLink 私聊。",
  "send_message 是主动对外发送。调用前必须已取得用户对该收件人和内容的明确同意，并传 confirm=true；",
  "不确定能发给谁时先调用 list_recipients。",
].join("")

export const MCP_SEND_TOOL = "send_message"
export const MCP_LIST_TOOL = "list_recipients"

export const MCP_TOOLS = [
  {
    name: MCP_LIST_TOOL,
    title: "查看可发送的收件人",
    description: "列出当前身份可以通过服务经理智能团队私聊的收件人（完整工号），以及不能主动发送时的原因。发送前先调用它确认工号写法。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: MCP_SEND_TOOL,
    title: "给指定人发 WeLink 私聊",
    description: [
      "通过服务经理智能团队给指定同事发送一条 WeLink 私聊消息。",
      "recipient 用完整工号（如 h00914276）；裸 8 位工号在人员白名单内唯一匹配时自动补全。",
      "这是主动对外发送：必须已取得用户对该收件人和内容的明确同意，并传 confirm=true，否则不会发送。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        recipient: { type: "string", description: "收件人完整工号，如 h00914276" },
        text: { type: "string", description: "消息正文，最长 6000 字" },
        confirm: { type: "boolean", description: "用户已明确同意把该内容发给该收件人时传 true" },
      },
      required: ["recipient", "text", "confirm"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
] as const

export type JsonRpcId = string | number | null

/** HTTP 层的状态码 + 响应体；通知只回 202、不带 body。 */
export type McpReply = { status: 200 | 202; body?: unknown }

/** 路由层提供给协议层的两个工具：只读查询与受控发送，鉴权和审计都在路由层之外完成。 */
export interface McpTools {
  describe(): McpToolOutput | Promise<McpToolOutput>
  send(args: { recipient: string; text: string; confirm: boolean }): McpToolOutput | Promise<McpToolOutput>
}

export interface McpToolOutput {
  /** 给模型看的结论，一句话。 */
  text: string
  isError?: boolean
  /** 结构化结果（同时以 JSON 文本放进 content）。 */
  data: Record<string, unknown>
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function toolResult(output: McpToolOutput) {
  return { content: [{ type: "text", text: output.text }], isError: output.isError === true, structuredContent: output.data }
}

/** initialize：客户端请求的版本受支持就原样回显，否则回默认版本（客户端不支持会自行断开）。 */
export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_DEFAULT_PROTOCOL_VERSION
}

async function callTool(params: unknown, tools: McpTools) {
  const name = isRecord(params) && typeof params.name === "string" ? params.name : ""
  const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {}
  if (name === MCP_LIST_TOOL) return toolResult(await tools.describe())
  if (name === MCP_SEND_TOOL) {
    if (typeof args.recipient !== "string" || typeof args.text !== "string" || typeof args.confirm !== "boolean") {
      throw new RpcError(-32602, "Invalid params：send_message 需要 recipient（字符串）、text（字符串）、confirm（布尔）")
    }
    return toolResult(await tools.send({ recipient: args.recipient, text: args.text, confirm: args.confirm }))
  }
  throw new RpcError(-32602, `Unknown tool：${name || "(空)"}`)
}

/** 处理一条 JSON-RPC 消息。请求一律回 200（业务与协议错误都在 body 里），通知回 202。 */
export async function handleMcpMessage(message: unknown, tools: McpTools): Promise<McpReply> {
  const id: JsonRpcId = isRecord(message)
    && (typeof message.id === "string" || typeof message.id === "number" || message.id === null)
    ? message.id
    : null
  const fail = (code: number, msg: string): McpReply => ({ status: 200, body: { jsonrpc: "2.0", id, error: { code, message: msg } } })
  const ok = (result: unknown): McpReply => ({ status: 200, body: { jsonrpc: "2.0", id, result } })

  if (!isRecord(message)) return fail(-32600, "Invalid Request：请求体必须是单个 JSON-RPC 对象")
  if (message.jsonrpc !== "2.0") return fail(-32600, "Invalid Request：jsonrpc 必须是 \"2.0\"")
  const method = typeof message.method === "string" ? message.method : ""
  if (message.id === undefined) {
    // 通知（notifications/initialized、notifications/cancelled 等）：受理即回 202，不带 body。
    return method ? { status: 202 } : fail(-32600, "Invalid Request：缺少 method")
  }
  try {
    if (method === "initialize") {
      const requested = isRecord(message.params) ? message.params.protocolVersion : undefined
      return ok({ protocolVersion: negotiateProtocolVersion(requested), capabilities: { tools: {} }, serverInfo: MCP_SERVER_INFO, instructions: MCP_SERVER_INSTRUCTIONS })
    }
    if (method === "ping") return ok({})
    if (method === "tools/list") return ok({ tools: MCP_TOOLS })
    if (method === "tools/call") return ok(await callTool(message.params, tools))
    return fail(-32601, `Method not found：${method || "(空)"}`)
  } catch (e) {
    if (e instanceof RpcError) return fail(e.code, e.message)
    throw e
  }
}
