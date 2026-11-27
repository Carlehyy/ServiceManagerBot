/** MR 进度汇总与 owner 摘要（对拍 mr_review/digest.py）。远程查询走 CodeHubPort，开发期可注入空实现。 */
import type { BotDeps } from "../context.js"
import type { CodeHubPort } from "./codehub.js"
import type { MrReviewService } from "./service.js"
import {
  QUEUE_QUERY_RE, PROGRESS_QUERY_RE, classifyMr, compactProgressReason, isListFollowup, isStatsQuery,
  parseProgressIntent, parseProgressTimeRange, progressHeaderParts, progressIntentPrefilter,
  progressSectionsForQuery, progressTimeFromToken, scanChatMrs, wantsList, type MrEntry, type ProgressDecision,
} from "./behavior.js"
import { render } from "../../templates/render.js"
import { log } from "../../logger.js"
import { groupIdFromKey, isGroupKey } from "../../session/keys.js"

export function mrProgressAllowed(live: BotDeps["live"], groupId = ""): string[] {
  const byGroup = live<Record<string, string[]>>("mr_progress_allowed_by_group", {}) || {}
  const names = (groupId && byGroup[groupId]) || live<string[]>("mr_progress_allowed", []) || []
  return (Array.isArray(names) ? names : []).map((a) => String(a).trim().toLowerCase())
}

export function mrReviewGroupIds(live: BotDeps["live"]): string[] {
  const ids = new Set((live<unknown[]>("group_ids", []) ?? []).map((g) => String(g).trim()).filter(Boolean))
  const beh = live<Record<string, unknown>>("group_behaviors", {}) || {}
  for (const [gid, mode] of Object.entries(beh)) if (String(mode).trim().toLowerCase() === "mr_review" && gid.trim()) ids.add(gid.trim())
  return [...ids]
}

export function mrProgressTargetGroups(live: BotDeps["live"], sender: string): string[] {
  const me = (sender || "").trim().toLowerCase()
  const byGroup = live<Record<string, string[]>>("mr_progress_allowed_by_group", {}) || {}
  const all = mrReviewGroupIds(live)
  const mine = all.filter((g) => (byGroup[g] ?? []).map((x) => String(x).trim().toLowerCase()).includes(me))
  return mine.length ? mine : all
}

/** 收集 owner 摘要候选（repo#mid + finished_ts），真正的远程查询在 MrProgressService.ownerDigest。 */
export function collectOwnerDigestCandidates(opts: {
  groups: string[]
  state: Record<string, MrEntry>
  maxAgeDays?: number
  maxItems?: number
  now?: number
}): Array<[string, string, string, number]> {
  const groupList = opts.groups.map((g) => String(g).trim()).filter(Boolean)
  if (!groupList.length) return []
  const cutoff = (opts.now ?? Date.now() / 1000) - Math.max(1, opts.maxAgeDays ?? 30) * 86400
  const cands: Array<[string, string, string, number]> = []
  for (const [key, entry] of Object.entries(opts.state)) {
    if (!entry || typeof entry !== "object" || entry.status !== "done") continue
    if (!groupList.includes(String(entry.group_id ?? ""))) continue
    const ts = Number(entry.finished_ts ?? 0) || 0
    if (ts && ts < cutoff) continue
    const i = key.lastIndexOf("#")
    if (i < 0) continue
    cands.push([key, key.slice(0, i), key.slice(i + 1), ts])
  }
  cands.sort((a, b) => b[3] - a[3])
  return cands.slice(0, Math.max(1, opts.maxItems ?? 50))
}

const RISK_EMOJI: Record<string, string> = { high: "🔴", medium: "🟡", low: "🔵", none: "🟢" }

function lineOf(scope: string, url: string, mid: string, title: string, risk: string, author: string): string[] {
  let head = `- #${mid} ${RISK_EMOJI[risk] ?? "⚪"}`
  if (scope === "all_pending" && author) head += ` @${author}`
  if (title) head += ` ${title.slice(0, 60)}${title.length > 60 ? "…" : ""}`
  return [head, `  ${url}`]
}

export function formatOwnerDigest(
  results: Array<{ url: string; cat: string; repo: string; mid: string; title: string; risk: string; author: string }>,
  opts: { label?: string; scope?: string } = {},
): string {
  const scope = (opts.scope || "closed_only").trim().toLowerCase()
  const label = opts.label || "截至目前"
  const closed = results.filter((r) => r.cat === "已闭环")
  const pending = results.filter((r) => ["已闭环", "未闭环", "无法访问"].includes(r.cat))
  const items = scope === "all_pending" ? pending : closed
  if (!items.length) return ""
  const groupBy = (list: typeof items) => {
    const g = new Map<string, typeof items>()
    for (const it of list) {
      const arr = g.get(it.repo) ?? []
      arr.push(it)
      g.set(it.repo, arr)
    }
    return g
  }
  const renderGroup = (list: typeof items) => {
    const lines: string[] = []
    for (const [repo, its] of groupBy(list)) {
      const short = repo.split("/").pop() ?? repo
      lines.push("", `**${short}（${its.length}）**`)
      for (const it of its) lines.push(...lineOf(scope, it.url, it.mid, it.title, it.risk, it.author))
    }
    return lines
  }
  if (scope === "all_pending") {
    const unresolved = results.filter((r) => r.cat === "未闭环" || r.cat === "无法访问")
    const lines = [`📊 ${label}，群内 ${items.length} 个 MR 未合入（未闭环 ${unresolved.length} / 待合入 ${closed.length}）：`]
    for (const [tag, group] of [["未闭环", unresolved], ["已闭环 · 待合入", closed]] as const) {
      if (!group.length) continue
      lines.push("", `**${tag}（${group.length}）：**`, ...renderGroup(group).slice(1))
    }
    return lines.join("\n")
  }
  return [`📊 ${label}，您名下 ${items.length} 个 MR 待合入：`, ...renderGroup(items)].join("\n")
}

export class MrProgressService {
  private ctx = new Map<string, { ts: number; startDt: Date; label: string; summary: string }>()

  constructor(private readonly d: BotDeps, private readonly mr: MrReviewService, private readonly codehub: CodeHubPort, private readonly recordsPath: string) {}

  allowed(groupId = ""): string[] {
    return mrProgressAllowed(this.d.live, groupId)
  }

  async ownerDigest(groups: string[], opts: { label?: string; maxAgeDays?: number; maxItems?: number; scope?: string } = {}): Promise<string> {
    const groupList = groups.map((g) => String(g).trim()).filter(Boolean)
    if (!groupList.length) return ""
    const cutoff = Date.now() / 1000 - Math.max(1, opts.maxAgeDays ?? 30) * 86400
    const state = this.mr.state()
    const cands: Array<[string, string, string, number]> = []
    for (const [key, entry] of Object.entries(state)) {
      if (entry.status !== "done") continue
      if (!groupList.includes(String(entry.group_id ?? ""))) continue
      const ts = Number(entry.finished_ts ?? 0) || 0
      if (ts && ts < cutoff) continue
      const i = key.lastIndexOf("#")
      if (i < 0) continue
      cands.push([key, key.slice(0, i), key.slice(i + 1), ts])
    }
    cands.sort((a, b) => b[3] - a[3])
    const sliced = cands.slice(0, Math.max(1, opts.maxItems ?? 50))
    if (!sliced.length) return ""
    const results = await Promise.all(sliced.map(async ([key, repo, mid]) => {
      const entry = state[key] ?? {}
      const risk = String(entry.risk_level ?? "").toLowerCase()
      const url = String(entry.mr_url ?? `https://codehub-g.huawei.com/${repo}/merge_requests/${mid}`)
      try {
        const remote = await this.codehub.queryMr(repo, mid)
        const [cat] = classifyMr(entry, remote.unresolved_discussions_count ?? null, remote.state ?? "", Boolean(remote.forbidden))
        const title = String(remote.title ?? "").replace(/\s+/g, " ").trim()
        const author = typeof remote.author === "object" && remote.author ? String(remote.author.username ?? "") : ""
        return { url, cat, repo, mid, title, risk, author }
      } catch {
        return { url, cat: "", repo, mid, title: "", risk, author: "" }
      }
    }))
    return formatOwnerDigest(results, opts)
  }

  private keywordDecision(text: string): ProgressDecision | null {
    const isQueue = QUEUE_QUERY_RE.test(text || "")
    const followup = isListFollowup(text)
    if (!isQueue && !PROGRESS_QUERY_RE.test(text || "") && !followup) return null
    if (isQueue) return { ok: true, intent: "QUEUE", time: "UNKNOWN", sections: new Set(), list: false, evidence: "keyword" }
    if (followup) return { ok: true, intent: "PROGRESS_LIST", time: "UNKNOWN", sections: new Set(), list: true, evidence: "keyword" }
    if (isStatsQuery(text)) return { ok: true, intent: "PROGRESS_STATS", time: "UNKNOWN", sections: new Set(), list: wantsList(text), evidence: "keyword" }
    return { ok: true, intent: "PROGRESS", time: "UNKNOWN", sections: progressSectionsForQuery(text), list: wantsList(text), evidence: "keyword" }
  }

  private async judge(text: string, ctx: { label: string; summary: string } | undefined): Promise<ProgressDecision | null> {
    let tpl = ""
    try { tpl = this.d.prompts.raw("mr-progress-intent") } catch { return null }
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} 周${"一二三四五六日"[(now.getDay() + 6) % 7]}`
    const prompt = this.d.prompts.get ? this.d.prompts.get("mr-progress-intent", {
      user_msg: (text || "").slice(0, Number(this.d.live("mr_progress_intent_max_chars", 500)) || 500),
      last_progress: ctx ? `时间范围：${ctx.label}；回答摘要：${ctx.summary.slice(0, 300)}` : "",
      today,
    }) : tpl
    const reply = await this.d.agent.askOnce(prompt, Number(this.d.live("mr_progress_intent_timeout_sec", 60)) || 60)
    const decision = parseProgressIntent(reply)
    return decision.ok ? decision : null
  }

  async buildList(groupId: string, startDt: Date, label: string, sections: Set<string>): Promise<string> {
    const self = String(this.d.live("self_sender", "") || "")
    const mrs = scanChatMrs(this.recordsPath, groupId, startDt, self)
    const fmts = this.d.templates.load("behavior-formats.json")
    if (!mrs.length) return render(String(fmts.mr_progress_empty ?? "📊 {{label}}该群暂无 MR 记录"), { label })
    const groups: Record<string, Array<[string, string]>> = { "未检视": [], "未闭环": [], "已闭环": [], "已合入": [], "已关闭": [], "无法访问": [] }
    const state = this.mr.state()
    for (const [url, repo, mid] of mrs) {
      const key = `${repo}#${mid}`
      const entry = this.mr.entry(key) || state[key] || {}
      const remote = await this.codehub.queryMr(repo, mid)
      const [cat, reason] = classifyMr(entry, remote.unresolved_discussions_count ?? null, remote.state ?? "", Boolean(remote.forbidden))
      groups[cat]?.push([url, reason])
    }
    const counts = Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length]))
    const lines = [render(String(fmts.mr_progress_header_compact ?? "📊 {{label}}该群共 {{total}} 个 MR：{{parts}}"), { label, total: mrs.length, parts: progressHeaderParts(counts) })]
    const itemTpl = String(fmts.mr_progress_item_compact ?? "- {{url}}{{reason}}")
    const sectionTpl = String(fmts.mr_progress_section ?? "**{{name}}（{{count}}）：**")
    for (const [title, cat] of [["尚未检视", "未检视"], ["未闭环", "未闭环"], ["已闭环 · 待合入", "已闭环"], ["已合入", "已合入"], ["已关闭", "已关闭"], ["无法访问", "无法访问"]] as const) {
      if (!sections.has(cat)) continue
      const items = groups[cat] ?? []
      if (!items.length) continue
      lines.push("", render(sectionTpl, { name: title, count: items.length }))
      for (const [url, reason] of items) {
        const short = compactProgressReason(cat, reason)
        lines.push(render(itemTpl, { url, reason: short ? `  （${short}）` : "" }))
      }
    }
    return lines.join("\n")
  }

  async buildStats(groupId: string, startDt: Date, label: string): Promise<string> {
    const reviewed = Object.entries(this.mr.state()).filter(([, v]) => v.status === "done" && String(v.group_id ?? "") === groupId && Number(v.finished_ts ?? 0) >= startDt.getTime() / 1000)
    let total = 0, open = 0
    for (const [k] of reviewed) {
      const i = k.lastIndexOf("#")
      const c = await this.codehub.countIssues(k.slice(0, i), k.slice(i + 1))
      total += c.total ?? 0
      open += c.open ?? 0
    }
    return `📊 ${label}该群共检视 ${reviewed.length} 个 MR，累计提出 ${total} 个 issue（未闭环 ${open} 个）`
  }

  /** 返回 true 表示已消费（含权限拒绝）。 */
  async handle(sender: string, groupId: string, text: string, msgId: string): Promise<boolean> {
    const ctxKey = groupId || `p:${sender}`
    let ctx = this.ctx.get(ctxKey)
    if (ctx && Date.now() / 1000 - ctx.ts >= 600) ctx = undefined
    const mode = String(this.d.live("mr_progress_intent_mode", "llm_prefilter") || "llm_prefilter")
    let decision: ProgressDecision | null = null
    if (mode !== "keyword") {
      const candidate = mode === "llm" || Boolean(ctx) || progressIntentPrefilter(text)
      if (!candidate) return false
      decision = await this.judge(text, ctx)
      if (decision?.intent === "NOT_PROGRESS") return false
    }
    if (!decision) decision = this.keywordDecision(text)
    if (!decision) return false
    const ackTo = groupId || sender
    const allowed = this.allowed(groupId)
    if (!allowed.length || !allowed.includes(sender.toLowerCase())) {
      const fmts = this.d.templates.load("behavior-formats.json")
      const tpl = String(fmts.mr_progress_denied ?? "🔒 MR 检视进度查询仅对管理员开放（本群管理员：{{admins}}）")
      await this.d.messenger.quoteReply(ackTo, msgId, render(tpl, { admins: allowed.length ? allowed.join("、") : "未配置" }))
      return true
    }
    const all = new Set(["未检视", "未闭环", "已闭环", "已合入", "已关闭", "无法访问"])
    if (decision.intent === "QUEUE") {
      await this.d.messenger.quoteReply(ackTo, msgId, this.mr.queueStatusText())
      return true
    }
    let startDt: Date, label: string
    if (decision.intent === "PROGRESS_LIST" && (!decision.time || decision.time === "UNKNOWN") && ctx) ({ startDt, label } = { startDt: ctx.startDt, label: ctx.label })
    else if (decision.time && decision.time !== "UNKNOWN") [startDt, label] = progressTimeFromToken(decision.time)
    else [startDt, label] = parseProgressTimeRange(text)
    const targets = groupId ? [groupId] : mrProgressTargetGroups(this.d.live, sender)
    const parts: string[] = []
    for (const gid of targets) {
      let part: string
      if (decision.intent === "PROGRESS_STATS") {
        part = await this.buildStats(gid, startDt, label)
        if (decision.list) part += "\n\n" + await this.buildList(gid, startDt, label, all)
      } else {
        let sections = decision.sections.size ? decision.sections : (decision.intent === "PROGRESS_LIST" ? all : new Set(["未检视", "未闭环", "已闭环", "已合入"]))
        if (decision.list) sections = all
        part = await this.buildList(gid, startDt, label, sections)
      }
      if (!part || !part.includes("merge_requests")) {
        if (decision.intent === "PROGRESS_STATS" && part) { /* 统计行本身不含链接也保留单群 */ if (targets.length === 1) parts.push(part) }
        continue
      }
      parts.push(targets.length === 1 ? part : `【${gid}】\n${part}`)
    }
    const fmts = this.d.templates.load("behavior-formats.json")
    const msg = parts.join("\n\n") || String(fmts.mr_progress_empty ?? "📊 该时间范围内没有 MR 记录。")
    this.ctx.set(ctxKey, { ts: Date.now() / 1000, startDt, label, summary: msg.slice(0, 300) })
    await this.d.messenger.quoteReply(ackTo, msgId, msg)
    log("进度汇总", `群=${groupId || "私聊"} 范围=${label} intent=${decision.intent}`)
    return true
  }
}

export function groupIdOfChat(chatKey: string): string {
  return isGroupKey(chatKey) ? groupIdFromKey(chatKey) : ""
}
