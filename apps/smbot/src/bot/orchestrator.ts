/**
 * 消息编排（对拍 wsbot.handle_message / _on_raw_message / _flush_batch）。
 * 双轨：真实装配（恒注入 accessPolicy）走严格入站治理（classifyInbound 在 receive 前与
 * 处理/回信前双重复核）；测试助手显式 legacy opt-out（accessPolicy===undefined）保留旧流程。
 *
 * 严格轨顺序：classifyInbound（黑名单先行静默 → 可信工号 → 群门禁 → 可证 @/msgId → 策略关
 * → 角色放行）→ 防环/去重 → 取消/新任务 → 会话锁 + 获准会话记录 + 角色能力编排
 * （无 Agent 仅 FAQ；capabilities.schedule 统一裁定定时/监听；自定义角色有 Agent 走有约束对话，
 * 不得提权进 admin 分支；MR 自动触发/续跑/进度与非 @ 监听关闭）→ /推送 显式代发 → 意图路由
 * → handler → 统一回复（群引用/私聊直发；固定提示/拒绝走 Messenger.reply 固定原路）。
 */
import { randomUUID } from "node:crypto"
import { audit } from "../agent/audit.js"
import { decideInbound, classifyInbound, policyClosedText, aclOf, roleIn, type ClassifiedInbound, type PipelineContext } from "../chat/pipeline.js"
import { imageTextPart, parseImageFromContent, stripBotMention, type ParsedInbound } from "../chat/messaging.js"
import type { GroupContextBuffer } from "../chat/group-context.js"
import type { Messenger } from "../chat/sender.js"
import {
  DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT, personBlacklisted,
} from "../acl/index.js"
import { accessGrantFingerprint, accessRoleFor, authorizePush, type AccessPolicy, type AccessRole } from "../acl/access-policy.js"
import { normalizePersonId } from "../validators.js"
import { guestFaqAnswer, faqDirectAnswer } from "../features/faq.js"
import { teamPendingText, type Role } from "../acl/roles.js"
import { isPrivateChat, writableConvKey, normalizeId } from "../session/keys.js"
import { isCancelCommand, isResetCommand, resetAck, type SessionIdleTracker } from "../session/idle.js"
import { PendingQueue } from "../features/pending.js"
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
  /** 本回合的授权指纹（accessGrantFingerprint）：严格轨恒传入；指纹变化的消息不合入本回合、
   *  不取消本回合（legacy 轨不使用）。 */
  fingerprint?: string
}

/** /推送 代发计划（待确认项）。 */
interface PushPlan {
  recipient: string
  text: string
}

/** 一次获准会话的授权版本信息（政策指纹 + 生效时刻）。 */
interface Admission {
  /** accessGrantFingerprint（政策版本）：历史注入只认同一版本。 */
  fingerprint: string
  /** 当前指纹生效时刻（epoch 秒）：私聊历史只注入此后的记录；记录失败为 null（省略历史）。 */
  grantedAt: number
}

/** 非管理员（自定义角色）有 Agent 能力时可走的有约束意图集合；admin 分支外的能力默认拒绝。 */
const CONSTRAINED_INTENTS = new Set(["qa", "chitchat", "help", "session", "codehub", "onebox", "wiki", "log_analysis", "schedule", "watch"])

class Mutex {
  private tail = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn)
    this.tail = p.then(() => undefined, () => undefined)
    return p
  }
}

/** 严格轨合并批的入队授权快照：kind=入队时的分类，fingerprint=入队时的授权指纹。 */
interface BatchGrant {
  kind: "allow" | "policy_closed"
  fingerprint: string
}

export class Orchestrator {
  private batches = new Map<string, { msgs: ParsedInbound[]; timer: NodeJS.Timeout; grant?: BatchGrant }>()
  private recent = new Map<string, number>()
  private rounds = new Map<string, number>()
  private locks = new Map<string, Mutex>()
  readonly runs = new Map<string, RunInfo>()
  readonly inflight = new Set<Promise<void>>()
  /** 同一会话在生成回复时追加的消息，立刻入列并取消当前回复。 */
  private followups = new Map<string, { parsed: ParsedInbound; question: string }[]>()
  /** 显式聊天代发（/推送）的待确认队列：按 convKey（sender×来源）隔离，只有发起人可确认。 */
  private readonly pushPending = new PendingQueue<PushPlan>(
    () => Number(this.d.live("pending_ttl_sec", 300)) || 300,
    () => this.now(),
  )

  constructor(private readonly o: OrchestratorDeps) {}

  private get d(): CoreHandlerDeps {
    return this.o.core
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now() / 1000
  }

  // ── 入口 ──

  /** 当前授权指纹（严格轨）：policy=null 或算不出时为空串（按无版本处理，fail closed）。 */
  private grantFingerprintOf(policy: AccessPolicy | null, sender: string): string {
    return policy ? accessGrantFingerprint(policy, sender) ?? "" : ""
  }

  /** 严格轨合并批键：同 convKey 只有同一授权指纹的消息才合并（政策改版/换角色不混批）。 */
  private strictBatchKey(convKey: string, fingerprint: string): string {
    return fingerprint ? `${convKey}#${fingerprint.slice(0, 16)}` : convKey
  }

  /**
   * 网关推送（已 parseWsMessage）。真实装配（恒注入 accessPolicy: policy|null）先做严格入站
   * 判定：黑名单/不可信来源/群门禁未过/策略关的连合并缓冲都不进；未点名与 @全体（含混合）
   * 绝对不入任何群上下文、不带进下一轮。legacy opt-out（accessPolicy===undefined，仅测试助手）
   * 保留旧行为：角色认定 → 监听检查 → 合并缓冲。
   */
  receive(parsed: ParsedInbound): void {
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) {
      if (parsed.text) {
        const role = roleIn(ctx, parsed.sender)
        if (role !== "guest") this.o.watcher.check(parsed.groupId || "", parsed.sender || "", parsed.text)
      }
      this.batch(writableConvKey(parsed.groupId, parsed.sender) || parsed.sender, parsed)
      return
    }
    const policy = ctx.accessPolicy ?? null
    const cls = classifyInbound(parsed, ctx)
    if (!cls.batchable) return
    // 监听（watcher）：严格轨只对放行消息评估——未 @ 群消息不再触发监听（非 @ 监听关闭）。
    if (cls.kind === "allow" && parsed.text) {
      this.o.watcher.check(parsed.groupId || "", parsed.sender || "", parsed.text)
    }
    // 同一获准会话内，不同授权指纹（政策改版/换角色）分开合并批；批带入队授权快照，
    // 出队（flush）按快照复核换代旧事件即拒收。
    this.batch(
      this.strictBatchKey(cls.convKey, this.grantFingerprintOf(policy, parsed.sender)),
      parsed,
      { kind: cls.kind === "allow" ? "allow" : "policy_closed", fingerprint: this.grantFingerprintOf(policy, parsed.sender) },
    )
  }

  /** 按「场所+人」合并缓冲（3 秒）。严格轨只有 allow / policy_closed 消息可进入。 */
  private batch(key: string, parsed: ParsedInbound, grant?: BatchGrant): void {
    const cur = this.batches.get(key)
    if (cur) clearTimeout(cur.timer)
    const msgs = [...(cur?.msgs ?? []), parsed]
    const timer = setTimeout(() => this.flush(key), this.o.batchDebounceMs ?? 3000)
    this.batches.set(key, { msgs, timer, ...(grant || cur?.grant ? { grant: grant ?? cur?.grant } : {}) })
  }

  /**
   * 出队（flush）。严格轨批先按入队授权快照复核（换代/静默/名单外变动一律拒收旧事件，
   * 不建轨迹回合、不写任何缓冲或业务数据）：
   * - allow 批：当前复核必须仍为 allow 且指纹一致——换代（含降权成游客）即弃，绝不重算
   *   allow 后重新接纳旧消息；
   * - policy_closed 批：当前复核必须仍为 policy_closed——升格为获准会话一律弃；
   *   仍名单外则由 flush 层直发固定原路提示（不建回合、不写轨迹/群缓冲）。
   */
  flush(key: string): void {
    const b = this.batches.get(key)
    this.batches.delete(key)
    if (!b?.msgs.length) return
    const merged = Orchestrator.combine(b.msgs)
    const ctx = this.o.pipeline()
    if (b.grant && ctx.accessPolicy !== undefined) {
      const cls = classifyInbound(merged, ctx)
      if (cls.kind === "policy_closed") {
        // 名单外固定提示不能升格为会话：等待中获准（升格）或其它变动即弃。
        if (b.grant.kind !== "policy_closed") return
        const p = this.flushPolicyClosed(cls, merged, ctx)
          .finally(() => this.inflight.delete(p))
        this.inflight.add(p)
        return
      }
      // allow 批：换代（指纹变化）或复核不再获准 → 旧事件拒收（不重算 allow 重新接纳）。
      if (cls.kind !== "allow" || b.grant.kind !== "allow" || this.grantFingerprintOf(ctx.accessPolicy ?? null, merged.sender) !== b.grant.fingerprint) {
        return
      }
    }
    const p = this.safeHandle(merged, b.grant).finally(() => this.inflight.delete(p))
    this.inflight.add(p)
  }

  /** flush 层的名单外固定提示：固定原路直发（不建轨迹回合、不写群缓冲/业务数据；去重防刷，按完整 convKey）。 */
  private async flushPolicyClosed(cls: ClassifiedInbound, parsed: ParsedInbound, ctx: PipelineContext): Promise<void> {
    if (this.isDuplicate(parsed.sender, parsed.text, cls.convKey)) return
    await this.fixedReply(cls.isPrivate === true, cls.receiverId || "", parsed.msgId, policyClosedText(ctx.botDisplayName),
      () => this.replyAuthorized(parsed, undefined, "policy_closed")).catch(() => undefined)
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

  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  /** 轨迹种子：一条（合并后的）入站消息 = 一个回合。严格轨角色来自 AccessPolicy（admin/guest/其余 team）。 */
  private turnSeed(parsed: ParsedInbound): TurnSeed {
    const isPrivate = isPrivateChat(parsed.groupId)
    const sender = parsed.sender || ""
    const ctx = this.o.pipeline()
    let role: Role
    if (ctx.accessPolicy === undefined) role = roleIn(ctx, sender)
    else {
      const access = accessRoleFor(ctx.accessPolicy ?? null, sender)
      role = !access ? "guest" : access.id === "admin" ? "admin" : access.id === "guest" ? "guest" : "team"
    }
    return {
      convKey: writableConvKey(parsed.groupId, sender) || sender,
      person: sender,
      groupId: isPrivate ? undefined : parsed.groupId,
      role,
      isPrivate,
      inbound: { text: parsed.text, quoted: parsed.quoted_content || undefined, msgId: parsed.msgId || undefined },
    }
  }

  /**
   * 错误回执基准（严格轨）：来自本轮接受的授权——出队 batchGrant 优先；直调则在开始时
   * 按当时策略快照。绝不在捕获异常时按新授权重定基准：班次（授权换代）变了即零帧。
   */
  private errorReceiptBaseline(parsed: ParsedInbound, batchGrant?: BatchGrant): { kind: "allow" | "policy_closed"; fingerprint: string } | null {
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) return null
    if (batchGrant) return { kind: batchGrant.kind, fingerprint: batchGrant.fingerprint }
    const cls = classifyInbound(parsed, ctx)
    if (cls.kind !== "allow" && cls.kind !== "policy_closed") return null
    return {
      kind: cls.kind,
      fingerprint: cls.kind === "allow" ? this.grantFingerprintOf(ctx.accessPolicy ?? null, parsed.sender) : "",
    }
  }

  async safeHandle(parsed: ParsedInbound, batchGrant?: BatchGrant): Promise<void> {
    const traj = getTrajectory()
    const self = String(this.o.pipeline().selfSender || "").toLowerCase()
    const baseline = this.errorReceiptBaseline(parsed, batchGrant)
    const run = async (): Promise<void> => {
      try {
        await this.handle(parsed, batchGrant)
      } catch (e) {
        const err = e as Error
        // 轨迹：本回合记异常（细节只进日志/轨迹），严格轨不再向外回执底层异常。
        traj?.noteError(`${err.name}: ${err.message}`)
        traj?.noteOutcome("failed")
        log("消息处理异常", `${err.name}: ${err.message}\n${err.stack ?? ""}`)
        const isPrivate = isPrivateChat(parsed.groupId)
        const target = isPrivate ? parsed.sender : parsed.groupId
        if (target) {
          const ctx = this.o.pipeline()
          if (ctx.accessPolicy === undefined) {
            // legacy 轨：保持原错误回执（文案与 userReply 均冻结）。
            await this.d.messenger.userReply(isPrivate, target, parsed.msgId,
              `🤖【${botName(this.d)}】处理这条消息时出错：${err.name}: ${err.message}\n请稍后重试；若持续出现，请把这条错误发给管理员 ${adminAcct(this.d)}。`).catch(() => undefined)
            return
          }
          // 严格轨：不走裸 userReply；仅按本轮接受的授权基准回固定原路提示且不泄漏底层异常；
          // 基准缺失（开始时即静默类）或授权换代（班次变了）一律零帧（fail closed）。
          if (!baseline) return
          await this.fixedReply(isPrivate, target, parsed.msgId,
            `🤖【${botName(this.d)}】处理这条消息时出错，请稍后重试；若持续出现，请联系管理员。`,
            () => this.replyAuthorized(parsed, baseline.fingerprint, baseline.kind)).catch(() => undefined)
        }
      }
    }
    // 自身回显单独成回合会把机器人回复当提问，直接跳过；未启用轨迹时零开销。
    const isSelf = Boolean(self) && String(parsed.sender || "").toLowerCase() === self
    if (!traj || isSelf) return run()
    return traj.withTurn(this.turnSeed(parsed), run)
  }

  private isDuplicate(sender: string, text: string, convKey?: string): boolean {
    // 严格轨传 convKey：去重按完整「场所+人」会话键——同人同文本跨群/私聊不互相去重；
    // 旧轨不传 convKey，保留原「人+文本」全局键行为。
    const k = convKey ? `${convKey}:${text.slice(0, 100)}` : `${sender}:${text.slice(0, 100)}`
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

  cancelRun(convKey: string, requester: string, arg = "", adminOverride?: boolean): string {
    // 严格轨传 access.id==="admin" 的显式判定；legacy 轨沿用 isAdmin（旧名单语义）。
    const admin = adminOverride ?? isAdmin(this.d, requester)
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

  private reply(isPrivate: boolean, receiverId: string, msgId: string, text: string, guard?: () => boolean): Promise<boolean> {
    // 普通回信：带 guard（严格轨）走固定原路（同通道，每个分片发送前同步复核最终授权）；
    // 未就绪即不发送（fail closed，绝不无守卫回退 userReply 群发）；无 guard（legacy）保持 userReply 原行为。
    if (guard) {
      const m = this.d.messenger as Messenger & {
        reply?: (isPrivate: boolean, receiverId: string, msgId: string, text: string, guard?: () => boolean) => Promise<boolean>
      }
      if (typeof m.reply === "function") return m.reply(isPrivate, receiverId, msgId, text, guard)
      log("发送", "普通回信守卫要求 Messenger.reply，未就绪即不发送（fail closed）")
      return Promise.resolve(false)
    }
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

  /** 入站分流：真实装配（恒注入 accessPolicy）走严格轨；仅测试助手的显式 legacy opt-out 走旧轨。 */
  async handle(parsed: ParsedInbound, batchGrant?: BatchGrant): Promise<void> {
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) return this.handleLegacy(parsed, ctx)
    return this.handleStrict(parsed, ctx, ctx.accessPolicy ?? null, batchGrant)
  }

  /**
   * 严格轨（入站治理）：classifyInbound 在 receive 前已判过一次，这里合并后整条复核（处理/回信前），
   * 群门禁、黑名单与本轮 msgId 一律以复核结果为准；等待/处理期间撤权则不回旧回复。
   */
  private async handleStrict(parsed: ParsedInbound, ctx: PipelineContext, policy: AccessPolicy | null, batchGrant?: BatchGrant): Promise<void> {
    const traj = getTrajectory()
    const cls = classifyInbound(parsed, ctx)
    if (cls.kind === "skip_self") return
    if (cls.kind === "silent") {
      traj?.noteOutcome("silent")
      return
    }
    const { sender, groupId, text, msgId } = parsed
    const isPrivate = cls.isPrivate === true
    const convKey = cls.convKey
    const receiverId = cls.receiverId || ""

    // 空策略关：有效策略但此人无角色 → 只对合法 DM / 已验证群回固定提示（走固定原路，不写业务数据）。
    // 来自合并批的事件已在 flush 层直发并核对授权快照（防升格），此处仅兜底直调路径。
    if (cls.kind === "policy_closed") {
      if (batchGrant && batchGrant.kind !== "policy_closed") return
      traj?.noteOutcome("denied")
      if (this.isDuplicate(sender, text, convKey)) return
      await this.fixedReply(isPrivate, receiverId, msgId, policyClosedText(ctx.botDisplayName),
        () => this.replyAuthorized(parsed, undefined, "policy_closed"))
      return
    }

    const fingerprint = this.grantFingerprintOf(policy, sender)
    // 出队复核（纵深防御）：来自合并批的旧事件若等待期间授权换代（指纹变化），一律拒收——
    // 不只重算 allow 就重新接纳旧消息；名单外批也不得升格为获准会话。
    if (batchGrant && (batchGrant.kind !== "allow" || !fingerprint || batchGrant.fingerprint !== fingerprint)) {
      traj?.noteOutcome("denied")
      return
    }

    // 防环计数：公共账号连续轮次 +1，真人发言清零
    const selfLow = (ctx.selfSender || "").toLowerCase()
    const isPublic = sender.toLowerCase().startsWith("p_") && sender.toLowerCase() !== selfLow
    const maxRounds = ctx.publicSenderMaxRounds ?? 5
    const rounds = this.rounds.get(convKey) ?? 0
    this.rounds.set(convKey, isPublic ? rounds + 1 : 0)
    if (isPublic && rounds + 1 > maxRounds) {
      traj?.noteOutcome("loop_guard")
      log("防死循环", `公共账号 ${sender} 在 ${convKey} 超过上限，本轮不再应答`)
      return
    }
    if (this.isDuplicate(sender, text, convKey)) {
      traj?.noteOutcome("duplicate")
      log("消息", `重复消息跳过: ${sender} → ${text.slice(0, 50)}`)
      return
    }
    if (cls.buffer) this.o.groupCtx.append(cls.buffer.groupId, cls.buffer.userId, cls.buffer.displayName, cls.buffer.text)
    const bn = botName(this.d)
    const question = cls.question ?? ""
    const replyGuard = () => this.replyAuthorized(parsed, fingerprint, "allow")
    if (isCancelCommand(question)) {
      traj?.noteOutcome("cancelled")
      await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}】${this.cancelRun(convKey, sender, question.split(/\s+/, 2)[1] ?? "", cls.access?.id === "admin")}`, replyGuard)
      return
    }
    if (isResetCommand(question)) {
      traj?.noteOutcome("reset")
      this.dropChat(convKey)
      this.o.idle.clear(convKey)
      await this.reply(isPrivate, receiverId, msgId, resetAck(bn), replyGuard)
      return
    }

    // 获准会话记录（含指纹/epoch）：随聊天记录一并落盘，供注入侧按当前指纹精确过滤。
    const admission = this.admitSession(cls, parsed, policy, fingerprint)
    const stamp = fingerprint ? { fingerprint, epoch: admission?.grantedAt ?? 0 } : undefined
    if (this.o.records) logMsg(this.o.records, sender, text, msgId, convKey, parsed.quoted_content, undefined, stamp)
    if (this.runs.has(convKey)) {
      const active = this.runs.get(convKey)
      // 同 convKey 排队/合并须同一授予指纹：指纹变化（政策改版/换角色）不合入在跑回合、
      // 不取消在跑回复；重新入合并批（带本事件自己的授权快照），出队时按快照复核。
      if (active?.fingerprint && fingerprint && active.fingerprint !== fingerprint) {
        this.batch(this.strictBatchKey(convKey, fingerprint), parsed, { kind: "allow", fingerprint })
        return
      }
      const list = this.followups.get(convKey) ?? []
      list.push({ parsed, question })
      this.followups.set(convKey, list)
      const run = this.runs.get(convKey)
      if (run) run.cancelled = true
      traj?.noteOutcome("queued")
      await this.d.messenger.emoji(receiverId, msgId).catch(() => undefined)
      return
    }
    await this.lock(convKey).run(() => this.handleLockedStrict(parsed, cls, admission, ctx, policy, fingerprint))
  }

  /** legacy 轨（对拍 wsbot.handle_message）：仅测试助手显式 opt-out 时可达，行为冻结保持旧单测对拍。 */
  private async handleLegacy(parsed: ParsedInbound, ctx: PipelineContext): Promise<void> {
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
    await this.lock(convKey).run(() => this.handleLockedLegacy(parsed, r.question, r.receiverId, isPrivate, convKey, r.role))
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

  // ── 严格轨（入站治理）────────────────────────────────────────────────

  /**
   * 获准会话记录（approved_sessions / inbound_sources 独立表，不动 Agent session_map）：
   * 记录当前授权指纹；首次获准 / 政策改版 / 换角色即视为新认证会话（granted_at 重置）。
   * 记录失败按 null 返回：不注入任何历史（fail closed），绝不因记录失败放行旧历史。
   */
  private admitSession(
    cls: ClassifiedInbound, parsed: ParsedInbound, policy: AccessPolicy | null, fingerprint: string,
  ): Admission | null {
    const isPrivate = cls.isPrivate === true
    const person = normalizePersonId(parsed.sender) ?? ""
    const groupId = isPrivate ? "" : String(parsed.groupId || "")
    const source = isPrivate ? "dm" : "group"
    try {
      const rec = this.d.store.upsertApprovedSession(cls.convKey, {
        person, groupId, roleId: cls.access?.id ?? "", source, fingerprint,
      })
      this.d.store.recordInboundSource(cls.convKey, person, groupId, source)
      return { fingerprint: rec.row.fingerprint, grantedAt: rec.row.grantedAt }
    } catch (e) {
      log("入站治理", `获准会话记录失败（历史按 fail closed 省略）: ${String(e)}`)
      return null
    }
  }

  /**
   * 固定原路回复（固定提示/固定拒绝）：只走投递团队的 Messenger.reply（不进轨迹/群缓冲）；
   *  未落地即不发送（fail closed），绝不回退 userReply/sendText 群发。
   *  guard：每个分片发送前的最终授权复核（分片等待期内撤权即中止后续分片）。
   */
  private async fixedReply(isPrivate: boolean, receiverId: string, msgId: string, text: string, guard?: () => boolean): Promise<boolean> {
    if (!receiverId) return false
    const m = this.d.messenger as Messenger & {
      reply?: (isPrivate: boolean, receiverId: string, msgId: string, text: string, guard?: () => boolean) => Promise<boolean>
    }
    if (typeof m.reply === "function") return m.reply(isPrivate, receiverId, msgId, text, guard)
    log("发送", "固定原路 Messenger.reply 未就绪，本次固定提示不发送（fail closed）")
    return false
  }

  /** 无 Agent 能力（含内置 guest）的固定提示：仅 FAQ 问答。 */
  private noAgentText(botName_: string, roleName: string): string {
    return `🤖【${botName_}】当前角色「${roleName}」未开通智能问答（Agent）能力，仅支持已发布 FAQ 范围内的问答。`
  }

  /** 非管理员自定义角色的能力拒绝提示。 */
  private capabilityDeniedText(intent: string, access: { id: string; role: AccessRole }): string {
    const bn = botName(this.d)
    const name = access.role.name || access.id
    if (intent === "schedule" || intent === "watch") {
      return `🤖【${bn}】当前角色「${name}」未开通定时/监听能力，如需开通请联系管理员调整角色权限。`
    }
    return `🤖【${bn}】当前角色「${name}」未开放这项能力（当前支持：问答/FAQ/已发布技能查询${access.role.capabilities.schedule ? "/定时" : ""}）。`
  }

  /** /推送 授权拒绝原因 → 固定提示（不泄漏策略内部细节）。 */
  private pushDenyText(reason: string, recipient: string): string {
    const bn = botName(this.d)
    if (reason === "recipient_not_allowed") return `🤖【${bn}·推送】收件人 ${recipient} 不在生效人员名单内，无法推送。`
    if (reason === "recipient_out_of_scope") return `🤖【${bn}·推送】收件人 ${recipient} 不在你的可推送范围内（仅可推给自己，或角色名单指定的对象）。`
    if (reason === "policy_disabled") return `🤖【${bn}·推送】当前未启用权限策略，无法代发。`
    return `🤖【${bn}·推送】当前角色未开通即时推送能力。`
  }

  /** 暂存与发送点两处都按 authorizePush 复核（immediate）。 */
  private authorizeStrictPush(policy: AccessPolicy | null, actor: string, recipient: string) {
    if (!policy) return { ok: false as const, reason: "policy_disabled" }
    return authorizePush(policy, actor, "immediate", recipient)
  }

  /**
   * 显式聊天代发：/推送 <工号> <内容>、/确认推送、/取消推送。
   * 只在入站原文上匹配（模型文本绝不触发）；待确认按 convKey（sender×来源）隔离，
   * 预览展示目标与内容；/确认推送 在发送点再复核授权。返回 true 表示本条已被代发流程消费。
   */
  private async handlePushCommands(
    policy: AccessPolicy | null, access: { id: string; role: AccessRole }, parsed: ParsedInbound,
    cls: ClassifiedInbound, run: RunInfo,
  ): Promise<boolean> {
    const q = (cls.question ?? "").trim()
    if (!q.startsWith("/")) return false
    // await（emoji 等）之后进入代发分支：先按指纹复核（撤权后不再进入代发流程）。
    if (!this.grantFresh(parsed.sender, run.fingerprint)) {
      getTrajectory()?.noteOutcome("denied")
      return true
    }
    const bn = botName(this.d)
    const isPrivate = cls.isPrivate === true
    const receiverId = cls.receiverId || ""
    const msgId = parsed.msgId
    const sender = parsed.sender
    const replyGuard = () => this.replyAuthorized(parsed, run.fingerprint, "allow")

    const m = q.match(/^\/推送\s+(\S+)\s+([\s\S]+)$/u)
    if (m) {
      const rawRecipient = m[1] ?? ""
      const content = (m[2] ?? "").trim()
      const recipient = normalizePersonId(rawRecipient)
      if (!recipient) {
        await this.fixedReply(isPrivate, receiverId, msgId, `🤖【${bn}·推送】收件人工号无效：${rawRecipient}（须为完整工号）。`, replyGuard)
        return true
      }
      const decision = this.authorizeStrictPush(policy, sender, recipient)
      if (!decision.ok) {
        await this.fixedReply(isPrivate, receiverId, msgId, this.pushDenyText(decision.reason, recipient), replyGuard)
        return true
      }
      this.pushPending.stash(cls.convKey, { plan: { recipient, text: content }, sender })
      await this.reply(isPrivate, receiverId, msgId,
        `🤖【${bn}·推送】请确认代发给 ${recipient}：\n\n${clip(content, 600)}\n\n回复 /确认推送 发送，/取消推送 取消（5 分钟内有效）。`, replyGuard)
      return true
    }
    // 中文命令不能用 \b（JS 的 \b 以 \w 为界，对汉字无效）：用 (?![A-Za-z0-9_]) 断言命令词结束。
    if (/^\/确认推送(?![A-Za-z0-9_])/u.test(q)) {
      const item = this.pushPending.pop(cls.convKey, sender)
      if (!item) {
        await this.fixedReply(isPrivate, receiverId, msgId, `🤖【${bn}·推送】当前没有待确认的推送（待确认有效期 5 分钟），请先用 /推送 <工号> <内容>。`, replyGuard)
        return true
      }
      // 发送点复核：等待期间撤权则不发送（pop 已消费待确认项，需重新发起）。
      const decision = this.authorizeStrictPush(policy, sender, item.plan.recipient)
      if (!decision.ok) {
        await this.fixedReply(isPrivate, receiverId, msgId, this.pushDenyText(decision.reason, item.plan.recipient), replyGuard)
        return true
      }
      await this.reply(isPrivate, receiverId, msgId, await this.pushViaMessenger(item.plan, sender), replyGuard)
      return true
    }
    if (/^\/取消推送(?![A-Za-z0-9_])/u.test(q)) {
      this.pushPending.pop(cls.convKey, sender)
      await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·推送】已取消，未发送。`, replyGuard)
      return true
    }
    return false
  }

  /** 投递团队的 Messenger.push（{ok, outcomes:[{recipient,ok,reason?}]}）；未落地时拒绝，绝不退化为普通回复群发。 */
  private async pushViaMessenger(plan: PushPlan, actor: string): Promise<string> {
    const bn = botName(this.d)
    const push = (this.d.messenger as {
      push?: (text: string, recipient: string, actor: string, kind: "immediate" | "scheduled") => Promise<{
        ok: boolean
        outcomes?: Array<{ recipient: string; ok: boolean; reason?: string }>
      }>
    }).push
    if (typeof push !== "function") {
      return `🤖【${bn}·推送】推送通道尚未就绪（未启用），本次未发送。`
    }
    try {
      const r = await push.call(this.d.messenger, plan.text, plan.recipient, actor, "immediate")
      if (r && r.ok) return `🤖【${bn}·推送】✅ 已推送给 ${plan.recipient}。`
      const outcomes = Array.isArray(r?.outcomes) ? r!.outcomes : []
      const detail = outcomes
        .map((o) => `${o.recipient}: ${o.ok ? "成功" : `失败（${o.reason ?? "未知原因"}）`}`)
        .join("；")
      return `🤖【${bn}·推送】❌ 推送未完成${detail ? `：${detail}` : "（未知原因）"}。`
    } catch (e) {
      return `🤖【${bn}·推送】❌ 推送失败：${(e as Error).message}。`
    }
  }

  /**
   * 敏感分支/发送前的授权指纹复核（每个 await 之后都按当前策略重算）：等待或处理期间
   * 政策改版、换角色、降权成游客（仍是 allow）都视为撤权——已撤权回合的后续回复立即停止。
   * 指纹缺失（策略关/算不出/无基准）一律按已撤权处理（fail closed）。
   */
  private grantFresh(sender: string, expectedFingerprint: string | undefined): boolean {
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) return true
    if (!expectedFingerprint) return false
    const now = this.grantFingerprintOf(ctx.accessPolicy ?? null, sender)
    return Boolean(now) && now === expectedFingerprint
  }

  /**
   * 回信/逐片最终授权复核（严格轨）：按当前策略重新入站复核 + 授权指纹比对。
   * - allow 回信：复核仍为 allow 且指纹一致（群额外限制变化=群门禁复核收紧，同样默认拒）；
   * - policy_closed 固定提示：复核仍为 policy_closed（转静默/拉黑/群限制收紧即停发）。
   */
  private replyAuthorized(parsed: ParsedInbound, expectedFingerprint: string | undefined, expectedKind: "allow" | "policy_closed"): boolean {
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) return true
    const cls = classifyInbound(parsed, ctx)
    if (cls.kind !== expectedKind) return false
    if (expectedKind === "allow") return this.grantFresh(parsed.sender, expectedFingerprint)
    return true
  }

  /** 出队的追加消息逐条复核（等待期间群额外限制/授权变化后默认拒）：只保留仍获准的。 */
  private takeValidFollowups(chatKey: string, run: RunInfo): Array<{ parsed: ParsedInbound; question: string }> {
    return this.takeFollowups(chatKey).filter((e) => this.replyAuthorized(e.parsed, run.fingerprint, "allow"))
  }

  /** 无 Agent 能力角色（含 guest）的 FAQ-only 流程：FAQ 命中直引，未命中回固定提示。 */
  private async handleFaqOnly(
    cls: ClassifiedInbound, parsed: ParsedInbound, run: RunInfo,
  ): Promise<void> {
    const bn = botName(this.d)
    const isPrivate = cls.isPrivate === true
    const receiverId = cls.receiverId || ""
    let q = cls.question ?? ""
    // 回复锚点：在跑回合追加消息后，回复锚定追加批（合法来源）的最后一个原消息 ID。
    let anchorMsgId = parsed.msgId
    while (true) {
      const hit = faqDirectAnswer(this.o.faq, q)
      const answer = cls.access?.id === "guest"
        ? guestFaqAnswer(this.o.faq, bn, q)
        : hit ?? this.noAgentText(bn, cls.access?.role.name ?? "")
      if (run.cancelled) {
        getTrajectory()?.noteOutcome("cancelled")
        return
      }
      // 回信前复核（兼作逐片 guard）：等待/处理期间撤权（指纹变化，含降权成游客）不再回旧回复。
      const replyGuard = () => this.replyAuthorized(parsed, run.fingerprint, "allow")
      if (!replyGuard()) {
        getTrajectory()?.noteOutcome("denied")
        return
      }
      getTrajectory()?.noteIntent("role_gated")
      const replyText = this.formatReply(q, clip(answer, maxReplyLen(this.d)), "qa")
      const sent = await this.reply(isPrivate, receiverId, anchorMsgId, replyText, replyGuard)
      getTrajectory()?.noteReply(replyText, { fromKb: hit !== null, sent })
      log("消息", `处理完成: role=${cls.access?.id ?? "?"} q=${q.slice(0, 40)} a=${answer.slice(0, 120)}`)
      const more = this.takeValidFollowups(cls.convKey, run)
      if (!more.length) return
      q = more.map((e) => e.question).filter((x) => x.trim()).join("\n")
      const lastMore = more[more.length - 1]?.parsed.msgId
      if (lastMore) anchorMsgId = lastMore
      run.cancelled = false
    }
  }

  /** 非管理员（自定义角色）意图约束：admin 分支外默认拒绝，定时/监听按 capabilities.schedule。 */
  private constrainedDenial(admin: boolean, access: { id: string; role: AccessRole }, intent: string): string | null {
    if (admin) return null
    if (!access.role.capabilities.agent) return this.noAgentText(botName(this.d), access.role.name || access.id)
    if (intent === "schedule" || intent === "watch") {
      return access.role.capabilities.schedule ? null : this.capabilityDeniedText(intent, access)
    }
    return CONSTRAINED_INTENTS.has(intent) ? null : this.capabilityDeniedText(intent, access)
  }

  /**
   * 严格轨实际执行（会话锁内）：
   * /推送 显式代发（任何获准角色，authorizePush 裁定）→ 无 Agent 仅 FAQ →
   * admin 分支仅 roleId=admin（MR 自动触发/续跑/进度在严格轨关闭）→ 定时/监听批复按
   * capabilities.schedule → 意图路由（非管理员受约束意图集合）→ 出站过滤 → 回信前复核。
   */
  private async handleLockedStrict(
    parsed: ParsedInbound, cls: ClassifiedInbound, admission: Admission | null, ctx: PipelineContext, policy: AccessPolicy | null,
    fingerprint: string,
  ): Promise<void> {
    if (!this.replyAuthorized(parsed, fingerprint, "allow")) {
      getTrajectory()?.noteOutcome("denied")
      return
    }
    const { sender, text, msgId } = parsed
    const isPrivate = cls.isPrivate === true
    const chatKey = cls.convKey
    const receiverId = cls.receiverId || ""
    const access = cls.access!
    const runId = randomUUID().replaceAll("-", "").slice(0, 12)
    const run: RunInfo = { runId, requester: sender, cancelled: false, fingerprint }
    this.runs.set(chatKey, run)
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
      // 会话锁等待与首次表情回执（两处异步等待）返回后：按同一授权 + 群门禁整条复核——
      // 变化（含降权/群限制收紧）即止，不进下方审阅/意图路径（仅严格轨）。
      if (!this.replyAuthorized(parsed, run.fingerprint, "allow")) {
        getTrajectory()?.noteOutcome("denied")
        return
      }
      const bn = botName(this.d)

      // 显式聊天代发（先于 FAQ/意图路由；模型文本不会到这里）
      if (await this.handlePushCommands(policy, access, parsed, cls, run)) return

      // 无 Agent 能力（含内置 guest）：仅 FAQ，不拉起模型
      if (!access.role.capabilities.agent) {
        await this.handleFaqOnly(cls, parsed, run)
        return
      }

      const admin = access.id === "admin"

      // 管理员专属分支（自定义角色不得提权进入；MR 自动触发/续跑/进度汇总在严格轨整体关闭）
      if (admin && isPrivate && this.o.faq) {
        const queue = this.o.faq.loadReviewQueue()
        if (queue.length && parseReviewReply(text, queue)[0] !== null) {
          const result = this.o.faq.applyReviewReply(text)
          await this.fixedReply(true, sender, msgId, result,
            () => this.replyAuthorized(parsed, run.fingerprint, "allow"))
          this.o.integrity?.refresh()
          log("审核", `管理员批复已处理: ${text.slice(0, 60)}`)
          return
        }
      }

      // 问题文本（附件消息保留命令前缀与说明文字）
      let question: string
      if (text.includes("/:um_begin")) {
        const i = text.indexOf("/:um_begin")
        question = `${stripBotMention(text.slice(0, i), ctx.mentionNames).trim()} ${stripBotMention(imageTextPart(text), ctx.mentionNames).trim()}`.trim()
      } else question = cls.question ?? ""
      if (!question) {
        if (text.includes("/:um_begin") && text.includes("|Img|")) question = "请分析这张图片"
        else if (text.includes("/:um_begin") && text.includes("|File|")) {
          const fname = parseImageFromContent(text)[2]
          question = fname ? `请分析这个文件：${fname}` : "请分析这个文件"
        }
      }

      // 定时/监听待确认批复（只认发起人）：创建统一按 capabilities.schedule 裁定（调度侧还会二次复核）
      const verdict = pendingVerdict(question)
      const schOwner = this.o.schedule.pending.owner(chatKey)
      const watchOwner = this.o.watcher.pending.owner(chatKey)
      const replyGuard = () => this.replyAuthorized(parsed, run.fingerprint, "allow")
      // 回复锚点：在跑回合追加消息后，真正回复锚定追加批（合法来源）的最后一个原消息 ID，而非旧回合锚点。
      let anchorMsgId = msgId
      if (verdict) {
        if (!access.role.capabilities.schedule) {
          getTrajectory()?.noteOutcome("denied")
          await this.fixedReply(isPrivate, receiverId, msgId, this.capabilityDeniedText("schedule", access), replyGuard)
          return
        }
        // 创建（敏感分支）前的指纹复核：等待/处理期间撤权（含降权）不再创建任务。
        if (!this.grantFresh(sender, run.fingerprint)) {
          getTrajectory()?.noteOutcome("denied")
          return
        }
        if (schOwner && schOwner !== sender) {
          await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·定时】这条待确认任务由 ${schOwner} 发起，只有发起人可以确认/修改/取消。`, replyGuard)
          return
        }
        if (!schOwner && !watchOwner) {
          await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·定时/监听】当前没有待确认的任务或规则（待确认有效期 5 分钟）。请重新发送创建命令。`, replyGuard)
          return
        }
        if (schOwner === sender) {
          const out = await this.o.schedule.handleVerdict(chatKey, sender, verdict, stripModifyPrefix(question))
          if (out) {
            await this.reply(isPrivate, receiverId, msgId, out, replyGuard)
            return
          }
        } else if (watchOwner && watchOwner !== sender) {
          await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}·监听】这条待确认规则由 ${watchOwner} 发起，只有发起人可以确认/修改/取消。`, replyGuard)
          return
        } else if (watchOwner === sender) {
          const out = await this.o.watcher.handleVerdict(chatKey, sender, verdict, stripModifyPrefix(question))
          if (out) {
            await this.reply(isPrivate, receiverId, msgId, out, replyGuard)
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
          if (!question || ctx.mentionNames.every((n) => question.includes(n))) question = "请分析这张图片"
        }
      }

      const rules = this.compiledRules()
      const cmd = matchCommand(question, rules)
      const groupCtxText = () => this.promptContext(chatKey, sender, parsed.quoted_content, runId, { msgId, text: question }, admission)

      // /teamwork 切换（非管理员拒绝）
      if (cmd === "teamwork") {
        const deny = this.constrainedDenial(admin, access, "teamwork")
        if (deny) {
          getTrajectory()?.noteOutcome("denied")
          await this.fixedReply(isPrivate, receiverId, msgId, deny, replyGuard)
          return
        }
        const t = this.o.teamwork.toggle(chatKey, question)
        await this.reply(isPrivate, receiverId, msgId, t.reply, replyGuard)
        if (t.task) {
          const res = await this.o.teamwork.handle({ question: t.task, context: groupCtxText(), imagePath, chatKey, sender })
          // 团队协作任务执行含 await：回信前按指纹复核，撤权即止。
          if (!run.cancelled && this.grantFresh(sender, run.fingerprint)) {
            await this.reply(isPrivate, receiverId, msgId, this.formatReply(question, res.answer, "teamwork"), replyGuard)
          }
        }
        return
      }

      // 日志分析两步：命令先到存住；文件后到合并
      if (cmd === "log_analysis" && !imagePath) {
        this.o.logs.rememberCommand(chatKey, question)
        await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}】请发送日志压缩包（zip）或截图，我将为您分析。`, replyGuard)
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
      // 意图能力约束（非管理员）：admin 分支外默认拒绝；定时/监听按 capabilities.schedule
      const deny = this.constrainedDenial(admin, access, intent)
      if (deny) {
        getTrajectory()?.noteOutcome("denied")
        await this.fixedReply(isPrivate, receiverId, msgId, deny, replyGuard)
        return
      }
      const arrived = this.takeValidFollowups(chatKey, run)
      if (arrived.length) {
        question = this.mergeQuestions(question, arrived.map((e) => e.question))
        const lastArrived = arrived[arrived.length - 1]?.parsed.msgId
        if (lastArrived) anchorMsgId = lastArrived
        run.cancelled = false
        continue
      }

      if (intent === "log_analysis") await this.reply(isPrivate, receiverId, anchorMsgId, this.o.logs.waitMessage(bn, imagePath), replyGuard)
      const h: HandlerInput = { question, context, imagePath, chatKey, sender }
      // 敏感分支（agent/工具调用）前的指纹复核：路由等 await 之后撤权（含降权）即止，不进 handler。
      if (!this.grantFresh(sender, run.fingerprint)) {
        getTrajectory()?.noteOutcome("denied")
        return
      }
      const result = this.scrub(intent, await this.dispatch(intent, h))
      const extra = this.takeValidFollowups(chatKey, run)
      if (extra.length) {
        question = this.mergeQuestions(question, extra.map((e) => e.question))
        const lastExtra = extra[extra.length - 1]?.parsed.msgId
        if (lastExtra) anchorMsgId = lastExtra
        run.cancelled = false
        continue
      }
      if (run.cancelled) {
        getTrajectory()?.noteOutcome("cancelled")
        log("消息", `任务已取消，不再回复: ${runId}`)
        return
      }
      // 回信前复核（兼作逐片 guard）：等待/处理期间撤权（指纹变化，含降权成游客仍是 allow）
      // 或群额外限制收紧，都不回旧回复。
      if (!replyGuard()) {
        getTrajectory()?.noteOutcome("denied")
        return
      }
      this.o.integrity?.check()
      if (result.writeKb && !result.fromKb && !result.answer.includes("抱歉") && this.o.faq) {
        this.o.faq.writeKb(question, result.answer, sender)
      }
      this.o.integrity?.refresh()
      if (this.o.records) logQa(this.o.records, sender, question, result.answer, result.fromKb, chatKey, undefined,
        run.fingerprint ? { fingerprint: run.fingerprint, epoch: admission?.grantedAt ?? 0 } : undefined)
      const replyText = this.formatReply(question, result.answer, intent)
      const sent = await this.reply(isPrivate, receiverId, anchorMsgId, replyText, replyGuard)
      getTrajectory()?.noteReply(replyText, { fromKb: result.fromKb, sent })
      log("消息", `处理完成: intent=${intent} q=${question.slice(0, 40)} a=${result.answer.slice(0, 200)}`)
      const more = this.takeValidFollowups(chatKey, run)
      if (more.length) {
        question = more.map((e) => e.question).filter((q) => q.trim()).join("\n")
        const lastMore = more[more.length - 1]?.parsed.msgId
        if (lastMore) anchorMsgId = lastMore
        run.cancelled = false
        continue
      }
      return

      }
    } finally {
      if (this.runs.get(chatKey)?.runId === runId) this.runs.delete(chatKey)
    }
  }

  private async handleLockedLegacy(parsed: ParsedInbound, q0: string, receiverId: string, isPrivate: boolean, chatKey: string, role?: Role): Promise<void> {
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

  /**
   * 提示上下文。legacy（admission===undefined，显式 opt-out）保持原行为。
   * 严格轨（admission 传入时）：
   * - 私聊历史只注入当前授权指纹（granted_at）之后的记录——未经同策略版本过滤的旧历史绝不注入；
   * - 群回合不读共享群缓冲（不串到别的工号/权限），无可靠记录就省略群历史；
   * - admission===null（获准记录失败）按无版本处置：全部历史省略（fail closed）。
   */
  promptContext(
    chatKey: string, sender: string, quoted = "", runId = "", cur: { msgId?: string; text?: string } = {},
    admission?: Admission | null,
  ): string {
    const parts: string[] = []
    if (admission === undefined) {
      // 私聊：带本人最近几轮对话（来源 records，按 dm_<人> 过滤，绝不跨人）。Pi 会话只在内存里，重启后靠它续上。
      const dm = recentDmHistory(this.o.records, chatKey, { excludeMsgId: cur.msgId, excludeText: cur.text, redactRoots: this.redactRoots() })
      if (dm) parts.push(dm)
      try {
        const [ok, groupText] = this.o.groupCtx.getForConv(chatKey, sender, { runId })
        if (ok && groupText) parts.push(this.o.groupCtx.instructionHeader(sender), groupText)
      } catch (e) {
        log("群上下文", `读取失败: ${String(e)}`)
      }
    } else if (admission !== null && admission.fingerprint) {
      const dm = recentDmHistory(this.o.records, chatKey, {
        excludeMsgId: cur.msgId, excludeText: cur.text, redactRoots: this.redactRoots(),
        // 只注入带当前授权指纹标记的记录：缺标记（legacy/旧版本）或异指纹（政策改版/换角色，
        // 含同秒改版）一律不注入（仅供后台查看）。纯指纹精确匹配，不依赖任何时间宽容阈值。
        grantFingerprint: admission.fingerprint,
      })
      if (dm) parts.push(dm)
      // 群历史：共享群缓冲按治理要求不注入（无可靠的同版本记录），引用消息照常带上。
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
