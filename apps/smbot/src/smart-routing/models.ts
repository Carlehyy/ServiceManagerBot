/**
 * 智能路由的对外契约：外部事件、用户规则与助手结果。
 *
 * 安全口径：
 * - 事件来自不可信的外部系统：字段白名单、长度上限、链接协议与附加数据规模都在这里定死；
 * - 请求体永远不能声明属主、目标助手或权限，那三样只来自 Webhook 密钥、用户规则与助手登记表；
 * - 助手输出只有通过这里的结构校验才能创建「需要你处理」事项，无法核验的结果留作受阻事项。
 */
import { createHash } from "node:crypto"
import { z } from "zod"
import { inferenceReasons } from "../model-config/inference-error.js"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { decisionDraftSchema, type DecisionDraft } from "./decision.js"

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
export const multiline = z.string().trim().refine(value => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(value))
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
  thread_id: z.string().max(160).regex(identifier).optional(),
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

export const ruleSchema = z
  .strictObject({
    /** 新建规则不带 id，由服务端签发；编辑已有规则时原样带回。 */
    id: idSchema.optional(),
    name: label,
    enabled: z.boolean(),
    startsAt: z.int().positive().max(8_640_000_000_000_000).optional(),
    channelId: z.uuid().optional(),
    eventTypes: z.array(z.string().max(100).regex(identifier)).max(30).optional(),
    action: z.enum(["direct", "assistant", "archive"]).optional(),
    projectId: z.uuid().optional(),
    publicTitle: label.optional(),
    goal: z.enum(["draft", "follow"]).optional(),
    source: z
      .string()
      .trim()
      .max(64)
      .refine(value => !value || identifier.test(value)),
    eventType: z
      .string()
      .trim()
      .max(100)
      .refine(value => !value || identifier.test(value)),
    keyword: singleLine.refine(value => value.length <= 100),
    semantic: multiline.refine(value => value.length > 0 && value.length <= 500).optional(),
    judgeId: z.string().regex(ACP_AGENT_ID).optional(),
    instruction: multiline.refine(value => value.length <= 1000).optional(),
    completion: multiline.refine(value => value.length <= 300).optional(),
    agentId: z.union([z.string().regex(ACP_AGENT_ID), z.literal("")]),
    notifyResult: z.boolean().optional(),
    useDefaultReminder: z.boolean().optional(),
    attention: z.enum(["silent", "needed", "first", "urgent"]),
  })
  .refine(rule => (rule.action === "archive" || rule.action === "assistant" ? !rule.agentId : !!rule.agentId))
  .refine(rule => !rule.eventTypes?.length || !rule.eventType)
  .refine(rule => !rule.projectId || !!rule.publicTitle)
  .refine(rule => Boolean(rule.channelId || rule.eventTypes?.length || rule.source || rule.eventType || rule.keyword || rule.semantic))
  .refine(rule => Boolean(rule.semantic) === Boolean(rule.judgeId))
// 旧快照仍可读取，但新规则和预览不再接受独立语义条件。
export const storedRulesSchema = z.array(ruleSchema).max(MAX_RULES)
export const draftRulesSchema = storedRulesSchema.refine(rules => rules.every(rule => !rule.semantic && !rule.judgeId))
export const rulesSchema = draftRulesSchema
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
  task_unavailable: "项目任务登记或复核失败，请检查项目状态、任务归属和应用权限，恢复后答复重试",
  task_conflict: "任务已撤销、转派、结束或归属冲突，请核对项目后再安排",
  ...inferenceReasons,
  fallback_recovery: "主模型未返回可用结果，本轮由备用模型处理",
  fallback_rate: "主模型请求受限，本轮由备用模型处理",
  fallback_busy: "主模型暂时不可用，本轮由备用模型处理",
  archived: "规则指定仅归档",
  merged: "已并入同一事项",
  key_revoked: "接入密钥已失效",
  routing_disabled: "智能路由已暂停，未执行",
  rule_changed: "规则已修改，本次未执行",
  decision_quality: "决策依据或授权范围未通过核验，未执行。请核实原文、补充条件或重新分析",
  invalid_plan: "超级助理未给出有效方案，已停止派发，请补充要求或关闭事项",
  assistant_changed: "超级助理设置或授权已变化，已停止派发",
  legacy_rule: "旧语义规则已停用，请核对个人工作原则",
  judgment_invalid: "旧版分流助手没有返回有效的选择，未派发",
  judging: "等待语义判断",
  no_rule_matched: "没有规则命中这条事件",
  agent_unavailable: "助手不存在或已不属于你",
  agent_disabled: "助手已停用",
  agent_host_offline: "助手所在电脑当前未连接",
  agent_changed: "助手配置已变化，本次未执行",
  personal_changed: "本轮模型选择或授权已变化，请核对当前模型设置后续办",
  personal_unavailable: "超级助理的模型不可用，请先检查模型设置和授权",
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

const receiptSchema = z.strictObject({
  status: z.enum(["completed", "needs_attention", "blocked", "waiting"]),
  summary: multiline.refine(value => value.length > 0 && value.length <= 4000),
  options: z.array(singleLine.refine(value => value.length > 0 && value.length <= 200)).max(5).optional(),
  brief: decisionDraftSchema.optional(),
  clarification: z.literal(true).optional(),
  evidence: multiline.refine(value => value.length > 0 && value.length <= 1000).optional(),
  checkAfterMinutes: z.number().int().min(1).max(1440).optional(),
}).refine(value => !value.clarification || (value.status === "needs_attention" && !value.brief && !value.options))
  .refine(value => (value.status === "waiting") === (value.checkAfterMinutes !== undefined))
  .refine(value => !value.brief || (value.status === "needs_attention" && !value.options && !value.evidence))

// 只处理完成依据末尾独立的起草限制，不能按“不外发”“未承诺”等词删除业务事实。
// 栏目内保留模型给出的事实，既不从外部消息补写依据，也不改用户决定或交付正文。
function completionEvidence(value: string) {
  const restriction = /(?:^|[，,]\s*)(?:并起草(?:礼貌)?回复[，,]\s*)?(?:仅|只)(?:起草|拟稿|生成草稿)[，,、]?\s*(?:不|禁止)(?:外发|发送|对外发送)(?:[，,、]\s*不承诺(?:日期|时限|金额))?(?=[。；;]?\s*$)/u
  return value.replace(/^依据[：:]\s*/u, "").split(/(?<=[。；;\n])/u).map(sentence => {
    const match = restriction.exec(sentence.trimStart())
    if (!match) return sentence
    return match.index === 0 ? "" : sentence.replace(restriction, "")
  }).join("").trim()
}

export function readReceipt(text: string) {
  const output = text.trim()
  if (output.length > 12_000) return null
  const candidate = output.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? output
  try {
    const result = receiptSchema.safeParse(JSON.parse(candidate))
    if (!result.success) return null
    const receipt = result.data
    if (receipt.status === "completed" && receipt.evidence) {
      // 空串表示只收到操作限制，区别于没有要求提供依据的普通回执。
      receipt.evidence = completionEvidence(receipt.evidence)
    }
    return receipt
  } catch { return null }
}

/** 兼容旧版文字展示，仅结构化提问允许展示选择项。 */
export function parseAgentResult(text: string): AgentResult {
  const receipt = readReceipt(text)
  return {
    summary: receipt?.summary ?? text.trim().slice(0, 4000),
    attention: receipt?.status === "needs_attention" || receipt?.status === "blocked",
    options: receipt?.options ?? [],
  }
}

export interface RoutingOutcome {
  status: "completed" | "decision" | "blocked" | "waiting"
  summary: string
  options: string[]
  brief?: DecisionDraft
  checkAfterMinutes?: number
  clarification?: boolean
  recoverable?: boolean
  evidence?:boolean
}

/** 助手提供的依据供用户核对。缺少回执或依据时停住，不重新执行可能已产生副作用的任务。 */
export function parseRoutingOutcome(text: string, completion?: string): RoutingOutcome {
  const receipt = readReceipt(text)
  if (!receipt) return { status: "blocked", summary: "助手回执格式异常，请核实处理结果后再决定是否继续。", options: [] }
  const evidence = receipt.evidence?.replace(/^依据[：:]\s*/u, "").trim()
  if (receipt.status === "completed" && (completion?.trim() || receipt.evidence !== undefined) && !evidence) {
    return { status: "blocked", summary: "缺少完成依据，请核实助手的处理结果。\n" + receipt.summary, options: [] }
  }
  return {
    status: receipt.status === "needs_attention" ? "decision" : receipt.status,
    ...(evidence ? { evidence: true } : {}),
    summary: evidence ? receipt.summary + "\n依据：" + evidence : receipt.summary,
    options: [...new Set(receipt.options ?? [])],
    ...(receipt.clarification ? {clarification:true} : {}),
    ...(receipt.brief ? { brief: receipt.brief } : {}),
    checkAfterMinutes: receipt.checkAfterMinutes,
    ...(receipt.status === "blocked" ? { recoverable: true } : {}),
  }
}
