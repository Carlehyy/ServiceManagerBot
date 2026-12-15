/** 意图分类（对拍 eabot/intent/classify.py）：命令规则 → 闲聊规则 → LLM 路由，失败默认 qa。 */
import { pyRegex } from "../../pyre.js"
import { pyFormat } from "../../templates/render.js"
import type { AgentSource } from "../../agent/clients.js"
import type { AgentService } from "../../agent/service.js"

export interface CommandRule {
  pattern: string
  intent: string
}

/** 与 templates/command-rules.json 一致；文件缺失时作兜底。定时/监听/autofix 已下线（TS 侧不再路由，见 features/retired.ts），不在默认规则里。 */
export const DEFAULT_COMMAND_RULES: CommandRule[] = [
  { pattern: "^/help\\b", intent: "help" },
  { pattern: "^/config\\b|^/配置\\b", intent: "config" },
  { pattern: "^/teamwork\\b|^/协作\\b", intent: "teamwork" },
  { pattern: "^/codehub\\b", intent: "codehub" },
  { pattern: "^/onebox\\b", intent: "onebox" },
  { pattern: "^/wiki\\b", intent: "wiki" },
  { pattern: "^/日志分析\\b|^/log\\b", intent: "log_analysis" },
  { pattern: "^/会话", intent: "session" },
  { pattern: "^/新话题", intent: "session" },
]

const QUOTE_PREFIX_RES = [
  /^回复\s*[【[]\s*[^】\]]*\s*[】\]]\s*[:：]\s*/u,
  /^[^\s:：]{1,24}\s+[a-zA-Z]?(?:wx)?\d{6,10}\s*[:：]\s*/u,
  /^@[^/\n]{1,30}?[\s\u2005\u00a0]+(?=\/)/u,
  /^[^\s:：]{1,24}\s*[:：]\s*/u,
]

/** 剥掉引用/转述前缀（「姓名 工号：/监听删除 x」），露出真正的命令文本。 */
export function stripQuotePrefix(text: string): string {
  let t = text.trim()
  for (let round = 0; round < 3; round++) {
    let changed = false
    for (const re of QUOTE_PREFIX_RES) {
      const neu = t.replace(re, "").trim()
      if (neu && neu !== t) {
        t = neu
        changed = true
        break
      }
    }
    if (!changed) break
  }
  return t
}

export function compileRules(rules: CommandRule[]): Array<[RegExp, string]> {
  return rules.map((r) => [pyRegex(r.pattern, "i"), r.intent])
}

const DEFAULT_COMPILED = compileRules(DEFAULT_COMMAND_RULES)

/** 命令匹配候选：整句 / 剥引用前缀 / 逐行（含逐行剥前缀）。 */
export function commandCandidates(text: string): string[] {
  const cands = [text.trim(), stripQuotePrefix(text)]
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line) cands.push(line, stripQuotePrefix(line))
  }
  return cands
}

/** 整句或任意一行以命令开头即命中（含引用前缀剥离）。 */
export function matchCommand(text: string, compiled: Array<[RegExp, string]> = DEFAULT_COMPILED): string | null {
  for (const c of commandCandidates(text)) for (const [re, label] of compiled) if (re.test(c)) return label
  return null
}

const CHITCHAT_PATTERNS = [
  /^(你好|您好|hi|hello|hey|哈喽|嗨|早上好|下午好|晚上好|在吗|在不在|谢谢|多谢|辛苦|感谢|好的|好滴|收到|拜拜|再见)/i,
  /^(吃了吗|吃饭没|忙不忙|在忙吗|怎么样|最近咋样|最近怎么样|干嘛呢|干啥呢)/i,
]

export function matchChitchat(text: string): boolean {
  const t = text.trim().replace(/^@\S+/, "").trim()
  return CHITCHAT_PATTERNS.some((p) => p.test(t))
}

/** help/teamwork 等只能显式命令触发，自然语言一律落 qa。 */
export const LLM_ROUTABLE_LABELS = new Set(["qa", "chitchat", "codehub", "onebox", "wiki", "log_analysis"])

export function parseRouterLabel(stdout: string): string {
  const text = (stdout || "").replace(/\x1b\[[0-9;]*m/g, "")
  for (const tok of text.match(/[A-Za-z_]+/g) ?? []) {
    const low = tok.toLowerCase()
    if (LLM_ROUTABLE_LABELS.has(low)) return low
  }
  return "qa"
}

export type IntentTurn = { requesterId: string; source: AgentSource; acp: boolean }
export type IntentResult = { intent: string } | { error: string }

export function classifyIntent(agent: AgentService | null, routerTemplate: string, question: string, context?: string, timeoutSec?: number, contextLimit?: number): Promise<string>
export function classifyIntent(agent: AgentService | null, routerTemplate: string, question: string, context: string, timeoutSec: number, contextLimit: number, turn: IntentTurn): Promise<IntentResult>
export async function classifyIntent(
  agent: AgentService | null, routerTemplate: string, question: string, context = "", timeoutSec = 60, contextLimit = 200, turn?: IntentTurn,
): Promise<string | IntentResult> {
  if (!agent || !routerTemplate) return turn ? { intent: "qa" } : "qa"
  let prompt: string
  try {
    prompt = pyFormat(routerTemplate, { question: question.slice(0, 300), context: context.slice(0, contextLimit) })
  } catch {
    return turn ? { intent: "qa" } : "qa"
  }
  if (!turn) return parseRouterLabel(await agent.askOnce(prompt, timeoutSec))
  const result = await agent.askOnceResult(prompt, { timeoutSec, requesterId: turn.requesterId, source: turn.source })
  if (!result.ok && (turn.acp || result.meta.backend === "acp")) return { error: result.error }
  return { intent: parseRouterLabel(result.ok ? result.text : "") }
}
