/**
 * 定时任务「收件人」约定解析（纯函数，无 IO）。
 *
 * 约定：任务内容中**独占一行**的 `收件人：工号列表` 声明「执行成功后私聊谁」；
 * 没有该行则只执行、不通知。该行不属于任务正文：
 * - 存盘时保留原始文本（含收件人行），便于后台二次编辑；
 * - 交给 agent 执行前用 cleanedInstruction 去掉所有收件人行；
 * - 同一任务可写多行，合并去重；最多 50 人。
 *
 * 工号只接受 person 规则（例如 h00914276 / zwx123456），群号等 group 账号不算收件人。
 */
import { accountKind } from "../validators.js"
import type { PushDecision } from "../acl/access-policy.js"

/** 单个任务最多接收的收件人数（多出的按出现顺序截断）。 */
export const MAX_RECIPIENTS = 50

export interface RecipientParseResult {
  /** 校验通过、去重后的收件人工号（保持首次出现顺序）。 */
  recipients: string[]
  /** 去掉所有收件人行后的任务正文（首尾空白已裁剪）。 */
  cleanedInstruction: string
  /** 非致命提示：重复工号、超过上限被截断等。 */
  warnings: string[]
  /** 致命错误：收件人行未填工号、工号非法、去掉收件人后正文为空等。 */
  errors: string[]
}

const RECIPIENT_LINE = /^\s*(?:[-*•]\s*)?收件人\s*[：:]\s*(.*)$/u
/** 工号分隔符：英文/中文逗号、顿号、英文/中文分号、空白。 */
const RECIPIENT_SPLIT = /[,\uFF0C\u3001;\uFF1B\s]+/u
/** 正文提到「收件人」但没识别出收件人行时的提示（不阻断创建）。 */
export const MISSING_RECIPIENT_LINE_WARNING =
  "任务内容提到「收件人」但没有识别到收件人行（如需通知请单独一行写“收件人：工号”；只执行不通知可忽略）"

function hintOf(token: string): string {
  return `收件人「${token}」不是有效工号（应为 person 账号，如 h00914276）`
}

/**
 * 解析任务内容里的收件人行。
 * - 多行合并、去重、截断到 MAX_RECIPIENTS；
 * - 非法工号进 errors（该工号不会出现在 recipients 里，运行期会跳过）；
 * - 去掉收件人行后正文为空时进 errors（后台创建接口据此返回 400）。
 */
export function parseInstructionRecipients(instruction: string): RecipientParseResult {
  const text = typeof instruction === "string" ? instruction : ""
  const recipients: string[] = []
  const warnings: string[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  const kept: string[] = []
  let truncated = 0
  let declaredLine = false

  for (const line of text.split(/\r?\n/)) {
    const m = RECIPIENT_LINE.exec(line)
    if (!m) {
      kept.push(line)
      continue
    }
    declaredLine = true
    const tokens = (m[1] ?? "").split(RECIPIENT_SPLIT).map((s) => s.trim()).filter(Boolean)
    if (tokens.length === 0) {
      errors.push("收件人行未填写工号（如需只执行不通知，请删除整行）")
      continue
    }
    for (const token of tokens) {
      if (accountKind(token) !== "person") {
        errors.push(hintOf(token))
        continue
      }
      if (seen.has(token)) {
        warnings.push(`收件人「${token}」重复，已去重`)
        continue
      }
      if (recipients.length >= MAX_RECIPIENTS) {
        truncated++
        continue
      }
      seen.add(token)
      recipients.push(token)
    }
  }

  if (truncated > 0) warnings.push(`收件人超过 ${MAX_RECIPIENTS} 个，已截断为前 ${MAX_RECIPIENTS} 个（丢弃 ${truncated} 个）`)

  const cleanedInstruction = kept.join("\n").trim()
  if (declaredLine && !cleanedInstruction) errors.push("任务内容为空：去掉收件人行后没有可执行的正文")
  // Markdown 列表/缩进容易写歪（例如正文里写「发给收件人：xxx」）：不静默忽略，给非阻断提示。
  if (!declaredLine && /收件人/u.test(text)) warnings.push(MISSING_RECIPIENT_LINE_WARNING)

  return { recipients, cleanedInstruction, warnings, errors }
}

/** 收件人清单的稳定展示串（后台/聊天回执用）。 */
export function formatRecipients(recipients: string[]): string {
  return (recipients ?? []).join("、")
}

/** 单个收件人的策略拒绝（authorizePush 原因码）。 */
export interface RecipientDeny {
  id: string
  reason: string
}

/** 按角色与当前白名单筛选后的收件人（创建/编辑预检共用）。 */
export interface RecipientScreen {
  /** 策略允许的收件人（保持原顺序，authorizePush 归一）。 */
  allowed: string[]
  /** 被拒收件人与原因。 */
  denied: RecipientDeny[]
}

/**
 * 按角色与当前白名单筛选收件人：每个收件人都过一次 authorize；
 * 未通过进 denied（创建/编辑接口可直接引用为逐人原因），通过进 allowed。
 * 纯函数：是否接线、策略来源由调用方决定。
 */
export function screenRecipientsByPolicy(
  recipients: string[],
  authorize: (id: string) => PushDecision,
): RecipientScreen {
  const allowed: string[] = []
  const denied: RecipientDeny[] = []
  const seen = new Set<string>()
  for (const raw of recipients ?? []) {
    const id = String(raw ?? "").trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const decision = authorize(id)
    if (decision.ok) allowed.push(decision.recipient)
    else denied.push({ id, reason: decision.reason })
  }
  return { allowed, denied }
}
