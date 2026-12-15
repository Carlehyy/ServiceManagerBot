/**
 * MCP 工具注册（官方 SDK McpServer，每请求新建实例配合无状态传输）。
 *
 * 工具面：
 * - list_recipients：必填 query，只在当前密钥授权范围内检索（服务层按 check() 授权过滤）。
 * - send_message：单目标确切 WeLink 账号 + 纯文本 + 显式 confirm:true + request_id UUID（服务层幂等）。
 *
 * 授权重查：每次工具调用（含服务层每个分片回调 check()）都重读密钥存储并确认签发账号仍在，
 * 范围修改/密钥删除/签发账号删除立即生效。
 * 错误口径：PushError 透出 code/message（服务层文案已脱敏）；其余异常统一为 tool_failed，
 * 绝不携带目录范围、消息正文或密钥内容。
 */
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { PushError } from "../message-push/errors.js"
import type { McpPushGrant, McpPushSource, McpRouteDeps } from "./types.js"
import type { McpTokenStore } from "./tokens.js"

function toolError(error: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const body = error instanceof PushError
    ? { ok: false, code: error.code, error: error.message }
    : { ok: false, code: "tool_failed", error: "操作未完成，请稍后重试" }
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true }
}

/** 入口认证时接受的凭据快照：授权重查绑定为「同一密钥 ID 且同一令牌哈希」。 */
export interface AcceptedMcpCredential {
  id: string
  tokenHash: string
}

export function buildMcpPushSource(deps: McpRouteDeps, store: McpTokenStore, accepted: AcceptedMcpCredential): McpPushSource {
  const accountExists = (id: number): boolean => deps.auth.listUsers().some((u) => u.id === id)
  const check = (): McpPushGrant | null => {
    // 不盲信 ID 复用：密钥记录必须仍是入口放行时的那一把（同 ID 同哈希），且签发账号仍存在。
    const record = store.findById(accepted.id)
    if (!record || record.tokenHash !== accepted.tokenHash) return null
    if (!accountExists(record.createdBy)) return null
    return record.scope === "all"
      ? { scope: "all" }
      : { scope: "whitelist", recipients: record.recipients }
  }
  return { type: "mcp", id: accepted.id, check }
}

export function buildMcpServer(deps: McpRouteDeps, store: McpTokenStore, accepted: AcceptedMcpCredential): McpServer {
  const server = new McpServer({ name: "smbot-message-push", version: "1.0.0" })
  const source = (): McpPushSource => buildMcpPushSource(deps, store, accepted)

  server.registerTool(
    "list_recipients",
    {
      title: "检索收件人",
      description: "按姓名、工号或完整 WeLink 账号在当前密钥授权范围内检索收件人；只会返回范围内的生效员工。",
      inputSchema: { query: z.string().min(1).describe("检索词：至少 2 个字符的姓名、工号，或完整 WeLink 账号") },
    },
    async ({ query }) => {
      try {
        const { employees, truncated } = await deps.push.search(query, source())
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, employees, truncated }) }] }
      } catch (error) {
        return toolError(error)
      }
    },
  )

  server.registerTool(
    "send_message",
    {
      title: "发送消息",
      description: "向单个确切 WeLink 账号发送纯文本消息。必须显式传 confirm=true 确认发送，并提供 request_id（UUID）幂等键。幂等范围有限：仅对同一密钥、当前服务进程内 24 小时有效，服务重启后即失效。发送结果异常（非重复请求错误）时不要自动重试，应先人工核对状态。",
      inputSchema: {
        recipient: z.string().min(1).describe("收件人的完整 WeLink 账号（工号），仅支持单个确切账号"),
        text: z.string().min(1).describe("纯文本正文（不支持格式排版）"),
        confirm: z.literal(true).describe("必须显式传 true 才会真正发送"),
        request_id: z.uuid().describe("调用方生成的 UUID；同一密钥 24 小时内重复提交不会重复发送（进程重启后失效）"),
      },
    },
    async ({ recipient, text, request_id }) => {
      try {
        const result = await deps.push.sendMcp({ recipient, text, confirm: true, requestId: request_id }, source())
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: result.status === "submitted", ...result }) }],
          isError: result.status !== "submitted",
        }
      } catch (error) {
        return toolError(error)
      }
    },
  )

  return server
}
