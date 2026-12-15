/**
 * 已下线命令（TS 侧）：定时任务、/监听、/autofix（/自动修复）。
 *
 * 这些能力已整体退役：不再构建、读取或调用任何后端实现，也绝不把命令转成模型提示——
 * 只在入站原文（或引用前缀剥离后 / 任意一行）命中命令时回固定下线文案（固定原路）。
 * 文案外置 templates/retired-commands.json（TS 专属，Python 回退不读取），渲染失败退化内置文案。
 * 匹配口径与 matchCommand 一致（整句 / 剥引用前缀 / 逐行），Python 共用的
 * command-rules.json 不改动，TS 编译规则时过滤退役 intent，两侧行为互不影响。
 */
import { pyRegex } from "../pyre.js"
import { commandCandidates } from "./intent/classify.js"
import type { JsonTemplates } from "../templates/store.js"

export type RetiredCommand = "schedule" | "watch" | "autofix"

/** 已退役的 intent 标签：command-rules.json（Python 共用）里仍保留，TS 侧过滤掉。 */
export const RETIRED_INTENTS: ReadonlySet<string> = new Set(["schedule", "watch", "autofix"])

const RETIRED_PATTERNS: Array<[RegExp, RetiredCommand]> = [
  [pyRegex("^/定时"), "schedule"],
  [pyRegex("^/监听"), "watch"],
  [pyRegex("^/autofix\\b|^/自动修复\\b", "i"), "autofix"],
]

/** 入站原文是否命中已下线命令（含引用前缀剥离与逐行命中，口径同 matchCommand）。 */
export function matchRetiredCommand(text: string): RetiredCommand | null {
  for (const cand of commandCandidates(text)) {
    for (const [re, cmd] of RETIRED_PATTERNS) if (re.test(cand)) return cmd
  }
  return null
}

const RETIRED_FALLBACK: Record<RetiredCommand, string> = {
  schedule: "🤖【{{bot_display_name}}】定时任务功能已下线：\n  • 创建、列表、详情、暂停、恢复、删除等 /定时 命令均不再受理\n  • 存量任务不会再执行，也不会再推送结果\n如有需要请联系管理员。",
  watch: "🤖【{{bot_display_name}}】消息监听功能已下线：\n  • /监听 规则的创建、列表、详情、暂停、恢复、删除均不再受理\n  • 存量规则不会再触发，也不会再推送结果\n如有需要请联系管理员。",
  autofix: "🤖【{{bot_display_name}}】/autofix（/自动修复）功能已下线：\n  • 不再启动自动修复流水线，也不会执行登录、干跑等参数\n如有需要请联系管理员。",
}

/** 固定下线文案：优先读 templates/retired-commands.json，缺失/渲染失败退化内置文案。 */
export function retiredReply(templates: JsonTemplates, botDisplayName: string, cmd: RetiredCommand): string {
  return templates.render("retired-commands.json", cmd, { bot_display_name: botDisplayName },
    RETIRED_FALLBACK[cmd]!.replaceAll("{{bot_display_name}}", botDisplayName))
}
