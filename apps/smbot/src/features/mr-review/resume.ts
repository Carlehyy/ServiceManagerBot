/** 启动续跑、注入限流、管理员补检/编号命令（对拍 mr_review/resume.py）。 */
import { existsSync, readFileSync } from "node:fs"
import { render } from "../../templates/render.js"
import { log } from "../../logger.js"
import { botName } from "../context.js"
import type { BotDeps } from "../context.js"
import { validAccount, DEFAULT_PATTERNS } from "../../validators.js"
import {
  extractMrLinks, findChatMsg, findOpenReviewTargets, MR_NUM_CMD_RE, REPLAY_CMD_RE, type MrEntry, type MrLink,
} from "./behavior.js"
import { mrProgressAllowed } from "./digest.js"
import type { MrReviewService } from "./service.js"

export type ResumeAction = "notify" | "output" | "requeue" | "skip"
export type ScanAction = "review" | "resume" | "skip"

export function classifyResumeAction(mode: string, stage2Exists: boolean, slotFree: boolean): ResumeAction {
  if (String(mode || "").trim().toLowerCase() === "notify_only") return "notify"
  if (!slotFree) return "skip"
  return stage2Exists ? "output" : "requeue"
}

/** pending_steps: {step: {ok} | "ok"/"fail"}。同 pid 的 running 视为本进程在跑，跳过。 */
export function classifyResumeScan(entry: MrEntry | null | undefined, pendingSteps: Record<string, unknown> | null | undefined, pid = process.pid): ScanAction {
  if (!entry || !Object.keys(entry).length) return "review"
  const status = String(entry.status ?? "").trim().toLowerCase()
  if (status === "running") return String(entry.pid ?? "") === String(pid) ? "skip" : "resume"
  if (status === "fail") return "review"
  if (status === "done") {
    for (const v of Object.values(pendingSteps ?? {})) {
      const ok = typeof v === "object" && v ? Boolean((v as { ok?: boolean }).ok) : typeof v === "string" ? v.trim().toLowerCase() === "ok" : Boolean(v)
      if (!ok) return "review"
    }
    return "skip"
  }
  return "review"
}

export function reviewInjectAllow(nowTs: number, window: number[], maxPerMin = 5, spanSec = 60): [boolean, number[]] {
  const cutoff = nowTs - spanSec
  const neu = window.filter((t) => t >= cutoff)
  if (neu.length >= Math.max(1, maxPerMin)) return [false, neu]
  return [true, [...neu, nowTs]]
}

export function collectResumePending(reviews: Record<string, MrEntry>, now = new Date().toISOString(), pid = process.pid): { reviews: Record<string, MrEntry>; pending: Array<MrEntry & { key: string }> } {
  const pending: Array<MrEntry & { key: string }> = []
  const next: Record<string, MrEntry> = { ...reviews }
  for (const [k, v] of Object.entries(reviews)) {
    if (v && v.status === "running" && String(v.pid ?? "") !== String(pid)) {
      const neu = { ...v, status: "interrupted", interrupted_at: now }
      next[k] = neu
      pending.push({ ...neu, key: k })
    }
  }
  return { reviews: next, pending }
}

export function resolveMrNumber(num: string, groupId: string, state: Record<string, MrEntry>, recordsPath = ""): [MrLink[], string] {
  const n = String(num || "").trim()
  let matches = Object.entries(state).filter(([k, v]) => v && k.slice(k.lastIndexOf("#") + 1) === n)
  if (groupId) {
    const same = matches.filter(([, v]) => String(v.group_id ?? "") === groupId)
    if (same.length) matches = same
  }
  if (matches.length === 1) {
    const [k, v] = matches[0]!
    const i = k.lastIndexOf("#")
    const repo = k.slice(0, i), mid = k.slice(i + 1)
    return [[[String(v.mr_url || `https://codehub-g.huawei.com/${repo}/merge_requests/${mid}`), repo, mid]], ""]
  }
  if (matches.length > 1) return [[], `找到多个 MR#${n}（${matches.slice(0, 5).map(([k]) => k.slice(0, k.lastIndexOf("#"))).join("、")}）——请贴链接或指明仓库。`]
  if (recordsPath) {
    if (existsSync(recordsPath)) {
      const found: MrLink[] = []
      const seen = new Set<string>()
      for (const line of readFileSync(recordsPath, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const rec = JSON.parse(line) as { content?: string; chatKey?: string }
          for (const link of extractMrLinks(String(rec.content ?? ""))) if (link[2] === n && !seen.has(link[0])) { seen.add(link[0]); found.push(link) }
        } catch { /* skip */ }
      }
      if (found.length === 1) return [found, ""]
      if (found.length > 1) return [[], `找到多个 MR#${n}（${found.slice(0, 5).map((l) => l[1]).join("、")}）——请贴链接或指明仓库。`]
    }
  }
  return [[], `未找到 MR#${n}——请贴 MR 链接（或提供群内 msgId）。`]
}

export class MrResumeService {
  private injectWindow: number[] = []
  constructor(private readonly d: BotDeps, private readonly mr: MrReviewService, private readonly recordsPath: string) {}

  injectAllow(nowTs = Date.now() / 1000, maxPerMin = 5): boolean {
    const [ok, w] = reviewInjectAllow(nowTs, this.injectWindow, maxPerMin)
    this.injectWindow = w
    return ok
  }

  /** 收集隔离 state 中的 running 孤儿并标记 interrupted。开发期不自动对外发送。 */
  collect(): Array<MrEntry & { key: string }> {
    const cur = this.mr.state()
    const { reviews, pending } = collectResumePending(cur)
    if (pending.length) this.d.store.update("mr_reviews", () => reviews)
    if (pending.length) log("MR检视", `重启孤儿清理: ${pending.length} 条 running → interrupted（待恢复）`)
    return pending
  }

  /**
   * 管理员补检命令。返回 true 表示已消费。
   * 带链接的消息交给 handleLink，避免被命令分支吞掉。
   */
  async handleReplayCmd(sender: string, groupId: string, text: string, msgId: string, quoted = "", replyTo = ""): Promise<boolean> {
    if (extractMrLinks(text || "").length) return false
    if (/是什么意思|怎么用|如何用|怎么弄/.test(text || "")) return false
    const numM = MR_NUM_CMD_RE.exec(text || "")
    if (!numM && !REPLAY_CMD_RE.test(text || "")) return false
    const ackTo = replyTo || groupId || sender
    const allowed = mrProgressAllowed(this.d.live, groupId)
    if (!allowed.length || !allowed.includes(sender.toLowerCase())) {
      const fmts = this.d.templates.load("behavior-formats.json")
      await this.d.messenger.quoteReply(ackTo, msgId, render(String(fmts.mr_progress_denied ?? "🔒 MR 检视进度查询仅对管理员开放（本群管理员：{{admins}}）"), { admins: allowed.length ? allowed.join("、") : "未配置" }))
      log("补检", `拒绝非管理员 sender=${sender} 群=${groupId}`)
      return true
    }
    const arg = (text || "").replace(REPLAY_CMD_RE, " ").replace(/@\S+/g, " ").trim()
    const mrNum = numM ? numM[2]! : (arg && /^\d+$/.test(arg) && arg.length < 10 ? arg : "")
    let links: MrLink[] = []
    const bn = botName(this.d)
    if (mrNum) {
      const [found, err] = resolveMrNumber(mrNum, groupId, this.mr.state(), this.recordsPath)
      if (err) { await this.d.messenger.quoteReply(ackTo, msgId, `🤖【${bn}】${err}`); return true }
      links = found
    } else if (/^\d+$/.test(arg)) {
      const rec = findChatMsg(this.recordsPath, groupId, arg)
      if (!rec) { await this.d.messenger.quoteReply(ackTo, msgId, `🤖【${bn}】未找到该消息（msgId=${arg}，需本群、非 bot 消息）。`); return true }
      links = extractMrLinks(rec.content).length ? extractMrLinks(rec.content) : extractMrLinks(rec.quoted)
      if (!links.length) { await this.d.messenger.quoteReply(ackTo, msgId, `🤖【${bn}】该消息未包含 MR 链接，无法定位。`); return true }
    } else if (arg && validAccount(arg, DEFAULT_PATTERNS)) {
      const targets = findOpenReviewTargets(this.mr.state(), arg)
      if (targets.length === 1) {
        const k0 = targets[0]![0], i = k0.lastIndexOf("#")
        links = [[`https://codehub-g.huawei.com/${k0.slice(0, i)}/merge_requests/${k0.slice(i + 1)}`, k0.slice(0, i), k0.slice(i + 1)]]
      } else if (!targets.length) {
        await this.d.messenger.quoteReply(ackTo, msgId, `🤖【${bn}】未找到 ${arg} 触发过、结论为叉的 MR。`)
        return true
      } else {
        await this.d.messenger.quoteReply(ackTo, msgId, `🤖【${bn}】找到多个未闭环 MR：${targets.slice(0, 5).map(([k]) => k).join("、")}——请指明编号。`)
        return true
      }
    } else {
      links = extractMrLinks(quoted || "")
      if (!links.length) {
        await this.d.messenger.quoteReply(ackTo, msgId, `🤖【${bn}】请提供 MR 编号（如：补检 184）、msgId、工号，或引用一条含 MR 链接的消息。`)
        return true
      }
    }
    const keys = links.map((l) => `${l[1]}#${l[2]}`)
    const rechecks = keys.map((k) => this.mr.entry(k).status === "done")
    const urls = links.map((l) => l[0]).join("\n")
    const mode = rechecks.every(Boolean) ? "重新检视" : rechecks.some(Boolean) ? "混合" : "首次检视"
    const fmts = this.d.templates.load("behavior-formats.json")
    await this.d.messenger.quoteReply(ackTo, msgId, render(String(fmts.mr_replay_ack ?? "🤖【{{bot}}】已受理补检（{{count}} 个，{{mode}}）：\n{{mr_url}}，结果稍后推送。"), { bot: bn, mr_url: urls, count: keys.length, mode }))
    for (let i = 0; i < links.length; i++) {
      const [url, repo, mid] = links[i]!
      const entry = this.mr.entry(`${repo}#${mid}`)
      const reviewGroup = String(entry.group_id ?? "") || ackTo
      const reviewMsg = reviewGroup === ackTo ? msgId : ""
      await this.mr.start(sender, reviewGroup, [url, repo, mid], reviewMsg, text, rechecks[i], false)
    }
    return true
  }
}
