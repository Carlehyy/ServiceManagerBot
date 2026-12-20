/**
 * 智能路由的对外契约：外部事件、用户规则与助手结果。
 *
 * 安全口径：
 * - 事件来自不可信的外部系统：字段白名单、长度上限、链接协议与附加数据规模都在这里定死；
 * - 请求体永远不能声明属主、目标助手或权限，那三样只来自 Webhook 密钥、用户规则与助手登记表；
 * - 助手输出只有通过这里的结构校验才能创建「需要你处理」事项，普通文本一律只当作结果保存。
 */
import { createHash } from "node:crypto"
import { z } from "zod"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"

export const INGEST_PATH = "/api/smart-routing/ingest"
export const ADMIN_PATH = "/api/admin/smart-routing"
export const BODY_LIMIT = 32 * 1024
export const MAX_RULES = 30
export const MAX_KEYS = 5
export const RETENTION_MS = 7 * 24 * 60 * 60_000
export const QUEUE_TTL_MS = 15 * 60_000
export const PAGE_SIZE = 20

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/
const singleLine = z.string().trim().refine(value => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))
const multiline = z.string().trim().refine(value => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(value))
export const label = singleLine.refine(value => value.length > 0 && value.length <= 64)
export const idSchema = z.uuid()
export const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/)

export function safeEventUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
  } catch { return false }
}

/** 附加数据在序列化前先限深度与节点数，并且不与业务对象合并，避免原型污染与体积放大。 */
function safeData(root: unknown): boolean {
  if (!root || typeof root !== "object" || Array.isArray(root)) return false
  let nodes = 0
  function visit(value: unknown, depth: number): boolean {
    if (++nodes > 300 || depth > 6) return false
    if (value === null || typeof value === "boolean") return true
    if (typeof value === "number") return Number.isFinite(value)
    if (typeof value === "string") return value.length <= 4000
    if (Array.isArray(value)) return value.every(item => visit(item, depth + 1))
    return typeof value === "object" && Object.entries(value).every(([key, item]) =>
      key.length <= 80 && !["__proto__", "prototype", "constructor"].includes(key) && visit(item, depth + 1))
  }
  return visit(root, 0) && Buffer.byteLength(JSON.stringify(root)) <= 8192
}

export const eventSchema = z.strictObject({
  event_id: z.string().max(160).regex(identifier),
  source: z.string().max(64).regex(identifier),
  type: z.string().max(100).regex(identifier),
  title: singleLine.refine(value => value.length > 0 && value.length <= 160),
  summary: multiline.refine(value => value.length <= 1000).optional(),
  body: multiline.refine(value => value.length <= 8000).optional(),
  url: z.string().max(2048).refine(safeEventUrl).optional(),
  data: z.custom<Record<string, unknown>>(safeData).optional(),
})
export type RoutingEvent = z.infer<typeof eventSchema>

export const ruleSchema = z.strictObject({
  /** 新建规则不带 id，由服务端签发；编辑已有规则时原样带回。 */
  id: idSchema.optional(),
  name: label,
  enabled: z.boolean(),
  source: z.string().trim().max(64).refine(value => !value || identifier.test(value)),
  eventType: z.string().trim().max(100).refine(value => !value || identifier.test(value)),
  keyword: singleLine.refine(value => value.length <= 100),
  agentId: z.string().regex(ACP_AGENT_ID),
  attention: z.enum(["silent", "needed"]),
}).refine(rule => Boolean(rule.source || rule.eventType || rule.keyword))
export const rulesSchema = z.array(ruleSchema).max(MAX_RULES)
  .refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length)
export type RoutingRule = z.infer<typeof ruleSchema>
export type AttentionPolicy = RoutingRule["attention"]

export type RunStatus = "accepted" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "ignored"
export type AttentionStatus = "handled" | "ignored"
export interface AgentResult { summary: string; attention: boolean; options: string[] }
export interface RoutingSettings { enabled: boolean; revision: string; rules: RoutingRule[] }
export interface WebhookIdentity { id: string; ownerId: number; version: number; hash: string }

export class RoutingError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

/** 执行记录里的原因：落库只存稳定代码，对外一律换成这里的中文，不把底层错误或路径露给用户。 */
export const REASONS = {
  routing_disabled: "智能路由已暂停，未执行",
  rule_changed: "规则已修改，本次未执行",
  no_rule_matched: "没有规则命中这条事件",
  agent_unavailable: "助手不存在或已不属于你",
  agent_disabled: "助手已停用",
  agent_host_offline: "助手所在电脑当前未连接",
  agent_changed: "助手配置已变化，本次未执行",
  agent_not_logged_in: "助手尚未在目标电脑上登录",
  model_unavailable: "助手所选模型不可用",
  host_disconnected: "助手所在电脑连接中断",
  host_revoked: "助手所在电脑已撤销配对",
  timeout: "助手响应超时",
  agent_busy: "助手当前正忙",
  agent_failed: "助手运行失败",
  empty_result: "助手没有返回结果",
  queue_expired: "排队超时，未执行",
  event_unreadable: "事件内容无法读取",
  service_restarted: "服务重启，本次执行已中断",
  service_stopped: "服务停止，本次执行已中断",
  stopped: "本次执行已停止",
} as const
export type ReasonCode = keyof typeof REASONS

export function reasonText(code: string | null): string | null {
  return code && Object.hasOwn(REASONS, code) ? REASONS[code as ReasonCode] : null
}

export const hashText = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

function canonical(value: unknown): string {
  if (value === undefined) return "null"
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/** 同一事件的键顺序不同不改变摘要；正文或附加数据变了摘要就变，重复投递因此不会覆盖旧事件。 */
export const eventDigest = (event: RoutingEvent) => hashText(canonical(event))

/** 助手没有按要求返回 JSON 时仍保留它的文字结果，但不据此创建待办。 */
export function parseAgentResult(text: string): AgentResult {
  const output = text.trim()
  const candidate = output.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? output
  if (candidate.length <= 12_000) {
    const schema = z.strictObject({
      status: z.enum(["completed", "needs_attention", "blocked"]),
      summary: z.string().trim().min(1).max(4000),
      options: z.array(z.string().trim().min(1).max(200)).max(5).optional(),
    })
    try {
      const result = schema.safeParse(JSON.parse(candidate))
      if (result.success) {
        return { summary: result.data.summary, attention: result.data.status !== "completed", options: result.data.options ?? [] }
      }
    } catch { /* 不是 JSON：按普通文字结果处理。 */ }
  }
  return { summary: output.slice(0, 4000), attention: false, options: [] }
}
