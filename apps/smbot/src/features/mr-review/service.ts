/**
 * MR 检视编排（对拍 eabot/mr_review/service.py）：
 * 链接识别 → 读权限预检 → 去重窗口/进行中跳过（重检意图词豁免）→ 同 repo 互斥 → 并发上限 → 排队
 * → 执行（full/quick/recheck prompt + RISK 解析 + 产物兜底）→ 结论表情 + 概要回复 → 状态落盘 → 出队。
 */
import path from "node:path"
import { log } from "../../logger.js"
import type { AgentSessionStore } from "../../agent/session-store.js"
import { botName, roleOf, type BotDeps } from "../context.js"
import {
  buildHistorySummary, emojiPayload, extractMrLinks, findOpenReviewTargets, formatOpenIssues, hasRecheckIntent,
  HISTORY_RISKS_FILENAME, mapRiskEmoji, parseQuickResult, productCoordinatorPath, readProductRisk,
  DEFAULT_DEDUP_WINDOW_SEC, type MrEntry, type MrLink, type OpenIssue,
} from "./behavior.js"
import type { CodeHubPort } from "./codehub.js"
import { executeProtectedOutput } from "./protection.js"
import { isolatedOrShared, dataMode } from "../../paths.js"

const FMT = "behavior-formats.json"

export interface QueueItem {
  key: string
  repo: string
  mr_id: string
  mr_url: string
  sender: string
  group_id: string
  msg_id: string
  text: string
  force_recheck: boolean
  enqueued_ts: number
}

export interface MrReviewTask {
  mrUrl: string
  repo: string
  mrId: string
  triggerBy: string
  groupId: string
  msgId: string
  receiverId: string
  depth: "full" | "quick"
  isRecheck: boolean
  recheckSeq: number
  historySummary: string
}

export class MrReviewService {
  /** 内存任务表（含 pending/running 占位）；持久化表在 store.mr_reviews。 */
  readonly tasks = new Map<string, MrEntry>()
  readonly running = new Set<Promise<void>>()

  constructor(private readonly d: BotDeps, private readonly codehub: CodeHubPort, private readonly opts: { home?: string } = {}) {}

  private get store(): AgentSessionStore {
    return this.d.store
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now() / 1000
  }

  private live<T>(k: string, def: T): T {
    return this.d.live(k, def)
  }

  private fmt(key: string, ctx: Record<string, unknown>, fallback: string): string {
    return this.d.templates.render(FMT, key, ctx, fallback)
  }

  state(): Record<string, MrEntry> {
    return this.store.section<Record<string, MrEntry>>("mr_reviews", {})
  }

  private patchState(key: string, patch: MrEntry): void {
    this.store.update<Record<string, MrEntry>>("mr_reviews", (cur) => ({ ...(cur ?? {}), [key]: { ...((cur ?? {})[key] ?? {}), ...patch } }))
  }

  queue(): QueueItem[] {
    return this.store.section<QueueItem[]>("mr_queue", [])
  }

  private setQueue(q: QueueItem[]): void {
    this.store.update("mr_queue", () => q.map((x) => ({ ...x })))
  }

  entry(key: string): MrEntry {
    return this.tasks.get(key) ?? this.state()[key] ?? {}
  }

  skipReason(key: string): "" | "进行中" | "窗口内已检视" {
    const e = this.entry(key)
    if (!Object.keys(e).length) return ""
    if (e.status === "pending" || e.status === "running") return "进行中"
    const win = Number(this.live("mr_review_dedup_window_sec", DEFAULT_DEDUP_WINDOW_SEC))
    if (e.status === "done" && win > 0 && this.now() - Number(e.finished_ts ?? 0) < win) return "窗口内已检视"
    return ""
  }

  repoBusy(repo: string): boolean {
    return [...this.tasks.values()].some((v) => v.repo === repo && (v.status === "pending" || v.status === "running"))
  }

  runningCount(): number {
    return [...this.tasks.values()].filter((v) => v.status === "pending" || v.status === "running").length
  }

  private queueEnabled(): boolean {
    return Boolean(this.live("mr_queue_enabled", true))
  }

  /** mr_review 群：识别链接并触发检视。返回 true 表示消息已被消费。 */
  async handleLink(sender: string, groupId: string, text: string, msgId: string, quoted = "", mentioned = false): Promise<boolean> {
    let links = extractMrLinks(text)
    let force = false
    const bn = botName(this.d)
    if (!links.length) {
      if (!hasRecheckIntent(text) || !mentioned) return false
      const qLinks = extractMrLinks(quoted)
      if (qLinks.length) {
        links = qLinks
        force = true
      } else {
        const targets = findOpenReviewTargets(this.state(), sender)
        if (targets.length === 1) {
          const k0 = targets[0]![0]
          const i = k0.lastIndexOf("#")
          const [r0, id0] = [k0.slice(0, i), k0.slice(i + 1)]
          links = [[`https://codehub-g.huawei.com/${r0}/merge_requests/${id0}`, r0, id0]]
          force = true
        } else if (!targets.length) {
          await this.d.messenger.quoteReply(groupId, msgId, `🤖【${bn}】未找到你触发过、结论为叉的 MR——请贴 MR 链接（如：修复了，再检一下 <链接>）。`)
          return true
        } else {
          await this.d.messenger.quoteReply(groupId, msgId, `🤖【${bn}】找到多个未闭环 MR：${targets.slice(0, 5).map(([k]) => k).join("、")}——请贴明链接或指明 MR 编号。`)
          return true
        }
      }
    }
    const allowed = (this.live<string[]>("mr_review_trigger_accounts", []) ?? []).map((a) => String(a).toLowerCase())
    if (allowed.length && !allowed.includes(sender.toLowerCase())) {
      log("MR检视", `触发人不在白名单，忽略: sender=${sender}`)
      return false
    }
    let consumed = false
    let emojiDone = false
    for (const link of links) {
      const r = await this.start(sender, groupId, link, msgId, text, force, !emojiDone)
      emojiDone ||= r.emoji
      consumed ||= r.consumed
    }
    return consumed
  }

  /** 单个 MR 的受理判定与启动。 */
  async start(sender: string, groupId: string, [mrUrl, repo, mrId]: MrLink, msgId: string, text: string, forceRecheck = false, sendEmoji = true): Promise<{ consumed: boolean; emoji: boolean }> {
    const res = { consumed: false, emoji: false }
    const key = `${repo}#${mrId}`
    if ((await this.codehub.checkAccess(repo, mrId)) === "403") {
      await this.d.messenger.quoteReply(groupId, msgId, this.fmt("mr_review_no_permission", { mr_url: mrUrl }, "🔒 无权限访问该 MR（403）：{{mr_url}}\n请联系管理员为 bot 开通该仓库读权限后再试。"))
      return { ...res, consumed: true }
    }
    const reason = this.skipReason(key)
    if (reason === "进行中") return { ...res, consumed: true }
    const isRecheck = forceRecheck || (reason === "窗口内已检视" && hasRecheckIntent(text))
    if (reason && !isRecheck) {
      log("MR检视", `跳过(${reason}): mr=${key} sender=${sender}`)
      return { ...res, consumed: true }
    }
    const bn = botName(this.d)
    if (this.repoBusy(repo)) {
      if (this.queueEnabled()) return this.enqueue({ sender, group_id: groupId, mr_url: mrUrl, repo, mr_id: mrId, msg_id: msgId, text, force_recheck: forceRecheck }, "同repo")
      await this.d.messenger.quoteReply(groupId, msgId, this.fmt("mr_review_repo_busy", { bot: bn }, "🤖【{{bot}}】该仓库已有 MR 检视进行中，本条暂不受理，请稍后重贴链接。"))
      return { ...res, consumed: true }
    }
    const maxConc = Number(this.live("mr_review_max_concurrent", 1)) || 1
    const running = this.runningCount()
    if (running >= maxConc) {
      if (this.queueEnabled()) return this.enqueue({ sender, group_id: groupId, mr_url: mrUrl, repo, mr_id: mrId, msg_id: msgId, text, force_recheck: forceRecheck }, "并发满")
      await this.d.messenger.quoteReply(groupId, msgId, this.fmt("mr_review_queue", { bot: bn, running }, "🤖【{{bot}}】已有 MR 检视进行中（当前 {{running}} 个），本条暂不受理，请稍后重贴链接。"))
      return { ...res, consumed: true }
    }
    const depthCfg = String(this.live("mr_review_depth", "full") || "full")
    const depth = depthCfg === "quick" ? "quick" : "full"
    const receiverId = groupId && groupId !== "0" ? groupId : sender
    const seq = Number(this.entry(key).recheck_seq ?? 0) || 0
    const coord = productCoordinatorPath(repo, mrId, this.opts.home)
    const task: MrReviewTask = {
      mrUrl, repo, mrId, triggerBy: sender, groupId: groupId || sender, msgId, receiverId, depth, isRecheck,
      recheckSeq: seq + (isRecheck ? 1 : 0),
      historySummary: isRecheck ? buildHistorySummary(path.join(path.dirname(coord), HISTORY_RISKS_FILENAME)) : "",
    }
    log("MR检视", `命中 mr=${key} depth=${depth} trigger=${sender}${isRecheck ? ` recheck_seq=${task.recheckSeq}` : ""}`)
    if (sendEmoji) {
      await this.d.messenger.emoji(receiverId, msgId)
      res.emoji = true
    }
    this.tasks.set(key, { status: "pending", started_ts: this.now(), repo })
    const p = this.run(task).finally(() => {
      this.running.delete(p)
      void this.drainQueue()
    })
    this.running.add(p)
    return { ...res, consumed: true }
  }

  private async enqueue(it: Omit<QueueItem, "key" | "enqueued_ts">, reason: string): Promise<{ consumed: boolean; emoji: boolean }> {
    const key = `${it.repo}#${it.mr_id}`
    const q = this.queue()
    const pos = q.findIndex((x) => x.key === key) + 1
    if (pos) {
      await this.d.messenger.quoteReply(it.group_id, it.msg_id, this.fmt("mr_queue_dup", { pos }, "⏳ 该 MR 已在队列中（第 {{pos}} 位），无需重复提交。"))
      return { consumed: true, emoji: false }
    }
    const max = Number(this.live("mr_queue_max", 10)) || 10
    if (q.length >= max) {
      await this.d.messenger.quoteReply(it.group_id, it.msg_id, this.fmt("mr_queue_full", { max, mr_url: it.mr_url }, "⚠️ 检视队列已满（{{max}} 个），请稍后重试：{{mr_url}}"))
      return { consumed: true, emoji: false }
    }
    const next = [...q, { ...it, key, enqueued_ts: this.now() }]
    this.setQueue(next)
    await this.d.messenger.quoteReply(it.group_id, it.msg_id,
      this.fmt("mr_queue_ack", { pos: next.length, ahead: next.length - 1, mr_url: it.mr_url }, "⏳ 已排队（第 {{pos}} 位，前面还有 {{ahead}} 个），完成后自动检视：{{mr_url}}"))
    log("MR队列", `入队 key=${key} 位置=${next.length} 原因=${reason}`)
    return { consumed: true, emoji: false }
  }

  /** 清超时 → 并发有空位且同 repo 空闲时逐个启动；按群轮询，避免单群挤占。 */
  async drainQueue(): Promise<void> {
    if (!this.queueEnabled()) return
    const ttl = Number(this.live("mr_queue_ttl_sec", 1800)) || 1800
    const now = this.now()
    const expired = this.queue().filter((x) => now - Number(x.enqueued_ts || 0) >= ttl)
    if (expired.length) {
      this.setQueue(this.queue().filter((x) => !expired.includes(x)))
      for (const it of expired) {
        await this.d.messenger.quoteReply(it.group_id, it.msg_id,
          this.fmt("mr_queue_expired", { minutes: Math.floor(ttl / 60), mr_url: it.mr_url }, "⌛ 排队超时（{{minutes}} 分钟未执行），请重贴链接：{{mr_url}}"))
      }
    }
    const maxConc = Number(this.live("mr_review_max_concurrent", 1)) || 1
    const used = new Set<string>()
    for (;;) {
      const q = this.queue()
      if (!q.length || this.runningCount() >= maxConc) break
      let pick = q.find((it) => !used.has(it.group_id) && !this.repoBusy(it.repo))
      if (!pick) {
        if (used.size && q.some((x) => !this.repoBusy(x.repo))) {
          used.clear()
          continue
        }
        break
      }
      used.add(pick.group_id)
      this.setQueue(q.filter((x) => x.key !== pick!.key))
      log("MR队列", `出队启动 key=${pick.key} 队列剩余=${q.length - 1}`)
      await this.start(pick.sender, pick.group_id, [pick.mr_url, pick.repo, pick.mr_id], pick.msg_id, pick.text, pick.force_recheck, true)
      pick = undefined
    }
  }

  queueStatusText(): string {
    const running = [...this.tasks.entries()].filter(([, v]) => v.status === "pending" || v.status === "running")
    const q = this.queue()
    if (!running.length && !q.length) return this.fmt("mr_queue_status_empty", {}, "📊 当前没有检视中或排队中的 MR。")
    const now = this.now()
    const lines = [this.fmt("mr_queue_status_header", { running: running.length, queued: q.length }, "📊 当前检视队列：检视中 {{running}} 个 / 排队中 {{queued}} 个")]
    for (const [k, v] of running) {
      const i = k.lastIndexOf("#")
      lines.push(this.fmt("mr_queue_status_running", {
        url: `https://codehub-g.huawei.com/${k.slice(0, i)}/merge_requests/${k.slice(i + 1)}`,
        elapsed: Math.floor((now - Number(v.started_ts ?? now)) / 60), sender: v.trigger_by || "?",
      }, "🔄 {{url}} —— 检视中（已 {{elapsed}} 分钟，触发人 {{sender}}）"))
    }
    q.forEach((it, i) => lines.push(this.fmt("mr_queue_status_queued", {
      url: it.mr_url, pos: i + 1, waited: Math.floor((now - Number(it.enqueued_ts || now)) / 60), sender: it.sender || "?",
    }, "⏳ {{url}} —— 排队第 {{pos}} 位（已等待 {{waited}} 分钟，触发人 {{sender}}）")))
    return lines.join("\n")
  }

  /** 执行一次检视：任何异常按 fail 处理，绝不误报 ×/√。 */
  async run(t: MrReviewTask): Promise<void> {
    const key = `${t.repo}#${t.mrId}`
    this.tasks.set(key, { ...(this.tasks.get(key) ?? {}), status: "running", started_ts: this.now(), repo: t.repo, trigger_by: t.triggerBy })
    this.patchState(key, {
      status: "running", started_at: new Date().toISOString(), trigger_by: t.triggerBy, group_id: t.groupId, msg_id: t.msgId,
      receiver_id: t.receiverId, mr_url: t.mrUrl, depth: t.depth, is_recheck: t.isRecheck, recheck_seq: t.recheckSeq,
    })
    let risk = ""
    let err = ""
    let reply = ""
    const coord = productCoordinatorPath(t.repo, t.mrId, this.opts.home)
    try {
      const timeout = Number(this.live("mr_review_timeout_sec", 1800)) || 1800
      const openIssues: OpenIssue[] = t.isRecheck ? await this.codehub.fetchOpenIssues(t.repo, t.mrId) : []
      const vars = {
        mr_url: t.mrUrl, coordinator_path: coord, context_path: path.join(path.dirname(coord), "review-context.md"),
        context_max_lines: Number(this.live("mr_review_context_max_lines", 500)), tool_budget: Number(this.live("mr_review_tool_budget", 40)),
        recheck_seq: t.recheckSeq, history_summary: t.historySummary, open_issues: formatOpenIssues(openIssues),
      }
      const name = t.depth === "quick" ? "mr-review-quick" : t.isRecheck ? "mr-review-recheck" : "mr-review"
      const prompt = this.d.prompts.get(name, t.depth === "quick" ? { ...vars, tool_budget: 3 } : vars)
      reply = await this.d.agent.ask(prompt, `mr_review:${key}`, { timeoutSec: timeout, kind: "chat", requesterId: t.triggerBy, role: roleOf(this.d, t.triggerBy) })
      risk = parseQuickResult(reply)
      if (!risk && t.depth === "full") risk = readProductRisk(coord)
      if (!risk && !reply) err = "agent 无输出（超时或后端不可用）"
    } catch (e) {
      err = `${(e as Error).name}: ${(e as Error).message}`
    }
    const ok = Boolean(risk)
    let output: Awaited<ReturnType<CodeHubPort["executeOutput"]>> = { note: false, discussion: false, notify: false }
    if (ok) {
      try {
        output = await this.codehub.executeOutput(t.repo, t.mrId, coord, t.recheckSeq)
        const prot = await executeProtectedOutput({
          codehub: this.codehub, repo: t.repo, mrId: t.mrId, reply, risk,
          issues: t.isRecheck ? await this.codehub.fetchOpenIssues(t.repo, t.mrId) : [],
          archiveFile: isolatedOrShared(this.d.baseDir, "data/smbot-bad-smells.md", dataMode()),
        })
        output = { ...output, resolved: (output.resolved ?? 0) + (prot.resolved ?? 0), archived: (output.archived ?? 0) + (prot.archived ?? 0) }
      } catch (e) {
        log("MR检视", `产出执行异常: ${String(e)}`)
      }
    }
    const emojiMap = this.live<Record<string, string>>("mr_review_emoji_map", {}) ?? {}
    const emojiName = ok ? mapRiskEmoji(risk, emojiMap) : emojiMap.fail || "叉"
    const payload = emojiPayload(emojiName)
    if (payload) await this.d.messenger.emoji(t.receiverId, t.msgId, payload)
    if (this.live("mr_review_summary_reply", true)) {
      let text = this.fmt(ok ? "mr_review_done" : "mr_review_fail", {
        bot: botName(this.d), mr_url: t.mrUrl, mr_id: t.mrId, risk_level: risk || "未知", emoji: emojiName, error: err.slice(0, 200),
      }, "🤖【{{bot}}】MR 检视完成：{{mr_url}} 结论 {{risk_level}}")
      if (output.merged_skip) text += "\n（⚠️ 该 MR 已被合入，检视意见未能写入 MR 评论区）"
      if (output.dup_closed) text += `\n（已关闭 ${output.dup_closed} 条重复位置的意见——初检已确认过）`
      if (!ok && (err.includes("403") || err.toLowerCase().includes("unauthorized"))) text += "\n（🔒 疑似无权限访问该 MR（403），请联系管理员开通读权限）"
      if (output.partial?.length) text += `\n（⚠️ 部分产出失败：${output.partial.join("、")}——下次重检会自动重做）`
      await this.d.messenger.quoteReply(t.receiverId, t.msgId, text)
    }
    const final: MrEntry = {
      mr_url: t.mrUrl, group_id: t.groupId, status: ok ? "done" : "fail", risk_level: risk, emoji_sent: emojiName, depth: t.depth,
      trigger_by: t.triggerBy, finished_at: new Date().toISOString(), is_recheck: t.isRecheck, recheck_seq: t.recheckSeq, finished_ts: this.now(), repo: t.repo,
    }
    this.tasks.set(key, { ...(this.tasks.get(key) ?? {}), ...final })
    this.patchState(key, final)
    log("MR检视", `完成 mr=${key} risk=${risk || "fail"}`)
  }

  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running])
  }
}
