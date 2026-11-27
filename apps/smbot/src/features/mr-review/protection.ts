/**
 * MR 保护链（对拍 mr_review/protection.py）：回复判定、自动 resolve、坏味道归档。
 * 所有对外写操作经 CodeHubPort，writesEnabled=false（默认）时只计算、不写入真实 CodeHub。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { log } from "../../logger.js"
import { parseIssueVerdicts, parseReplyVerdicts, type OpenIssue } from "./behavior.js"
import type { CodeHubPort, MrOutputResult } from "./codehub.js"

export type IssueStatus = "已解决" | "部分解决" | "未解决" | "不成立"
export type ReplyVerdict = "NON_ISSUE" | "FIXED_CLAIM" | "QUESTION" | "DISCUSSION" | "UNRELATED" | "NO_REPLY"

/** 根据判定关闭哪些意见：已解决 / 不成立 可自动 resolve。 */
export function shouldAutoResolve(status: string): boolean {
  return status === "已解决" || status === "不成立"
}

export function planAutoResolve(issues: OpenIssue[], reply: string): Array<{ id: string; status: string; reason: string }> {
  const ids = issues.map((i) => i.id)
  const verdicts = parseIssueVerdicts(reply, ids)
  const out: Array<{ id: string; status: string; reason: string }> = []
  for (const [id, v] of Object.entries(verdicts)) {
    const status = String(v.status ?? "")
    if (shouldAutoResolve(status)) out.push({ id, status, reason: String(v.evidence ?? v.reason ?? "") })
  }
  return out
}

export async function applyAutoResolve(codehub: CodeHubPort, repo: string, mrId: string, issues: OpenIssue[], reply: string): Promise<{ planned: ReturnType<typeof planAutoResolve>; resolved: string[] }> {
  const planned = planAutoResolve(issues, reply)
  const resolved: string[] = []
  if (!codehub.writesEnabled) return { planned, resolved }
  for (const p of planned) if (await codehub.resolveIssue(repo, mrId, p.id)) resolved.push(p.id)
  return { planned, resolved }
}

/** 作者回复判定：NON_ISSUE 可关；FIXED_CLAIM 不自动关（等重检确认）。 */
export function planReplyVerdicts(issues: OpenIssue[], reply: string): Array<{ id: string; verdict: string; note: string; close: boolean }> {
  const ids = issues.map((i) => i.id)
  const verdicts = parseReplyVerdicts(reply, ids)
  return Object.entries(verdicts).map(([id, v]) => {
    const verdict = String(v.verdict ?? "")
    return { id, verdict, note: String(v.evidence ?? v.note ?? ""), close: verdict === "NON_ISSUE" }
  })
}

export async function applyReplyVerdicts(codehub: CodeHubPort, repo: string, mrId: string, issues: OpenIssue[], reply: string): Promise<{ planned: ReturnType<typeof planReplyVerdicts>; resolved: string[] }> {
  const planned = planReplyVerdicts(issues, reply)
  const resolved: string[] = []
  if (!codehub.writesEnabled) return { planned, resolved }
  for (const p of planned) if (p.close && await codehub.resolveIssue(repo, mrId, p.id)) resolved.push(p.id)
  return { planned, resolved }
}

export interface SmellCase {
  repo: string
  mrId: string
  risk: string
  excerpt: string
  ts: string
}

/** 把高风险/坏味道摘录追加到隔离目录的归档文件（不是现网知识库）。 */
export function archiveBadSmells(file: string, cases: SmellCase[]): number {
  if (!cases.length) return 0
  mkdirSync(path.dirname(file), { recursive: true })
  const prev = existsSync(file) ? readFileSync(file, "utf8") : ""
  const blocks = cases.map((c) => `- ${c.ts} ${c.repo}#${c.mrId} [${c.risk}] ${c.excerpt.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")
  writeFileSync(file, prev + (prev && !prev.endsWith("\n") ? "\n" : "") + blocks + "\n", "utf8")
  return cases.length
}

export function smellsFromReply(repo: string, mrId: string, reply: string, risk: string, now: string): SmellCase[] {
  if (!["high", "medium_func", "fail"].includes((risk || "").toLowerCase())) return []
  const excerpt = (reply || "").replace(/\s+/g, " ").trim().slice(0, 400)
  if (!excerpt) return []
  return [{ repo, mrId, risk: risk.toLowerCase(), excerpt, ts: now }]
}

/** 检视产出：写开关关闭时记录计划但不调用写 API。 */
export async function executeProtectedOutput(opts: {
  codehub: CodeHubPort
  repo: string
  mrId: string
  reply: string
  risk: string
  issues?: OpenIssue[]
  archiveFile?: string
  now?: string
  recheckSeq?: number
}): Promise<MrOutputResult> {
  const issues = opts.issues ?? (opts.recheckSeq ? await opts.codehub.fetchOpenIssues(opts.repo, opts.mrId) : [])
  const auto = issues.length ? await applyAutoResolve(opts.codehub, opts.repo, opts.mrId, issues, opts.reply) : { planned: [], resolved: [] }
  const replies = issues.length ? await applyReplyVerdicts(opts.codehub, opts.repo, opts.mrId, issues, opts.reply) : { planned: [], resolved: [] }
  const smells = smellsFromReply(opts.repo, opts.mrId, opts.reply, opts.risk, opts.now ?? new Date().toISOString())
  let archived = 0
  if (opts.archiveFile && smells.length) archived = archiveBadSmells(opts.archiveFile, smells)
  const resolved = new Set([...auto.resolved, ...replies.resolved])
  if (!opts.codehub.writesEnabled) {
    log("MR保护", `写开关关闭，计划 resolve=${auto.planned.length + replies.planned.filter((p) => p.close).length} archive=${smells.length}（未对 ${opts.repo}#${opts.mrId} 执行写操作）`)
    return { note: false, discussion: false, notify: false, resolved: 0, archived }
  }
  return { note: false, discussion: false, notify: false, resolved: resolved.size, archived }
}
