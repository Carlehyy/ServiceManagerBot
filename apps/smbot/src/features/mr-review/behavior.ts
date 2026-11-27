/** MR 检视纯规则（对拍 eabot/behavior.py）：链接白名单、风险等级、表情、进度归类、判定行解析。 */
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { groupIdFromKey, isGroupKey } from "../../session/keys.js"

export const DEFAULT_BEHAVIOR = "default"
export const MR_REVIEW_BEHAVIOR = "mr_review"
export const DEFAULT_DEDUP_WINDOW_SEC = 86400
export const DEFAULT_EMOJI_MAP: Record<string, string> = { high: "叉", medium_func: "叉", medium: "勾", low: "勾", none: "勾", fail: "叉" }
export const HISTORY_RISKS_FILENAME = "mr_risks.json"
export const PROTECTED_RISK_LEVELS = ["high", "medium_func", "fail", "unknown"]

/** 仅 codehub-*.huawei.com + /merge_requests/<数字>；线性结构防 ReDoS。 */
const MR_URL_RE = /https?:\/\/(codehub-[a-z0-9-]+\.huawei\.com)\/([A-Za-z0-9_\-/]+?)\/merge_requests\/(\d+)/g
export const RECHECK_INTENT_RE = /重新检|重检|再检|复检|再看一?遍|修复[了的是]|已修复|解决[了的是]|处理完[成了]?|处理好了?|已处理|改完[成了]?|改好了?|修改完[成了]?|已改好?|已修改|修复完成|完成修复/
export const PROGRESS_QUERY_RE = /多少.*MR|未闭环|已闭环|检视进度|还有.*没.*闭环|完成.*闭环/i
export const QUEUE_QUERY_RE = /待检队列|检视队列|排队|队列|检视中|正在检视|进行中.*MR|哪些.*(检视|排队)/i
const QUICK_RE = /RISK\s*[:：]\s*(high|medium_func|medium|low|none|fail)/i
const ISSUE_VERDICT_RE = /^\s*ISSUE:([0-9a-fA-F]{8,64})\|(已解决|部分解决|未解决|不成立)\|(.+?)\s*$/gm
const REPLY_VERDICT_RE = /^\s*REPLY:([0-9a-fA-F]{8,64})\|(NON_ISSUE|FIXED_CLAIM|QUESTION|DISCUSSION|UNRELATED|NO_REPLY)\|(.*?)\s*$/gm
const ISSUE_RISK_RE = /(🔴|🟡|🔵)\s*(high|medium|low)\s*risk/i
const REPLY_IGNORE_RE = /忽略(该|此|这个)?问题|非问题|不是问题|不需要处理|无需处理|可忽略|误报/
const VALID_LEVELS = ["high", "medium", "low", "none"]

export type MrLink = [url: string, repo: string, mrId: string]

/** 全部 MR 链接（按出现顺序去重）。 */
export function extractMrLinks(text: string): MrLink[] {
  const out: MrLink[] = []
  const seen = new Set<string>()
  for (const m of (text || "").matchAll(MR_URL_RE)) {
    const k = `${m[2]}#${m[3]}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push([m[0], m[2]!, m[3]!])
  }
  return out
}

export function extractMrLink(text: string): MrLink | null {
  const m = new RegExp(MR_URL_RE.source).exec(text || "")
  if (!m) return null
  const repo = m[2]!.replace(/^\/+|\/+$/g, "")
  return [`https://${m[1]}/${repo}/merge_requests/${m[3]}`, repo, m[3]!]
}

export function resolveBehavior(map: Record<string, unknown> | null | undefined, groupId: string): string {
  const mode = String((map ?? {})[String(groupId ?? "")] ?? DEFAULT_BEHAVIOR)
  return mode === DEFAULT_BEHAVIOR || mode === MR_REVIEW_BEHAVIOR ? mode : DEFAULT_BEHAVIOR
}

export function normalizeRiskLevel(text: unknown): string {
  const t = String(text ?? "").trim().toLowerCase()
  if (!t) return ""
  return VALID_LEVELS.find((l) => t.includes(l)) ?? ""
}

export function mapRiskEmoji(level: string, emojiMap: Record<string, string> = {}): string {
  const mp = { ...DEFAULT_EMOJI_MAP, ...emojiMap }
  let l = String(level || "").trim().toLowerCase()
  if (!(l in mp)) l = normalizeRiskLevel(l)
  return mp[l] || mp.fail || "叉"
}

export function emojiPayload(name: string): string {
  const n = (name || "").trim()
  return n ? `\u2060[${n}]` : ""
}

export function hasRecheckIntent(text: string): boolean {
  return Boolean(text) && RECHECK_INTENT_RE.test(text)
}

export function parseQuickResult(reply: string): string {
  const m = QUICK_RE.exec(reply || "")
  return m ? m[1]!.toLowerCase() : ""
}

export function wantsList(text: string): boolean {
  return /列[一出生]?下|列[出表]|清单|展开|哪些|详情|具体/.test(text || "")
}

export function isListFollowup(text: string): boolean {
  const t = (text || "").trim()
  return Boolean(t) && t.length <= 40 && wantsList(t)
}

export function progressSectionsForQuery(text: string): Set<string> {
  const t = text || ""
  if (t.includes("尚未合入") || t.includes("未合入") || t.includes("已闭环")) return new Set(["已闭环"])
  if (["未闭环", "没闭环", "未通过", "没通过"].some((k) => t.includes(k))) return new Set(["未检视", "未闭环"])
  if (t.includes("已合入") || (t.includes("合入") && !t.includes("尚未"))) return new Set(["已合入"])
  return new Set(["未检视", "未闭环", "已闭环", "已合入"])
}

export interface MrEntry {
  status?: string
  risk_level?: string
  trigger_by?: string
  finished_ts?: number
  started_ts?: number
  group_id?: string
  mr_url?: string
  repo?: string
  recheck_seq?: number
  [k: string]: unknown
}

/** 单个 MR 进度归类：[category, reason]。 */
export function classifyMr(entry: MrEntry | null, unresolved: number | null = null, mrState = "", forbidden = false): [string, string] {
  if (forbidden) return ["无法访问", "无权限访问（403），请联系管理员开通读权限"]
  const st = (mrState || "").trim().toLowerCase()
  if (st === "merged") return ["已合入", "已合入"]
  if (st === "closed") return ["已关闭", "MR 已关闭（合并请求撤销），无需关注"]
  if (!entry || !Object.keys(entry).length) return ["未检视", "尚未检视"]
  const risk = String(entry.risk_level ?? "").trim().toLowerCase()
  if (["high", "medium_func", "fail"].includes(risk)) {
    if (unresolved !== null && Number.isFinite(Number(unresolved))) {
      const n = Math.trunc(Number(unresolved))
      return n === 0 ? ["已闭环", "已检视已闭环（检视意见已全部关闭），尚未合入"] : ["未闭环", `当前MR还有${n}个issue尚未闭环`]
    }
    return ["未闭环", `检视未通过（${risk}）`]
  }
  if (["medium", "low", "none"].includes(risk)) return ["已闭环", "已检视已闭环，尚未合入"]
  return ["未检视", "尚未检视"]
}

/** 发送者触发过、已完成且结论为叉的 MR（最新在前）。 */
export function findOpenReviewTargets(reviews: Record<string, MrEntry>, sender: string): Array<[string, MrEntry]> {
  if (!reviews || !sender) return []
  const who = sender.trim().toLowerCase()
  return Object.entries(reviews)
    .filter(([, e]) => e && String(e.trigger_by ?? "").trim().toLowerCase() === who && e.status === "done"
      && ["high", "medium_func", "fail"].includes(String(e.risk_level ?? "").toLowerCase()))
    .sort((a, b) => Number(b[1].finished_ts ?? 0) - Number(a[1].finished_ts ?? 0))
}

export function productCoordinatorPath(repo: string, mrId: string, home = homedir()): string {
  return path.join(home, ".mr-reviewer", "temp", `mr_${String(repo || "").replaceAll("/", "_")}_${mrId}`, "mr_coordinator.json")
}

export function readProductRisk(file: string): string {
  try {
    return normalizeRiskLevel((JSON.parse(readFileSync(file, "utf8")) as { risk_level?: string }).risk_level)
  } catch {
    return ""
  }
}

export function buildHistorySummary(risksFile: string): string {
  let risks: Array<Record<string, unknown>> = []
  try {
    risks = ((JSON.parse(readFileSync(risksFile, "utf8")) as { risks?: Array<Record<string, unknown>> }).risks) ?? []
  } catch {
    return ""
  }
  return risks.filter((r) => r && typeof r === "object").map((r) => {
    const lvl = String(r.risk_level || "?").toLowerCase()
    let problem = String(r.problem ?? "").trim().replaceAll("\n", " ")
    if (problem.length > 80) problem = problem.slice(0, 80) + "…"
    return `- 【${lvl}】${problem}（${r.file_path ?? ""}:${r.line_number ?? ""}）`
  }).join("\n")
}

export interface OpenIssue {
  id: string
  file_path?: string
  line?: string | number
  summary?: string
  body?: string
  author?: string
  risk_level?: string
  replies?: Array<{ author?: string; body?: string }>
}

export function formatOpenIssues(issues: OpenIssue[]): string {
  const lines: string[] = []
  for (const it of issues ?? []) {
    if (!it || typeof it !== "object") continue
    let summary = String(it.summary ?? "").trim().replaceAll("\n", " ")
    if (summary.length > 100) summary = summary.slice(0, 100) + "…"
    const level = String(it.risk_level ?? "").trim().toLowerCase()
    lines.push(`- ISSUE:${it.id ?? ""} ${level ? `[${level}] ` : ""}位置：${it.file_path || ""}:${it.line || ""} 问题：${summary}`)
    const protectedLvl = PROTECTED_RISK_LEVELS.includes(level)
    for (const rep of it.replies ?? []) {
      if (!rep || typeof rep !== "object") continue
      let body = String(rep.body ?? "").trim().replaceAll("\n", " ")
      if (body.length > 150) body = body.slice(0, 150) + "…"
      let hint = REPLY_IGNORE_RE.test(body) ? "（含忽略语义，强信号）" : ""
      if (protectedLvl && hint) hint += "（高风险：需代码证据，不能仅凭回复关闭）"
      lines.push(`  已有回复：${rep.author ?? ""}「${body}」${hint}`)
    }
  }
  return lines.join("\n")
}

function parseVerdicts(re: RegExp, text: string, validIds: Iterable<string>, field: string): Record<string, Record<string, string>> {
  const allowed = new Set([...validIds].map((x) => String(x).trim().toLowerCase()))
  const out: Record<string, Record<string, string>> = {}
  for (const m of (text || "").matchAll(re)) {
    const id = m[1]!.trim().toLowerCase()
    if (allowed.has(id)) out[id] = { [field]: m[2]!, evidence: m[3]!.trim() }
  }
  return out
}

/** 只保留 validIds 内的 id（防 agent 编造 id 误关他人意见）。 */
export const parseIssueVerdicts = (text: string, ids: Iterable<string>) => parseVerdicts(ISSUE_VERDICT_RE, text, ids, "status")
export const parseReplyVerdicts = (text: string, ids: Iterable<string>) => parseVerdicts(REPLY_VERDICT_RE, text, ids, "verdict")

export function parseIssueRiskLevel(body: string, filePath = "", line: unknown = "", risksByPos: Map<string, string> = new Map()): string {
  const m = ISSUE_RISK_RE.exec(body || "")
  let level = m ? m[2]!.toLowerCase() : ""
  const num = /\d+/.exec(String(line ?? ""))
  const mapped = num ? risksByPos.get(`${filePath}:${Number(num[0])}`) : undefined
  if (mapped) {
    const ml = mapped.trim().toLowerCase()
    if (["high", "medium_func", "fail"].includes(ml)) return ml
    if (!level) level = ml
  }
  return level || "unknown"
}

export function hasAuthorReply(issue: OpenIssue, author: string): boolean {
  const want = String(author ?? "").trim().toLowerCase()
  return Boolean(want) && (issue?.replies ?? []).some((r) => r && String(r.author ?? "").trim().toLowerCase() === want)
}


export const REPLAY_CMD_RE = /补检|补跑|补跑检视/
export const MR_NUM_CMD_RE = /^\s*(?:@\S+\s*)?(补检|补跑|补跑检视|重检|复检|重新检视|检视)\s*(?:一下\s*)?(\d{1,6})\s*$/
export const PROGRESS_SECTIONS = ["未检视", "未闭环", "已闭环", "已合入", "已关闭", "无法访问"] as const
export const PROGRESS_PREFILTER_RE = /MR|mr|检视|进度|issue|闭环|合入|队列|排队|检视中|多少|几个|几项|清单|列[一出生]?下|展开|统计|情况|进展|待办|待处理|没处理|未处理|完成|通过|状态/i
const PROGRESS_INTENT_RE = /^\s*INTENT:(PROGRESS_STATS|PROGRESS_LIST|PROGRESS|QUEUE|NOT_PROGRESS)\s*$/m
const PROGRESS_TIME_RE = /^\s*TIME:(TODAY_AM|TODAY_PM|TODAY|THIS_WEEK|UNKNOWN|SINCE:\d{4}-\d{2}-\d{2})\s*$/m
const PROGRESS_SECTIONS_RE = /^\s*SECTIONS:(.*?)\s*$/m
const PROGRESS_LIST_RE = /^\s*LIST:(YES|NO)\s*$/m
const PROGRESS_EVIDENCE_RE = /^\s*EVIDENCE:(.*?)\s*$/m
const CN_WEEKDAY: Record<string, number> = { "一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6 }

function startOfLocal(d: Date, h: number, m = 0): Date {
  const x = new Date(d)
  x.setHours(h, m, 0, 0)
  return x
}

export function parseProgressTimeRange(text: string, now = new Date()): [Date, string] {
  const t = text || ""
  const lastLast = t.match(/上上周([一二三四五六日天])/)
  const last = lastLast ? null : t.match(/上周([一二三四五六日天])/)
  const m = lastLast ?? last
  const weeksBack = lastLast ? 2 : 1
  if (m) {
    const base = startOfLocal(now, 0)
    base.setDate(base.getDate() - base.getDay() + 1) // Monday 00:00; JS getDay: 0=Sun
    // Python weekday(): Mon=0. JS getDay(): Sun=0, Mon=1.
    const monday = startOfLocal(now, 0)
    const wd = (now.getDay() + 6) % 7 // Mon=0
    monday.setDate(now.getDate() - wd)
    const start = new Date(monday)
    start.setDate(monday.getDate() - 7 * weeksBack + (CN_WEEKDAY[m[1]!] ?? 0))
    const pad = (n: number) => String(n).padStart(2, "0")
    const label = `${pad(start.getMonth() + 1)}-${pad(start.getDate())}（${weeksBack === 2 ? "上上周" : "上周"}${m[1]}）起`
    return [start, label]
  }
  if (t.includes("下午")) return [startOfLocal(now, 13, 30), "今天下午（13:30起）"]
  if (t.includes("上午")) return [startOfLocal(now, 9), "今天上午（9:00起）"]
  if (t.includes("本周") || t.includes("这周")) {
    const monday = startOfLocal(now, 9)
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7))
    return [monday, "本周（周一9:00起）"]
  }
  return [startOfLocal(now, 9), "今天（9:00起）"]
}

export interface ProgressDecision {
  ok: boolean
  intent: string
  time: string
  sections: Set<string>
  list: boolean
  evidence: string
}

export function parseProgressIntent(text: string): ProgressDecision {
  const raw = text || ""
  const m = PROGRESS_INTENT_RE.exec(raw)
  if (!m) return { ok: false, intent: "", time: "UNKNOWN", sections: new Set(), list: false, evidence: "" }
  const tm = PROGRESS_TIME_RE.exec(raw)
  const sm = PROGRESS_SECTIONS_RE.exec(raw)
  const lm = PROGRESS_LIST_RE.exec(raw)
  const em = PROGRESS_EVIDENCE_RE.exec(raw)
  let sections = new Set<string>()
  if (sm) {
    const token = sm[1]!.trim()
    if (token.toUpperCase() === "ALL") sections = new Set(PROGRESS_SECTIONS)
    else sections = new Set(token.split(",").map((x) => x.trim()).filter((x) => (PROGRESS_SECTIONS as readonly string[]).includes(x)))
  }
  return { ok: true, intent: m[1]!, time: tm ? tm[1]! : "UNKNOWN", sections, list: Boolean(lm && lm[1]!.toUpperCase() === "YES"), evidence: (em ? em[1]!.trim() : "").slice(0, 120) }
}

export function progressIntentPrefilter(text: string): boolean {
  return PROGRESS_PREFILTER_RE.test(text || "")
}

export function progressTimeFromToken(token: string, now = new Date()): [Date, string] {
  const raw = (token || "UNKNOWN").trim()
  const t = raw.toUpperCase()
  const m = raw.match(/^SINCE:(\d{4}-\d{2}-\d{2})$/i)
  if (m) {
    const start = new Date(`${m[1]}T00:00:00`)
    if (!Number.isNaN(start.getTime())) {
      const pad = (n: number) => String(n).padStart(2, "0")
      return [start, `${pad(start.getMonth() + 1)}-${pad(start.getDate())} 起（截至现在）`]
    }
  }
  if (t === "TODAY_PM") return [startOfLocal(now, 13, 30), "今天下午（13:30起）"]
  if (t === "THIS_WEEK") {
    const monday = startOfLocal(now, 9)
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7))
    return [monday, "本周（周一9:00起）"]
  }
  if (t === "TODAY_AM") return [startOfLocal(now, 9), "今天上午（9:00起）"]
  return [startOfLocal(now, 9), "今天（9:00起）"]
}

export function isStatsQuery(text: string): boolean {
  const t = (text || "").toLowerCase()
  if (t.includes("issue")) return true
  return /检视了.*多少|提出.*多少|提了.*多少|多少个\s*mr/.test(t)
}

function fmtTs(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** chatKey 是否属于该群。兼容旧键 g:{gid} 与新键 group_{gid}_{人}（Python 扫描仍只用 g: 前缀，新消息会漏掉）。 */
export function chatKeyBelongsToGroup(chatKey: string, groupId: string): boolean {
  const ck = String(chatKey || "")
  if (ck === `g:${groupId}`) return true
  return isGroupKey(ck) && groupIdFromKey(ck) === groupId
}

export type ChatMr = [url: string, repo: string, mrId: string, ts: string]

export function scanChatMrs(recordsPath: string, groupId: string, startDt: Date, selfSender = ""): ChatMr[] {
  if (!existsSync(recordsPath)) return []
  const startStr = fmtTs(startDt)
  const me = (selfSender || "").trim().toLowerCase()
  const seen = new Map<string, ChatMr>()
  for (const line of readFileSync(recordsPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    let rec: Record<string, unknown>
    try { rec = JSON.parse(line) as Record<string, unknown> } catch { continue }
    if (!chatKeyBelongsToGroup(String(rec.chatKey ?? ""), groupId)) continue
    const ts = String(rec.ts ?? "")
    if (ts < startStr) continue
    if (me && String(rec.sender ?? "").trim().toLowerCase() === me) continue
    let content = String(rec.content ?? "")
    if (!content.includes("merge_requests/")) {
      content = String(rec.quoted ?? "")
      if (!content.includes("merge_requests/")) continue
    }
    const link = extractMrLink(content)
    if (!link) continue
    const key = `${link[1]}#${link[2]}`
    if (!seen.has(key)) seen.set(key, [link[0], link[1], link[2], ts])
  }
  return [...seen.values()].sort((a, b) => a[3].localeCompare(b[3]))
}

export function findChatMsg(recordsPath: string, groupId: string, msgId: string): { ts: string; msgId: string; sender: string; content: string; quoted: string } | null {
  const want = String(msgId || "").trim()
  if (!want || !existsSync(recordsPath)) return null
  for (const line of readFileSync(recordsPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    let rec: Record<string, unknown>
    try { rec = JSON.parse(line) as Record<string, unknown> } catch { continue }
    if (String(rec.msgId ?? "") !== want) continue
    if (groupId && !chatKeyBelongsToGroup(String(rec.chatKey ?? ""), groupId)) continue
    return { ts: String(rec.ts ?? ""), msgId: want, sender: String(rec.sender ?? ""), content: String(rec.content ?? ""), quoted: String(rec.quoted ?? "") }
  }
  return null
}

export function compactProgressReason(cat: string, reason: string): string {
  const r = (reason || "").trim()
  if (cat === "未检视" || cat === "已合入") return ""
  if (cat === "未闭环") return r.replace("当前MR还有", "还有")
  if (cat === "已闭环") return r.includes("全部关闭") ? "意见已全部关闭，待合入" : "待合入"
  if (cat === "已关闭") return "MR 已关闭"
  if (cat === "无法访问") return "无权限（403）"
  return r
}

export function progressHeaderParts(counts: Record<string, number>): string {
  const order: Array<[string, string]> = [["未检视", "未检视"], ["未闭环", "未闭环"], ["已闭环", "已闭环"], ["已合入", "已合入"], ["已关闭", "已关闭"], ["无法访问", "无法访问"]]
  return order.filter(([, cat]) => counts[cat]).map(([name, cat]) => `${name} ${counts[cat]}`).join(" / ")
}
