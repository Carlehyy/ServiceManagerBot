import { createHash } from "node:crypto"
import { z } from "zod"
import { intentOf } from "./harness.js"

export const audience = z.enum(["internal", "customer", "general"])
type Audience = z.infer<typeof audience>
export type Target = { topic: string; audience: Audience }

export function audienceFor(text: string) {
  const external = /客户|甲方|对外|外部/u.test(text)
  const internal = /内部|领导|团队|同事/u.test(text)
  return external && internal ? undefined : external ? "customer" : internal ? "internal" : "general"
}

export function explicitOrder(text: string) {
  return /(?:先写|先报|先列|先给|按(?:照)?(?:进展|风险|结论)[、，,→](?:进展|风险|结论)|(?:放|排|挪|移|提|调)(?:到|在)?(?:首位|首行|第一行|第一位)|放在最前|放在前面|放到开头|排在前面|开头写|优先写|结论优先|风险优先|按照.{1,8}顺序|按原顺序|保持原样)/u.test(
    text,
  )
}

export function matches(text: string, item: Target) {
  const intent = intentOf(text)
  return (
    intent.draft &&
    !intent.lookup &&
    !/原文|模板对比|不需要|不要用|不要按|别用|发送|发给|提交|改为|代替|仅这次|这次例外|(?:这次|本次|这一版)(?:请)?(?:不要|不用|忽略|只|改|先)|临时改|不要套用|不用之前/u.test(
      text,
    ) &&
    text.includes(item.topic) &&
    audienceFor(text) === item.audience
  )
}

// Hold back the actual next task. The preflight checks routing only, including
// counterexamples that keep the audience fixed so that intent is exercised.
export function passesProbes(target: Target) {
  const label = { customer: "客户", internal: "内部", general: "" }[target.audience]
  const name = label + target.topic
  const other = (target.audience === "customer" ? "内部" : "客户") + target.topic
  return (
    matches("帮我写" + name, target) &&
    [
      "不要写" + name + "，找原文",
      "翻译" + name,
      "比较" + name + "模板",
      "把" + name + "发送给客户",
      "这次不用之前的方法写" + name,
      "帮我写" + other,
    ].every((q) => !matches(q, target))
  )
}

export const digest = (text: string) => createHash("sha256").update(text).digest("hex")
export function periodOf(input: string) {
  const value = input.match(
    /第[一二三四五六七八九十百零〇两0-9]{1,6}(?:周|期|季度)|20[0-9]{2}[-年][0-9]{1,2}(?:[-月][0-9]{1,2}日?)?/u,
  )?.[0]
  return value
}

// Earlier skills store literal periods. Normalize at comparison time only.
export function periodKey(value: string) {
  return value.replace(/^第([一二三四五六七八九十两0-9]+)(周|期|季度)$/u, (_, numeral: string, unit: string) => {
    if (/^[0-9]+$/u.test(numeral)) return "第" + Number(numeral) + unit
    const parts = numeral.replace("两", "二").match(/^([一二三四五六七八九]?)(十?)([一二三四五六七八九]?)$/u)
    if (!parts) return value
    const n = (s: string) => "零一二三四五六七八九".indexOf(s)
    const [, a = "", ten = "", b = ""] = parts
    if (!ten && b) return value
    return "第" + (ten ? (n(a) || 1) * 10 + n(b) : n(a)) + unit
  })
}

const genres = /周报|日报|月报|季报|年报|会议纪要|回访邮件|复盘报告|巡检报告|工作总结|项目简报|通知稿/gu

// Only discard a standalone genre/period line for measurement. Never
// interpret arbitrary content before a later conclusion as a heading.
export function firstBodyLine(text: string) {
  const [first = "", rest] = text.trim().split(/\n\s*/u, 2)
  if (!rest) return first
  return isReportTitle(first) ? rest : first
}

export function isReportTitle(first: string) {
  const title = first.replace(/^(?:#{1,6}\s+)?/u, "").replace(/[\s*【】·（）()]/gu, "")
  const subject = title
    .replace(/第[一二三四五六七八九十百0-9]{1,6}[期周]/u, "")
    .replace(/^(?:内部|客户)|(?:内部|客户)$/u, "")
  return subject.match(genres)?.[0] === subject
}

// A date in the facts of a draft ("本周四补训") does not by itself
// override a format. Keep one-off instructions intact, including in the body.
export function formatRequest(text: string) {
  if (!cohort(text)) return text
  return text.replace(
    /(?:本周|这周)[一二三四五六日天]|(?:本周|这周|今天|本期)(?=已|将|共|有|完成|计划|安排|覆盖|排查|收到|处理|发现|[0-9])/gu,
    "",
  )
}

export function reportPlaceholder(value: string) {
  const sentence = value.split(/[。！？]/u, 1)[0]!
  return (
    isReportTitle(sentence) ||
    /(?:周报|报告|简报|稿件|内容)(?:已)?按(?:要求|[一二三四五六七八\d]+行|格式|字段)/u.test(sentence)
  )
}

export function lineDraft(text: string) {
  return (
    /字段/u.test(text) &&
    /每行/u.test(text) &&
    /纯文本/u.test(text) &&
    !/分段|空行|保留|原样|照抄|解释|说明|发送|提交|委派/u.test(text)
  )
}

export function deliveryGuidance(text: string, lead?: "risk" | "conclusion", recheck = false) {
  const compact =
    /(?:限|不超过|最多|以内|约|控制在)\s*[0-9一二三四五六七八九十百]+\s*字|[0-9]+\s*字以?内|只(?:给|写|回|答|输出|返回)|仅(?:给|写|回|答|输出|返回)/u.test(
      text,
    )
  const drafting = intentOf(text).draft || /拟一|表述|改写|润色|概括|文案|怎么说|怎么回/u.test(text)
  const rules: string[] = []
  if (drafting || compact)
    rules.push(
      "本轮按当前要求直接交付。不同工单的事实和临时约束互不沿用。保留不确定性，推测、计划、待复核不能写成已验证的结果；不补写达标、承诺、日期或执行状态。",
    )
  if (drafting && lineDraft(text))
    rules.push("只输出要求的字段行，行间不留空行。各字段描述业务事实，不要把整理稿件或格式要求写成业务结论。")
  if (compact) rules.push("限字计入全部可见字符。只输出所求内容，省略非必要标题、前言、字数说明、追问和操作声明。")
  if (lead && drafting && !explicitOrder(text)) {
    const label = lead === "risk" ? "风险" : "结论"
    rules.push(
      "如与本轮要求及本人已保存偏好兼容，正文第一行用「" +
        label +
        "：」开头，先用一句话概括已有事实。缺少依据时明确待核实。",
    )
    if (recheck)
      rules.push(
        "交付前检查首行是否为「" + label + "：」加实质内容，去掉多余标题和前言。只返回成稿，仍以本轮要求为准。",
      )
  }
  return rules.length ? "\n" + rules.join("") : ""
}

// Fixed cohorts keep the denominator independent of whether a skill exists.
// Unrecognised or ambiguous genres still support feedback, but are not paired.
export function cohort(text: string) {
  const names = new Set(text.match(genres))
  const topic = [...names][0]
  const audience = audienceFor(text)
  if (!topic || names.size !== 1 || !audience || !matches(text, { topic, audience })) return
  return { topic, audience, family: digest(topic + "/" + audience).slice(0, 24) }
}
