/**
 * 消息编排（对拍 wsbot.handle_message / _on_raw_message / _flush_batch）。
 * 顺序：监听检查 → 按「场所+人」3 秒合并 → decideInbound(ACL/@/自身/防环) → mr_review 免 @ 链接
 * → 去重 → 取消/新任务 → 会话锁 + 空闲重置 + 收到表情 → 待确认批复 → 附件 → /teamwork 切换
 * → 日志分析两步合并 → 意图路由 → handler → 统一回复（群引用/私聊直发）。
 */
import { randomUUID } from "node:crypto"
import { audit } from "../agent/audit.js"
import { decideInbound, aclOf, roleIn, type PipelineContext } from "../chat/pipeline.js"
import { imageTextPart, parseImageFromContent, stripBotMention, type ParsedInbound } from "../chat/messaging.js"
import type { GroupContextBuffer } from "../chat/group-context.js"
import { DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT, personBlacklisted } from "../acl/index.js"
import { guestFaqAnswer, faqDirectAnswer } from "../features/faq.js"
import { teamPendingText, type Role } from "../acl/roles.js"
import { isPrivateChat, writableConvKey, normalizeId } from "../session/keys.js"
import type { SessionIdleTracker } from "../session/idle.js"
import { log } from "../logger.js"
import { botName, adminAcct, clip, isAdmin, maxReplyLen, type HandlerInput, type HandlerResult } from "../features/context.js"
import {
  classifyIntent, compileRules, matchChitchat, matchCommand, pendingVerdict, stripModifyPrefix, DEFAULT_COMMAND_RULES,
  answerQuestion, handleChitchat, handleConfig, handleHelp, handleSession, handleSkill, type CoreHandlerDeps, type CommandRule,
} from "../features/intent/index.js"
import type { WatcherService } from "../features/watcher.js"
import type { ScheduleService } from "../features/schedule-user.js"
import type { LogAnalysisService } from "../features/log-analysis.js"
import type { TeamworkService } from "../features/teamwork.js"
import type { AutofixService } from "../features/autofix.js"
import type { MrReviewService } from "../features/mr-review/service.js"
import type { MrProgressService } from "../features/mr-review/digest.js"
import type { MrResumeService } from "../features/mr-review/resume.js"
import type { FaqService } from "../features/faq.js"
import { parseReviewReply } from "../features/faq.js"
import { logMsg, logQa, type BizIntegrity, type RecordPaths } from "../features/records.js"
import { getTrajectory, type TurnSeed } from "../features/trajectory.js"
import { recentDmHistory } from "../features/dm-history.js"
import { FILTERED_INTENTS, LEAK_FALLBACK, sanitizeOutbound } from "../features/outbound-filter.js"
import { scrubChitchatIdentity } from "../agent/pi/identity.js"
import { render } from "../templates/render.js"

export interface OrchestratorDeps {
  core: CoreHandlerDeps
  pipeline: () => PipelineContext
  groupCtx: GroupContextBuffer
  idle: SessionIdleTracker
  watcher: WatcherService
  schedule: ScheduleService
  logs: LogAnalysisService
  teamwork: TeamworkService
  autofix: AutofixService
  mr: MrReviewService
  faq?: FaqService
  records?: RecordPaths
  integrity?: BizIntegrity
  progress?: MrProgressService
  resume?: MrResumeService
  downloadFile?: (umUrl: string, accessCode: string, filename: string) => Promise<string>
  batchDebounceMs?: number
  dedupWindowSec?: number
}

interface RunInfo {
  runId: string
  requester: string
  cancelled: boolean
}

class Mutex {
  private tail = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn)
    this.tail = p.then(() => undefined, () => undefined)
    return p
  }
}

export class Orchestrator {
  private batches = new Map<string, { msgs: ParsedInbound[]; timer: NodeJS.Timeout }>()
  private recent = new Map<string, number>()
  private rounds = new Map<string, number>()
  private locks = new Map<string, Mutex>()
  readonly runs = new Map<string, RunInfo>()
  readonly inflight = new Set<Promise<void>>()
  /** 同一会话在生成回复时追加的消息，立刻入列并取消当前回复。 */
  private followups = new Map<string, { parsed: ParsedInbound; question: string }[]>()

  constructor(private readonly o: OrchestratorDeps) {}

  private get d(): CoreHandlerDeps {
    return this.o.core
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now() / 1000
  }

  // ── 入口 ──

  /** 网关推送（已 parseWsMessage）：角色认定先于监听检查（游客消息不触发监听评估），再进合并缓冲。 */
  receive(parsed: ParsedInbound): void {
    if (parsed.text) {
      const role = roleIn(this.o.pipeline(), parsed.sender)
      if (role !== "guest") this.o.watcher.check(parsed.groupId || "", parsed.sender || "", parsed.text)
    }
    const key = writableConvKey(parsed.groupId, parsed.sender) || parsed.sender
    const cur = this.batches.get(key)
    if (cur) clearTimeout(cur.timer)
    const msgs = [...(cur?.msgs ?? []), parsed]
    const timer = setTimeout(() => this.flush(key), this.o.batchDebounceMs ?? 3000)
    this.batches.set(key, { msgs, timer })
  }

  /** 合并：文本按空格拼接，图片取第一条（说明文字并入），元数据用最后一条。 */
  static combine(msgs: ParsedInbound[]): ParsedInbound {
    const parts: string[] = []
    let image: ParsedInbound | null = null
    for (const m of msgs) {
      if (m.text.includes("/:um_begin")) {
        image ??= m
        const cap = imageTextPart(m.text)
        if (cap) parts.push(cap)
      } else parts.push(m.text)
    }
    const last = msgs[msgs.length - 1]!
    let text = parts.filter(Boolean).join(" ")
    if (image) text = `${text} ${image.text}`.trim()
    return { ...last, text }
  }

  flush(key: string): void {
    const b = this.batches.get(key)
    this.batches.delete(key)
    if (!b?.msgs.length) return
    const p = this.safeHandle(Orchestrator.combine(b.msgs)).finally(() => this.inflight.delete(p))
    this.inflight.add(p)
  }

  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  /** 轨迹种子：一条（合并后的）入站消息 = 一个回合。 */
  private turnSeed(parsed: ParsedInbound): TurnSeed {
    const isPrivate = isPrivateChat(parsed.groupId)
    const sender = parsed.sender || ""
    return {
      convKey: writableConvKey(parsed.groupId, sender) || sender,
      person: sender,
      groupId: isPrivate ? undefined : parsed.groupId,
      role: roleIn(this.o.pipeline(), sender),
      isPrivate,
      inbound: { text: parsed.text, quoted: parsed.quoted_content || undefined, msgId: parsed.msgId || undefined },
    }
  }

  async safeHandle(parsed: ParsedInbound): Promise<void> {
    const traj = getTrajectory()
    const self = String(this.o.pipeline().selfSender || "").toLowerCase()
    const run = async (): Promise<void> => {
      try {
        await this.handle(parsed)
      } catch (e) {
        const err = e as Error
        // 轨迹：本回合记异常，仍照旧回错误回执（回执本身也算该回合出站）。
        traj?.noteError(`${err.name}: ${err.message}`)
        traj?.noteOutcome("failed")
        log("消息处理异常", `${err.name}: ${err.message}\n${err.stack ?? ""}`)
        const isPrivate = isPrivateChat(parsed.groupId)
        const target = isPrivate ? parsed.sender : parsed.groupId
        if (target) {
          await this.d.messenger.userReply(isPrivate, target, parsed.msgId,
            `🤖【${botName(this.d)}】处理这条消息时出错：${err.name}: ${err.message}\n请稍后重试；若持续出现，请把这条错误发给管理员 ${adminAcct(this.d)}。`).catch(() => undefined)
        }
      }
    }
    // 自身回显单独成回合会把机器人回复当提问，直接跳过；未启用轨迹时零开销。
    const isSelf = Boolean(self) && String(parsed.sender || "").toLowerCase() === self
    if (!traj || isSelf) return run()
    return traj.withTurn(this.turnSeed(parsed), run)
  }

  private isDuplicate(sender: string, text: string): boolean {
    const k = `${sender}:${text.slice(0, 100)}`
    const t = this.now()
    const win = this.o.dedupWindowSec ?? 5
    for (const [kk, v] of this.recent) if (t - v >= win) this.recent.delete(kk)
    if (this.recent.has(k)) return true
    this.recent.set(k, t)
    return false
  }

  private lock(key: string): Mutex {
    let m = this.locks.get(key)
    if (!m) this.locks.set(key, (m = new Mutex()))
    return m
  }

  private takeFollowups(key: string): Array<{ parsed: ParsedInbound; question: string }> {
    const a = this.followups.get(key) ?? []
    this.followups.delete(key)
    return a
  }

  private mergeQuestions(base: string, extras: string[]): string {
    const rest = extras.map((q) => q.trim()).filter(Boolean)
    if (!rest.length) return base
    return `${base.trim()}\n\n【用户追加】\n${rest.join("\n")}`
  }

  cancelRun(convKey: string, requester: string, arg = ""): string {
    const admin = isAdmin(this.d, requester)
    let target = arg.trim() || convKey
    let info = this.runs.get(target)
    if (!info && admin) {
      for (const [k, v] of this.runs) if (v.runId === target || k === target) { info = v; target = k; break }
    }
    if (!info) return "没有正在进行的任务可以取消。"
    if (!admin && normalizeId(info.requester) !== normalizeId(requester)) return "只能取消自己的任务。"
    info.cancelled = true
    return `已取消任务 ${info.runId || target}。`
  }

  /** 丢弃该场所的答疑会话：同时清裸键与场景化键（Python 版只清裸键，场景化会话实际未重置）。 */
  private dropChat(convKey: string): void {
    const a = this.d.agent.agent
    a.dropSession(convKey)
    a.dropSession(this.d.router.key(convKey, "chat", "", this.d.live<string[]>("internal_group_ids", [])))
  }

  private reply(isPrivate: boolean, receiverId: string, msgId: string, text: string): Promise<boolean> {
    return this.d.messenger.userReply(isPrivate, receiverId, msgId, text)
  }

  /** format_group_reply：按 intent 选 reply-formats.json 模板，渲染失败退化纯文本。 */
  formatReply(question: string, answer: string, intent: string): string {
    const bn = botName(this.d)
    let shown = stripBotMention(question, this.o.pipeline().mentionNames)
    const qmax = Number(this.d.live("reply_question_max_chars", 100)) || 0
    if (qmax > 0 && shown.length > qmax) shown = shown.slice(0, qmax) + "…"
    const fmts = this.d.templates.load("reply-formats.json")
    const tpl = typeof fmts[intent] === "string" ? String(fmts[intent]) : "🤖【{{bot_display_name}}】\n{{a}}"
    try {
      return render(tpl, { q: shown, a: answer, bot_display_name: bn })
    } catch {
      return `🤖【${bn}】\n${answer}`
    }
  }

  private compiledRules(): Array<[RegExp, string]> {
    const raw = this.d.templates.load("command-rules.json") as unknown
    const rules = Array.isArray(raw) ? (raw as CommandRule[]) : DEFAULT_COMMAND_RULES
    return compileRules(rules)
  }

  mrProgressAllowed(groupId: string): string[] {
    const byGroup = this.d.live<Record<string, string[]>>("mr_progress_allowed_by_group", {}) || {}
    const names = (groupId && byGroup[groupId]) || this.d.live<string[]>("mr_progress_allowed", []) || []
    return names.map((a) => String(a).trim().toLowerCase())
  }

  private groupBehavior(groupId: string): string {
    return this.d.groupBehavior(groupId)
  }

  async handle(parsed: ParsedInbound): Promise<void> {
    const ctx = this.o.pipeline()
    const traj = getTrajectory()
    const { sender, groupId, text, msgId } = parsed
    const isPrivate = isPrivateChat(groupId)
    const convKey = writableConvKey(groupId, sender)
    const r = decideInbound(parsed, ctx, { publicRounds: this.rounds.get(convKey) ?? 0 })
    const buf = "buffer" in r ? r.buffer : undefined
    if (buf) this.o.groupCtx.append(buf.groupId, buf.userId, buf.displayName, buf.text)
    if (r.action === "skip_self") return

    // mr_review 行为：免 @ 识别 MR 链接（须先过群 + 人员 ACL）
    if (!isPrivate && this.groupBehavior(groupId) === "mr_review") {
      const decision = aclOf(ctx, sender, groupId)
      if (decision === DENY_SILENT) {
        traj?.noteOutcome("denied")
        return
      }
      // 黑名单命中=拒绝唤醒（连 FAQ 也不响应）；其余名单外人员按角色处理（不再沿用旧白名单放行）
      if (decision === DENY_NO_PERM && personBlacklisted({
        isPrivate, sender, groupId,
        dmBlacklist: ctx.acl.dmBlacklist, memberBlacklistMap: ctx.acl.memberBlacklistMap,
      })) {
        traj?.noteOutcome("denied")
        await this.reply(false, groupId, msgId, DENY_NO_PERM_TEXT)
        return
      }
      const role = roleIn(ctx, sender)
      if (role === "admin") {
        const mentioned = r.action !== "buffer_only" && r.action !== "silent"
        if (this.o.resume && await this.o.resume.handleReplayCmd(sender, groupId, text, msgId, parsed.quoted_content)) return
        if (await this.o.mr.handleLink(sender, groupId, text, msgId, parsed.quoted_content, mentioned)) return
      }
      // 团队成员/游客：不触发 MR 检视（属待归类能力），落入下方正常流程
      // （未 @ 只进群缓冲；@ 后按角色走游客 FAQ / 团队待归类提示）
    }

    if (r.action === "buffer_only" || r.action === "silent") {
      traj?.noteOutcome(r.action === "buffer_only" ? "buffered" : "silent")
      return
    }
    if (r.action === "deny_no_perm") {
      traj?.noteOutcome("denied")
      await this.reply(isPrivate, r.receiverId, msgId, r.reply)
      return
    }
    // 防环计数：公共账号连续轮次 +1，真人发言清零
    const selfLow = (ctx.selfSender || "").toLowerCase()
    const isPublic = sender.toLowerCase().startsWith("p_") && sender.toLowerCase() !== selfLow
    this.rounds.set(convKey, isPublic ? (this.rounds.get(convKey) ?? 0) + 1 : 0)
    if (r.action === "loop_guard") {
      traj?.noteOutcome("loop_guard")
      log("防死循环", `公共账号 ${sender} 在 ${convKey} 超过上限，本轮不再应答`)
      return
    }
    if (this.isDuplicate(sender, text)) {
      traj?.noteOutcome("duplicate")
      log("消息", `重复消息跳过: ${sender} → ${text.slice(0, 50)}`)
      return
    }
    const bn = botName(this.d)
    if (r.action === "cancel") {
      traj?.noteOutcome("cancelled")
      await this.reply(isPrivate, r.receiverId, msgId, `🤖【${bn}】${this.cancelRun(convKey, sender, r.arg)}`)
      return
    }
    if (r.action === "reset") {
      traj?.noteOutcome("reset")
      this.dropChat(convKey)
      this.o.idle.clear(convKey)
      await this.reply(isPrivate, r.receiverId, msgId, r.reply)
      return
    }
    if (r.action !== "handle") {
      traj?.noteOutcome("silent")
      return
    }
    if (this.o.records) logMsg(this.o.records, sender, text, msgId, convKey, parsed.quoted_content)
    if (this.runs.has(convKey)) {
      const list = this.followups.get(convKey) ?? []
      list.push({ parsed, question: r.question })
      this.followups.set(convKey, list)
      const run = this.runs.get(convKey)
      if (run) run.cancelled = true
      traj?.noteOutcome("queued")
      await this.d.messenger.emoji(r.receiverId, msgId).catch(() => undefined)
      return
    }
    await this.lock(convKey).run(() => this.handleLocked(parsed, r.question, r.receiverId, isPrivate, convKey, r.role))
  }

  /**
   * 游客/团队职责门禁（第二层；入口 ACL 是第一道闸）：游客仅公开 FAQ 问答（不拉起 Pi、
   * 不触发本地检索/执行/定时/监听/外发/写文件）；团队成员本轮仅「准入单分析」入口（后续任务
   * 上线），其余现网能力默认拒绝并提示待管理员归类——但已发布 FAQ 命中的问题与游客一致直接
   * 引用（t10/F1：文案与实现保持一致）。管理员走既有全流程。
   */
  private async handleRoleGated(
    role: Role, question: string, receiverId: string, isPrivate: boolean, chatKey: string,
    parsed: ParsedInbound, run: RunInfo,
  ): Promise<void> {
    const bn = botName(this.d)
    let q = question
    while (true) {
      // 游客：FAQ 命中直引，未命中明确告知；团队：FAQ 命中同样直引，未命中才回待归类提示
      const hit = faqDirectAnswer(this.o.faq, q)
      const answer = role === "guest"
        ? guestFaqAnswer(this.o.faq, bn, q)
        : hit ?? teamPendingText(bn)
      if (run.cancelled) {
        getTrajectory()?.noteOutcome("cancelled")
        return
      }
      // 轨迹：职责门禁回合（未进管理员流程）单独标意图，FAQ 直引标 fromKb
      getTrajectory()?.noteIntent("role_gated")
      const replyText = this.formatReply(q, clip(answer, maxReplyLen(this.d)), "qa")
      const sent = await this.reply(isPrivate, receiverId, parsed.msgId, replyText)
      getTrajectory()?.noteReply(replyText, { fromKb: hit !== null, sent })
      log("消息", `处理完成: role=${role} q=${q.slice(0, 40)} a=${answer.slice(0, 120)}`)
      const more = this.takeFollowups(chatKey)
      if (!more.length) return
      q = more.map((e) => e.question).filter((x) => x.trim()).join("\n")
      run.cancelled = false
    }
  }

  private async handleLocked(parsed: ParsedInbound, q0: string, receiverId: string, isPrivate: boolean, chatKey: string, role?: Role): Promise<void> {
    const { sender, text, msgId } = parsed
    // t10/F2 fail-closed：role 未传或非法值时不默认管理员，按当前配置重算（roleIn 恒返回
    // admin|team|guest），再进入对应门禁；任何未知情况都不会落入管理员全流程。
    const resolvedRole: Role = role === "admin" || role === "team" || role === "guest" ? role : roleIn(this.o.pipeline(), sender)
    const runId = randomUUID().replaceAll("-", "").slice(0, 12)
    const run: RunInfo = { runId, requester: sender, cancelled: false }
    this.runs.set(chatKey, run)
    // 轨迹：进入实际执行才拿到 runId/会话键，回填本回合（未启用时为空操作）。
    const turn = getTrajectory()?.current()
    if (turn) {
      turn.chatKey = chatKey
      turn.runId = runId
    }
    try {
      if (this.o.idle.maybeIdleReset(chatKey, this.now(), Number(this.d.live("session_idle_sec", 1800)) || 1800)) {
        log("会话", `会话空闲超时，重置: ${chatKey}`)
        this.dropChat(chatKey)
      }
      audit({ requesterId: sender, convKey: chatKey, tool: "session_start", data: "", allowed: true, runId, baseDir: this.d.baseDir })
      await this.d.messenger.emoji(receiverId, msgId)
      const bn = botName(this.d)
      const mention = this.o.pipeline().mentionNames

      // 角色职责门禁：游客/团队成员不进入下方任何能力分支（含意图路由的 LLM 调用）
      if (resolvedRole === "guest" || resolvedRole === "team") {
        await this.handleRoleGated(resolvedRole, q0, receiverId, isPrivate, chatKey, parsed, run)
        return
      }

      // 管理员私聊补检（带链接的消息不在此消费）
      if (isPrivate && isAdmin(this.d, sender) && this.o.resume) {
        if (await this.o.resume.handleReplayCmd(sender, "", text, msgId, parsed.quoted_content, sender)) return
      }
      // MR 进度汇总：群内 mr_review；私聊管理员聚合其有权限的群。预筛不命中返回 false，不吞普通答疑。
      if (this.o.progress) {
        if (!isPrivate && this.groupBehavior(parsed.groupId) === "mr_review") {
          if (await this.o.progress.handle(sender, parsed.groupId, text, msgId)) return
        }
        if (isPrivate && this.mrProgressAllowed("").includes(sender.toLowerCase())) {
          if (await this.o.progress.handle(sender, "", text, msgId)) return
        }
      }

      // 管理员私聊且有待审核队列：先按 FAQ 审核批复处理；无法识别则继续答疑。
      if (isPrivate && isAdmin(this.d, sender) && this.o.faq) {
        const queue = this.o.faq.loadReviewQueue()
        if (queue.length && parseReviewReply(text, queue)[0] !== null) {
          const result = this.o.faq.applyReviewReply(text)
          await this.d.messenger.sendText(result, sender)
          this.o.integrity?.refresh()
          log("审核", `管理员批复已处理: ${text.slice(0, 60)}`)
          return
        }
      }

      // 问题文本（附件消息保留命令前缀与说明文字）
      let question: string
      if (text.includes("/:um_begin")) {
        const i = text.indexOf("/:um_begin")
        question = `${stripBotMention(text.slice(0, i), mention).trim()} ${stripBotMention(imageTextPart(text), mention).trim()}`.trim()
      } else question = q0
      if (!question) {
        if (text.includes("/:um_begin") && text.includes("|Img|")) question = "请分析这张图片"
        else if (text.includes("/:um_begin") && text.includes("|File|")) {
          const fname = parseImageFromContent(text)[2]
          question = fname ? `请分析这个文件：${fname}` : "请分析这个文件"
        }
      }

      // 定时 / 监听待确认批复（只认发起人）
      const verdict = pendingVerdict(question)
      const schOwner = this.o.schedule.pending.owner(chatKey)
      const watchOwner = this.o.watcher.pending.owner(chatKey)
      if (verdict) {
        if (schOwner && schOwner !== sender) {
          await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·定时】这条待确认任务由 ${schOwner} 发起，只有发起人可以确认/修改/取消。`)
          return
        }
        if (!schOwner && !watchOwner) {
          await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·定时/监听】当前没有待确认的任务或规则（待确认有效期 5 分钟）。请重新发送创建命令。`)
          return
        }
        if (schOwner === sender) {
          const out = await this.o.schedule.handleVerdict(chatKey, sender, verdict, stripModifyPrefix(question))
          if (out) {
            await this.reply(isPrivate, receiverId, msgId, out)
            return
          }
        } else if (watchOwner && watchOwner !== sender) {
          await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·监听】这条待确认规则由 ${watchOwner} 发起，只有发起人可以确认/修改/取消。`)
          return
        } else if (watchOwner === sender) {
          const out = await this.o.watcher.handleVerdict(chatKey, sender, verdict, stripModifyPrefix(question))
          if (out) {
            await this.reply(isPrivate, receiverId, msgId, out)
            return
          }
        }
      }

      // 附件下载
      let imagePath = ""
      if (text.includes("/:um_begin")) {
        const [url, code, fname] = parseImageFromContent(text)
        if (url) {
          imagePath = (await this.o.downloadFile?.(url, code, fname)) ?? ""
          if (!imagePath) {
            log("消息", "附件下载失败，跳过")
            return
          }
          if (!question || mention.every((n) => question.includes(n))) question = "请分析这张图片"
        }
      }

      const rules = this.compiledRules()
      const cmd = matchCommand(question, rules)
      const groupCtxText = () => this.promptContext(chatKey, sender, parsed.quoted_content, runId, { msgId, text: question })

      // /teamwork 切换
      if (cmd === "teamwork") {
        const t = this.o.teamwork.toggle(chatKey, question)
        await this.reply(isPrivate, receiverId, msgId, t.reply)
        if (t.task) {
          const res = await this.o.teamwork.handle({ question: t.task, context: groupCtxText(), imagePath, chatKey, sender })
          if (!run.cancelled) await this.reply(isPrivate, receiverId, msgId, this.formatReply(question, res.answer, "teamwork"))
        }
        return
      }

      // 日志分析两步：命令先到存住；文件后到合并
      if (cmd === "log_analysis" && !imagePath) {
        this.o.logs.rememberCommand(chatKey, question)
        await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}】请发送日志压缩包（zip）或截图，我将为您分析。`)
        return
      }
      if (!cmd && imagePath) {
        const pendingQ = this.o.logs.takePendingCommand(chatKey)
        if (pendingQ) question = pendingQ
      }

      while (true) {
      const context = groupCtxText()
      let intent = "qa"
      if (this.d.live("enable_intent_router", true)) {
        intent = matchCommand(question, rules) ?? "qa"
        if (intent === "qa" && matchChitchat(question)) intent = "chitchat"
        if (intent === "qa") {
          if (this.o.teamwork.isActive(chatKey)) intent = "teamwork"
          else if (this.o.logs.followupActive(chatKey)) intent = "log_analysis"
          else {
            let routerTpl = ""
            try { routerTpl = this.d.prompts.raw("router").replace(/\n+$/, "") } catch { /* 缺失则默认 qa */ }
            // 私聊的上下文是本人最近对话（用于识别「我刚才说了什么」这类追问），给路由更长的窗口；群聊保持 200。
            intent = await classifyIntent(this.d.agent, routerTpl, question, context, Number(this.d.live("router_timeout_sec", 60)) || 60, isPrivate ? 1000 : 200)
          }
        }
      } else if (this.o.teamwork.isActive(chatKey)) intent = "teamwork"
      log("意图路由", `${intent} q=${question.slice(0, 40)}`)
      getTrajectory()?.noteIntent(intent)
      const arrived = this.takeFollowups(chatKey)
      if (arrived.length) {
        question = this.mergeQuestions(question, arrived.map((e) => e.question))
        run.cancelled = false
        continue
      }

      if (intent === "log_analysis") await this.reply(isPrivate, receiverId, msgId, this.o.logs.waitMessage(bn, imagePath))
      const h: HandlerInput = { question, context, imagePath, chatKey, sender }
      const result = this.scrub(intent, await this.dispatch(intent, h))
      const extra = this.takeFollowups(chatKey)
      if (extra.length) {
        question = this.mergeQuestions(question, extra.map((e) => e.question))
        run.cancelled = false
        continue
      }
      if (run.cancelled) {
        getTrajectory()?.noteOutcome("cancelled")
        log("消息", `任务已取消，不再回复: ${runId}`)
        return
      }
      this.o.integrity?.check()
      if (result.writeKb && !result.fromKb && !result.answer.includes("抱歉") && this.o.faq) {
        this.o.faq.writeKb(question, result.answer, sender)
      }
      this.o.integrity?.refresh()
      if (this.o.records) logQa(this.o.records, sender, question, result.answer, result.fromKb, chatKey)
      const replyText = this.formatReply(question, result.answer, intent)
      const sent = await this.reply(isPrivate, receiverId, msgId, replyText)
      getTrajectory()?.noteReply(replyText, { fromKb: result.fromKb, sent })
      log("消息", `处理完成: intent=${intent} q=${question.slice(0, 40)} a=${result.answer.slice(0, 200)}`)
      const more = this.takeFollowups(chatKey)
      if (more.length) {
        question = more.map((e) => e.question).filter((q) => q.trim()).join("\n")
        run.cancelled = false
        continue
      }
      return

      }
    } finally {
      if (this.runs.get(chatKey)?.runId === runId) this.runs.delete(chatKey)
    }
  }

  /** 内部路径根：出站过滤与私聊历史回放都要抹掉。 */
  private redactRoots(): string[] {
    return [this.d.baseDir, String(this.d.live("source_repo", "") || ""), String(this.d.live("pi_cwd", "") || "")].filter(Boolean)
  }

  /** 出站兜底：LLM 自由文本回复里不得带内部绝对路径、权限/策略拒绝细节；闲聊不得把自身定位成 WeITSM。 */
  private scrub(intent: string, r: HandlerResult): HandlerResult {
    if (!FILTERED_INTENTS.has(intent) || !r.answer) return r
    const s = sanitizeOutbound(r.answer, { roots: this.redactRoots() })
    const answer = s.changed ? s.text : r.answer
    const ident = scrubChitchatIdentity(intent, answer)
    if (s.changed) log("出站过滤", `已隐藏内部路径/权限细节: intent=${intent} len=${r.answer.length}→${s.text.length}`)
    if (ident.changed) log("出站过滤", "闲聊回复把自身定位成 WeITSM，已替换为人设兜底")
    if (!s.changed && !ident.changed) return r
    const writeKb = (s.changed && s.text === LEAK_FALLBACK) || ident.changed ? false : r.writeKb
    return { ...r, answer: ident.text, writeKb }
  }

  promptContext(chatKey: string, sender: string, quoted = "", runId = "", cur: { msgId?: string; text?: string } = {}): string {
    const parts: string[] = []
    // 私聊：带本人最近几轮对话（来源 records，按 dm_<人> 过滤，绝不跨人）。Pi 会话只在内存里，重启后靠它续上。
    const dm = recentDmHistory(this.o.records, chatKey, { excludeMsgId: cur.msgId, excludeText: cur.text, redactRoots: this.redactRoots() })
    if (dm) parts.push(dm)
    try {
      const [ok, groupText] = this.o.groupCtx.getForConv(chatKey, sender, { runId })
      if (ok && groupText) parts.push(this.o.groupCtx.instructionHeader(sender), groupText)
    } catch (e) {
      log("群上下文", `读取失败: ${String(e)}`)
    }
    if (quoted) parts.push(`【用户引用的消息】\n${quoted}\n【用户引用的消息结束】`)
    return parts.filter(Boolean).join("\n\n")
  }

  async dispatch(intent: string, h: HandlerInput): Promise<HandlerResult> {
    switch (intent) {
      case "help": return handleHelp(this.d)
      case "config": return handleConfig(this.d, h)
      case "session": return handleSession(this.d, h)
      case "chitchat": return handleChitchat(this.d, h)
      case "codehub": case "onebox": case "wiki": return handleSkill(this.d, intent, h)
      case "teamwork": return this.o.teamwork.handle(h)
      case "log_analysis": return this.o.logs.handle(h)
      case "autofix": return this.o.autofix.start(h).reply
      case "schedule": return this.o.schedule.handle(h)
      case "watch": return this.o.watcher.handle(h)
      default: return answerQuestion(this.d, h)
    }
  }
}
