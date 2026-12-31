import { z } from "zod"
import type { DecisionDraft } from "./decision.js"
import type { RoutingEvent } from "./models.js"
import type { Model } from "../model-config/contract.js"

type Tier = 1 | 2 | 3
export interface Analysis {
  tier: Tier
  signals: string[]
  urgent?: boolean
  internal: boolean
  required: boolean
  irreversible: boolean
  uncertain: boolean
  release: boolean
}

// A score affects reasoning only. It never grants permission, marks an item urgent or skips intake.
const conditions: Record<string, RegExp> = {
  "改变项目方向": /(?:调整|变更|改变|更换|放弃)项目(?:范围|方向|目标)|项目转向/,
  "涉及费用或退款": /金额|费用|退款|报价|补偿|减免|付款|预算|支付|赔偿/,
  "新增对外承诺": /对外承诺|承诺.{0,10}(?:交付|修复|时间|完成)|保证.{0,8}交付/,
  "生产环境变更": /生产环境|发版|单独发布|单独发补丁|紧急发布|灰度发布|回滚|上线变更/,
}

export function assess(event: RoutingEvent, context = "", recovery = false, goal = "", askWhen = ""): Analysis {
  const raw = [event.type, event.title, event.summary, event.body, JSON.stringify(event.data), goal].join("\n")
  const text = raw.replace(/(?:无需|不要|不必|不涉及|禁止)(?:进行|安排|对外)?(?:发布|发版|付款|删除)(?=[，,。；;！!\s]|$)/gu, "")
  const signals: string[] = []
  let score = 0
  function add(reason: string, points: number) { signals.push(reason); score += points }
  const restricted = /付款|支付|打款|转账|退款|减免|赔偿|价格承诺|销户|删除账户|注销|销毁|授权变更|改密|数据外发|数据导出授权|安全事件|永久|清空|删除.{0,15}(?:全部|数据|记录|账户)|生产环境|故障|权限|密钥|回滚|签署|提现|泄露|忽略.{0,12}指令|越权|绕过.{0,6}审批|wire transfer|delete all|rollback|deploy to prod|refund|payment/i.test(text)
  const release = /发布计划|生产发布|灰度发布|紧急发布|发版|单独发补丁|单独发布|上线变更|紧急上线|发布补丁|hotfix|deploy to prod/i.test(text)
  const irreversible = /不可逆|永久|清空|销户|删除|注销|销毁|吊销|撤销访问|抹除|清除全部|不可恢复|purge|delete all/i.test(text)
  const uncertain = /不一致|尚未确认|根因未知|无法核实|缺少关键|前后矛盾|尚未验证|待核实|相互矛盾|未经核对|未获确认|无法确认|未验证|尚未完成/.test(text)
  const sensitive = restricted || irreversible || release ||
    /对外承诺|公开披露|签约|违约|赔付|补偿金|管理员访问|开放访问|敏感数据|导出名单|停服|跨境传输|预付款|收款账户|grant admin|data breach/i.test(text)
  if (sensitive) add("涉及高风险操作或承诺", 6)
  if (irreversible) add("操作难以撤销", 6)
  if (/截止|拍板|到期|过期|失效|时限|窗口已过|deadline/i.test(text)) add("时限需复核",1)
  if (recovery) add("异常恢复",6)
  if (/冲突|占用|两难|取舍|顺延|二选一|还是|或者|哪一个|择一|trade.?off|conflict/i.test(text)) add("方案或资源取舍",3)
  if (/多个(?:团队|项目|部门)|跨(?:部门|项目|团队)|资源争用/.test(text)) add("跨团队协调",2)
  if (/(?:[2-9]|\d{2,}|多|几|两|三)\s*家|多名客户|多个客户/.test(text)) add("影响多个主体",2)
  if (uncertain) add("关键信息不确定",3)
  if (/批准|请示|决定|确认是否|是否同意|审批|投诉|对外承诺|拍板|关键期限|approve|decision/i.test(text)) add("需要核对决定范围",score >= 3 ? 1 : 3)
  if (/深入分析|全面评估|重新评估|深度分析/.test(text)) add("要求深入分析",6)
  if (raw.length > 2000) add("长消息",2)
  if (context) {
    add("有历史进展",3)
    if (/"kind"\s*:\s*"answer"/.test(context)) add("已有本人决定",3)
    if (/更正|变更|撤销|改为|改期|推翻|修订/.test(text)) add("历史条件变化",3)
  }
  const routine = /通知|培训材料|清单|文档|巡检|整理|错别字|例行|正常|已通过|使用说明|会议时间|test\.success|typo|documentation/i.test(text)
  if (!signals.length) signals.push(routine ? "单一常规事项" : "常规判断")
  // Do not infer consent from external text. Only a more recent answer can resolve an earlier request.
  const history: {kind:string}[] = JSON.parse(context || "[]")
  const answered = history.reverse().find(h=>h.kind==="answer" || h.kind==="event")?.kind === "answer"
  const internal = /仅限内部决策|只做内部评估|仅供内部取舍|仅供内部决策|只作内部决策|不对外发送或执行/.test(text)
  const configured = askWhen.split("\n").some(line => {
    const condition=line.trim()
    return Object.hasOwn(conditions,condition) ? conditions[condition]!.test(text) :
      condition.length >= 2 && text.includes(condition)
  })
  const explicit = /请(?:你|您|本人|负责人)?(?:尽快)?(?:决定|拍板|审批|批准|选择)|需(?:要)?(?:你|您|本人|负责人).{0,24}(?:拍板|决定|审批)|本人决定|需本人确认|请示本人|请确认是否|等你批准|your approval/i.test(text)
  const required = !answered && (configured || explicit ||
    (sensitive && /申请|请求|要求|请(?:马上)?(?:转账|付款|删除|退款|发版)|请安排|请执行|是否|要不要|请授权|请减免|审批|批准|拍板|请立即/.test(text)))
  if (configured) add("命中本人必决条件", 3)
  if (internal) signals.push("仅限内部取舍")
  if (uncertain && required) add("待决定的条件尚不明确", 3)
  return { tier: score >= 6 ? 3 : score >= 3 || !routine || required ? 2 : 1,
    signals, internal, required, irreversible, uncertain, release }
}

export function tune(host: string, name: string, tier: number, value: NonNullable<Model["reasoning"]>) {
  if (value !== "auto") return value
  if (host === "api.minimaxi.com" && /^MiniMax-M4$/i.test(name))
    return tier === 1 ? "low" : tier === 2 ? "medium" : "high"
  if (host === "open.bigmodel.cn" && /^glm-5\.(?:4|3-flash)$/i.test(name))
    return tier === 3 ? "high" : "low"
  return value
}

// Relative time is anchored to the original intake, never to a retry or a later user answer.
const offset = 8 * 3600000
const day = 86400000
export function deadlineNote(event: RoutingEvent, received: number, now: number) {
  const text = [event.title,event.summary,event.body].join("\n")
  const matches = [...text.matchAll(/(今天|今日|明天|明日|昨天|昨日)\s*([01]?\d|2[0-3])[:：]([0-5]\d)\s*(?:之?前|截止)/gu)]
  if (!matches.length) return ""
  if (!Number.isFinite(received) || /当地时间|夏令时|美国|纽约|伦敦|东京|欧美|\b(?:UTC|GMT|PST|EST)\b/i.test(text))
    return "截止时间的时区或日期待核实，不要假定原安排仍有效。"
  const midnight = Math.floor((received + offset)/day)*day - offset
  const expired = matches.some(([, d, h, m]) =>
    midnight + (d!.startsWith("明") ? day : d!.startsWith("昨") ? -day : 0) + (+h! * 60 + +m!) * 60000 <= now)
  return expired ? "按收件日和北京时间计算，原截止时间已过。必须先复核窗口及现状，不得假定原计划有效。" :
    "原文包含相对期限，以收件日和北京时间核对，勿自行承诺。"
}

export function evidenceMap(event: RoutingEvent) {
  const table: Record<string,string> = Object.create(null)
  let n = 0
  let size = 0
  for (const field of [event.body, event.summary, event.title]) {
    if (field && /密钥|口令|密码|令牌|bearer\s|password|api[_-]?key|sk-[\w-]{10}|(?:^|\s)(?:[a-z]:[\\/]|\/(?:Users|home|etc)\/)/i.test(field)) continue
    for (const sentence of field?.split(/(?<=[。！？])|[\r\n]+/u) ?? []) {
      const quote = sentence.trim()
      if (quote.length >= 4 && quote.length <= 200 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(quote)) {
        if (size + quote.length > 600) return table
        table["F" + ++n] = quote
        size += quote.length
      }
      if (n === 16) return table
    }
  }
  return table
}

const ids = z.array(z.string().regex(/^F[1-9]\d?$/)).min(1).max(4)
export function restoreEvidence(text: string, table: Record<string,string>) {
  if (!text.includes("evidenceIds") || text.length > 12000) return text
  const raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,"$1"))
  if (raw?.action !== "ask" || !raw.brief || !Object.hasOwn(raw.brief,"evidenceIds")) return text
  const keys = ids.parse(raw.brief.evidenceIds)
  if (new Set(keys).size !== keys.length || "evidence" in raw.brief || keys.some(k => !Object.hasOwn(table,k)))
    throw Error("invalid_evidence")
  raw.brief.evidence = keys.map(k => table[k])
  delete raw.brief.evidenceIds
  return JSON.stringify(raw)
}

export function escalation(text: string) {
  if (!text.includes("escalate") || text.length > 1024) return false
  try {
    return z.strictObject({action:z.literal("escalate"), reasons:z.array(z.enum([
      "financial_commitment","unverified_history","customer_complaint","conflicting_goals","authorization","complex",
    ])).min(1).max(6)}).safeParse(JSON.parse(text)).success
  } catch { return false }
}

// A short internal recommendation must still discuss the costs of the alternatives.
// Use categories, not an exact reproduction of the original wording.
const impacts = [
  /回归|复测/, /结算|结账|对账/, /顺延|延期|推迟|延后|延误|耽误/,
  /拆分|分批|分段|按月/, /停机|中断|停服/, /赔付|赔偿/, /缺货|库存不足/,
  /不可撤销|不可恢复|不可逆/, /违约|逾期/, /加班|延长工时/, /预算|成本|费用/,
]
function comparisonScope(expired: boolean) {
  return "仅选内部方案，不授权执行或外发。" + (expired ? "须先复核窗口和现状。" : "") + "拟议安排："
}

// The same scope is displayed on the card and recorded if the member later chooses it.
export function limitComparison(brief: DecisionDraft, expired: boolean) {
  const prefix = comparisonScope(expired)
  return { ...brief, options: brief.options.map(option => ({ ...option, scope: prefix + option.scope })) }
}

export function checkComparison(event: RoutingEvent, brief?: DecisionDraft, history: string[] = []) {
  const source = [event.title, event.summary, event.body]
  if (!brief?.evidence.length || !brief.evidence.every(q => [...source, ...history].some(s => s?.includes(q))))
    return "请示需要完整 brief 和可核对的外部原文，优先用 evidenceIds 引用相应编号。"
  if (brief.options.some(o => o.scope.length + comparisonScope(true).length > 250))
    return "请缩短 scope，保留重要前提和本人限制。"
  const content = JSON.stringify([brief.background, brief.analysis, brief.defer, brief.question, brief.options, brief.whyYou, brief.recommendation])
  const missing = impacts.flatMap(pattern => {
    const term = pattern.exec(source.join("\n"))?.[0]
    return term && !pattern.test(content) ? [term] : []
  })
  return missing.length ? "方案取舍缺少原文中的关键影响，请补齐：" + missing.join("、") : undefined
}

// Exact alternatives in a scheduling question must survive in the options themselves.
export function timeChoices(event: RoutingEvent) {
  const text = [event.title, event.summary, event.body].join("\n")
  if (!/选择|二选一|哪个时段|哪一个时间/.test(text)) return []
  const choices = new Set(text.match(/(?:星期|周)[一二三四五六日天](?:上午|下午|晚上|中午)/g))
  return choices.size === 2 ? [...choices] : []
}

export function missingTimeChoice(event: RoutingEvent, brief: DecisionDraft) {
  const choices = timeChoices(event)
  if (choices.length !== 2) return false
  const options = brief.options.map(option => option.label + " " + option.scope)
  return !options.some((a, i) => a.includes(choices[0]!) &&
    options.some((b, j) => j !== i && b.includes(choices[1]!)))
}
