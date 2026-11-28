/** 意图分类（对拍 eabot/intent/classify.py）：命令规则 → 闲聊规则 → LLM 路由，失败默认 qa。 */
import { pyRegex } from "../../pyre.js"
import { pyFormat } from "../../templates/render.js"
import type { AgentService } from "../../agent/service.js"

export interface CommandRule {
  pattern: string
  intent: string
}

/** 与 templates/command-rules.json 一致；文件缺失时作兜底。 */
export const DEFAULT_COMMAND_RULES: CommandRule[] = [
  { pattern: "^/help\\b", intent: "help" },
  { pattern: "^/config\\b|^/配置\\b", intent: "config" },
  { pattern: "^/teamwork\\b|^/协作\\b", intent: "teamwork" },
  { pattern: "^/codehub\\b", intent: "codehub" },
  { pattern: "^/onebox\\b", intent: "onebox" },
  { pattern: "^/wiki\\b", intent: "wiki" },
  { pattern: "^/日志分析\\b|^/log\\b", intent: "log_analysis" },
  { pattern: "^/autofix\\b|^/自动修复\\b", intent: "autofix" },
  { pattern: "^/定时", intent: "schedule" },
  { pattern: "^/监听", intent: "watch" },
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

/** 整句或任意一行以命令开头即命中（含引用前缀剥离）。 */
export function matchCommand(text: string, compiled: Array<[RegExp, string]> = DEFAULT_COMPILED): string | null {
  const cands = [text.trim(), stripQuotePrefix(text)]
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line) cands.push(line, stripQuotePrefix(line))
  }
  for (const c of cands) for (const [re, label] of compiled) if (re.test(c)) return label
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

/** help/teamwork/autofix 只能显式命令触发，自然语言一律落 qa。 */
export const LLM_ROUTABLE_LABELS = new Set(["qa", "chitchat", "codehub", "onebox", "wiki", "log_analysis"])

export function parseRouterLabel(stdout: string): string {
  const text = (stdout || "").replace(/\x1b\[[0-9;]*m/g, "")
  for (const tok of text.match(/[A-Za-z_]+/g) ?? []) {
    const low = tok.toLowerCase()
    if (LLM_ROUTABLE_LABELS.has(low)) return low
  }
  return "qa"
}

export async function classifyIntent(agent: AgentService | null, routerTemplate: string, question: string, context = "", timeoutSec = 60, contextLimit = 200): Promise<string> {
  if (!agent || !routerTemplate) return "qa"
  let prompt: string
  try {
    prompt = pyFormat(routerTemplate, { question: question.slice(0, 300), context: context.slice(0, contextLimit) })
  } catch {
    return "qa"
  }
  return parseRouterLabel(await agent.askOnce(prompt, timeoutSec))
}

const MODIFY_RE = pyRegex("^(修改|改一下|调整|revise|edit|modify)\\b", "i")
const VERDICT_YES = new Set(["是", "是的", "对", "对的对的", "好", "好的", "行", "可以", "同意", "确认", "创建", "yes", "y", "ok", "通过"])
const VERDICT_NO = new Set(["否", "取消", "不", "不要", "不用", "算了", "算了不用了", "no", "n", "cancel"])

/** 待确认批复：yes / no / modify；不是批复返回 ""（避免吞掉正常提问）。 */
export function pendingVerdict(text: string): "" | "yes" | "no" | "modify" {
  const v = text.trim().replace(/^[@\s]+/, "").trim()
  if (!v || v.length > 200) return ""
  const low = v.toLowerCase()
  if (MODIFY_RE.test(low)) return "modify"
  const core = low.replace(/^[。.!！~ ]+|[。.!！~ ]+$/g, "")
  if (VERDICT_YES.has(core)) return "yes"
  if (VERDICT_NO.has(core)) return "no"
  return ""
}

export function stripModifyPrefix(text: string): string {
  return text.trim().replace(/^[@\s]+/, "").replace(pyRegex("^(修改|改一下|调整|revise|edit|modify)[\\s:：]*", "i"), "").trim()
}
