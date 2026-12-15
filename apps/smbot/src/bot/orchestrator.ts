/**
 * 消息编排（对拍 wsbot.handle_message / _on_raw_message / _flush_batch）。
 * 双轨：真实装配（恒注入 accessPolicy）走严格入站治理（classifyInbound 在 receive 前与
 * 处理/回信前双重复核）；测试助手显式 legacy opt-out（accessPolicy===undefined）保留旧流程。
 *
 * 严格轨顺序：classifyInbound（黑名单先行静默 → 可信工号 → 群门禁 → 可证 @/msgId → 策略关
 * → 角色放行）→ 防环/去重 → 取消/新任务 → 会话锁 + 获准会话记录 → /推送 显式代发（独立于
 * Agent 绑定）→ 已下线命令（定时/监听/autofix）固定下线回复 → 无 Agent 能力/未绑定 ACP 的
 * 固定就地提示（无 FAQ、不发表情、不落业务问答）→ 有约束意图路由（自定义角色不得提权进
 * admin 分支；MR 自动触发/续跑/进度关闭）→ handler → 统一回复（群引用/私聊直发；固定提示/
 * 拒绝走 Messenger.reply 固定原路）。
 */
import { randomUUID } from "node:crypto"
import { audit } from "../agent/audit.js"
import type { AgentSource } from "../agent/clients.js"
import { deriveTier } from "../session/router.js"
import { decideInbound, classifyInbound, policyClosedText, aclOf, roleIn, type ClassifiedInbound, type PipelineContext } from "../chat/pipeline.js"
import { imageTextPart, parseImageFromContent, stripBotMention, type ParsedInbound } from "../chat/messaging.js"
import type { GroupContextBuffer } from "../chat/group-context.js"
import type { Messenger } from "../chat/sender.js"
import {
  DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT, personBlacklisted,
} from "../acl/index.js"
import { accessGrantFingerprint, accessRoleFor, authorizePush, type AccessPolicy, type AccessRole } from "../acl/access-policy.js"
import { normalizePersonId } from "../validators.js"
import type { Role } from "../acl/roles.js"
import { isPrivateChat, writableConvKey, normalizeId } from "../session/keys.js"
import { isCancelCommand, isResetCommand, resetAck, type SessionIdleTracker } from "../session/idle.js"
import { PendingQueue } from "../features/pending.js"
import { matchRetiredCommand, retiredReply, RETIRED_INTENTS, type RetiredCommand } from "../features/retired.js"
import { log } from "../logger.js"
import { acpFailureReply, botName, adminAcct, clip, isAdmin, kbReply, maxReplyLen, type HandlerInput, type HandlerResult } from "../features/context.js"
import {
  classifyIntent, compileRules, matchChitchat, matchCommand, DEFAULT_COMMAND_RULES,
  answerQuestion, handleChitchat, handleConfig, handleHelp, handleSession, handleSkill, type CoreHandlerDeps, type CommandRule,
} from "../features/intent/index.js"
import type { LogAnalysisService } from "../features/log-analysis.js"
import type { TeamworkService } from "../features/teamwork.js"
import type { MrReviewService } from "../features/mr-review/service.js"
import type { MrProgressService } from "../features/mr-review/digest.js"
import type { MrResumeService } from "../features/mr-review/resume.js"
import { logMsg, logQa, type BizIntegrity, type RecordPaths } from "../features/records.js"
import { getTrajectory, type TurnSeed } from "../features/trajectory.js"
import { recentDmHistory } from "../features/dm-history.js"
import { FILTERED_INTENTS, sanitizeOutbound } from "../features/outbound-filter.js"
import { scrubChitchatIdentity } from "../agent/identity.js"
import { render } from "../templates/render.js"

export interface OrchestratorDeps {
  core: CoreHandlerDeps
  pipeline: () => PipelineContext
  groupCtx: GroupContextBuffer
  idle: SessionIdleTracker
  logs: LogAnalysisService
  teamwork: TeamworkService
  mr: MrReviewService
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
  grant?: BatchGrant
  controller?: AbortController
  currentParsed?: ParsedInbound
  source?: AgentSource
  acceptsFollowups?: boolean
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

/** 非管理员（自定义角色）绑定 ACP 后可走的有约束意图集合；admin 分支外的能力默认拒绝（定时/监听/autofix 已下线）。 */
const CONSTRAINED_INTENTS = new Set(["qa", "chitchat", "help", "session", "codehub", "onebox", "wiki", "log_analysis"])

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
  convKey: string
  tier: AgentSource["tier"]
  resetVersion: number
  routeCurrent?: () => boolean
}

function isStrictResetCommand(question: string): boolean {
  return isResetCommand(question) || /^\/会话\s+重置/u.test(question.trim())
}

function isSessionCommand(question: string): boolean {
  return /^\/(?:新话题|会话)/u.test(question.trimStart())
}

function isStrictCancelCommand(question: string): boolean {
  return !question.trim().startsWith("/取消推送") && isCancelCommand(question)
}

interface Followup {
  parsed: ParsedInbound
  question: string
  grant?: BatchGrant
}

export class Orchestrator {
  private batches = new Map<string, { msgs: ParsedInbound[]; timer: NodeJS.Timeout; grant?: BatchGrant }>()
  /** 等待同一来源的会话命令完成，后面的提问才能读取新话题、去重或追加。 */
  private sessionCommands = new Map<string, Promise<void>>()
  private recent = new Map<string, number>()
  private rounds = new Map<string, number>()
  private locks = new Map<string, Mutex>()
  private resetVersions = new Map<string, number>()
  readonly runs = new Map<string, RunInfo>()
  readonly inflight = new Set<Promise<void>>()
  /** 同一会话在生成回复时追加的消息，立刻入列并取消当前回复。 */
  private followups = new Map<string, Followup[]>()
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

  private captureGrant(parsed: ParsedInbound, cls: ClassifiedInbound, ctx: PipelineContext): BatchGrant | undefined {
    if (cls.kind !== "allow" && cls.kind !== "policy_closed") return undefined
    const { kind, convKey } = cls
    return {
      kind, convKey,
      fingerprint: kind === "allow" ? this.grantFingerprintOf(ctx.accessPolicy ?? null, parsed.sender) : "",
      tier: deriveTier(convKey, this.d.live<string[]>("internal_group_ids", [])),
      resetVersion: this.resetVersions.get(convKey) ?? 0,
      routeCurrent: kind === "allow" ? this.d.agent.agent.captureRoute?.(parsed.sender) : undefined,
    }
  }

  private grantCurrent(parsed: ParsedInbound, grant: BatchGrant, ctx = this.o.pipeline(), cls = classifyInbound(parsed, ctx)): boolean {
    return ctx.accessPolicy !== undefined && cls.kind === grant.kind && cls.convKey === grant.convKey
      && (this.resetVersions.get(grant.convKey) ?? 0) === grant.resetVersion
      && deriveTier(grant.convKey, this.d.live<string[]>("internal_group_ids", [])) === grant.tier
      && (grant.kind === "policy_closed" || (Boolean(grant.fingerprint)
        && this.grantFingerprintOf(ctx.accessPolicy ?? null, parsed.sender) === grant.fingerprint
        && (grant.routeCurrent?.() ?? true)))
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
      this.batch(writableConvKey(parsed.groupId, parsed.sender) || parsed.sender, parsed)
      return
    }
    const cls = classifyInbound(parsed, ctx)
    if (!cls.batchable) return
    const grant = this.captureGrant(parsed, cls, ctx)
    if (!grant) return
    const question = cls.question ?? ""
    // 控制命令独立处理，避免和同一合并窗口内的普通问题拼在一起。
    if (grant.kind === "allow" && (isStrictResetCommand(question) || isStrictCancelCommand(question))) {
      this.track(this.safeHandle(parsed, grant))
      return
    }
    const key = `${grant.convKey}#${grant.fingerprint}#${grant.tier}#${grant.resetVersion}`
    if (grant.kind === "allow" && isSessionCommand(question)) {
      // 先把命令前的消息送进原会话锁。命令单独执行，不能与前后任一批合并。
      this.flush(key)
      const command = this.afterSessionCommand(key, parsed, grant)
      this.sessionCommands.set(key, command)
      this.track(command.finally(() => {
        if (this.sessionCommands.get(key) === command) this.sessionCommands.delete(key)
      }))
      return
    }
    this.batch(key, parsed, grant)
  }

  private afterSessionCommand(key: string, parsed: ParsedInbound, grant?: BatchGrant): Promise<void> {
    const previous = this.sessionCommands.get(key)
    const handle = () => this.safeHandle(parsed, grant)
    return previous ? previous.then(handle) : handle()
  }

  private track(promise: Promise<void>): void {
    const p = promise.finally(() => this.inflight.delete(p))
    this.inflight.add(p)
  }

  /** 按「场所+人」合并缓冲（3 秒）。严格轨只有 allow / policy_closed 消息可进入。 */
  private batch(key: string, parsed: ParsedInbound, grant?: BatchGrant): void {
    const cur = this.batches.get(key)
    if (cur) clearTimeout(cur.timer)
    const keep = cur && (!cur.grant?.routeCurrent || cur.grant.routeCurrent()) ? cur : undefined
    const msgs = [...(keep?.msgs ?? []), parsed]
    const timer = setTimeout(() => this.flush(key), this.o.batchDebounceMs ?? 3000)
    this.batches.set(key, { msgs, timer, grant: keep?.grant ?? grant })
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
    clearTimeout(b.timer) // 会话命令会提前出队，旧定时器不能再触发下一批。
    const merged = Orchestrator.combine(b.msgs)
    const grant = b.grant
    if (grant) {
      const ctx = this.o.pipeline()
      const cls = classifyInbound(merged, ctx)
      if (!this.grantCurrent(merged, grant, ctx, cls)) return
      if (cls.kind === "policy_closed") {
        this.track(this.flushPolicyClosed(cls, merged, ctx, grant))
        return
      }
    }
    this.track(this.afterSessionCommand(key, merged, grant))
  }

  /** 名单外固定提示不建回合；逐片仍按入站快照复核。 */
  private async flushPolicyClosed(cls: ClassifiedInbound, parsed: ParsedInbound, ctx: PipelineContext, grant: BatchGrant): Promise<void> {
    if (this.isDuplicate(parsed.sender, parsed.text, cls.convKey)) return
    await this.fixedReply(cls.isPrivate === true, cls.receiverId || "", parsed.msgId, policyClosedText(ctx.botDisplayName),
      () => this.grantCurrent(parsed, grant)).catch(() => undefined)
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
  private errorReceiptBaseline(parsed: ParsedInbound, batchGrant?: BatchGrant): BatchGrant | undefined {
    if (batchGrant) return batchGrant
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) return undefined
    return this.captureGrant(parsed, classifyInbound(parsed, ctx), ctx)
  }

  async safeHandle(parsed: ParsedInbound, batchGrant?: BatchGrant): Promise<void> {
    const traj = getTrajectory()
    const self = String(this.o.pipeline().selfSender || "").toLowerCase()
    const baseline = this.errorReceiptBaseline(parsed, batchGrant)
    const receipt: { run?: RunInfo } = {}
    const run = async (): Promise<void> => {
      try {
        await this.handle(parsed, baseline, receipt)
      } catch (e) {
        const err = e as Error
        // 轨迹：本回合记异常（细节只进日志/轨迹），严格轨不再向外回执底层异常。
        traj?.noteError(`${err.name}: ${err.message}`)
        traj?.noteOutcome("failed")
        log("消息处理异常", `${err.name}: ${err.message}\n${err.stack ?? ""}`)
        const anchor = receipt.run?.currentParsed ?? parsed
        const isPrivate = isPrivateChat(anchor.groupId)
        const target = isPrivate ? anchor.sender : anchor.groupId
        if (!target) return
        if (!baseline && this.o.pipeline().accessPolicy === undefined) {
          // legacy 轨：保持原错误回执（文案与 userReply 均冻结）。
          await this.d.messenger.userReply(isPrivate, target, anchor.msgId,
            `🤖【${botName(this.d)}】处理这条消息时出错：${err.name}: ${err.message}\n请稍后重试；若持续出现，请把这条错误发给管理员 ${adminAcct(this.d)}。`).catch(() => undefined)
          return
        }
        if (!baseline) return
        // 已经开始执行的回合还要核对取消信号；未执行的仍使用原入站快照。
        const failedRun = receipt.run
        await this.fixedReply(isPrivate, target, anchor.msgId,
          `🤖【${botName(this.d)}】处理这条消息时出错，请稍后重试；若持续出现，请联系管理员。`,
          () => failedRun ? this.runAllowed(failedRun) : this.grantCurrent(parsed, baseline)).catch(() => undefined)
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

  private takeFollowups(key: string): Followup[] {
    const a = this.followups.get(key) ?? []
    this.followups.delete(key)
    return a
  }

  private mergeQuestions(base: string, extras: string[]): string {
    const rest = extras.map((q) => q.trim()).filter(Boolean)
    if (!rest.length) return base
    return `${base.trim()}\n\n【用户追加】\n${rest.join("\n")}`
  }

  private abortRun(run: RunInfo): void {
    run.cancelled = true
    run.controller?.abort()
  }

  private stopRun(convKey: string, run: RunInfo): void {
    run.acceptsFollowups = false
    this.followups.delete(convKey)
    this.abortRun(run)
  }

  private renewRun(run: RunInfo, parsed: ParsedInbound, grant: BatchGrant): void {
    run.controller?.abort()
    const controller = new AbortController()
    run.controller = controller
    run.cancelled = false
    run.currentParsed = parsed
    run.grant = grant
    let allowed = true
    run.source = {
      convKey: grant.convKey, tier: grant.tier, signal: controller.signal,
      stillAllowed: () => (allowed = allowed && this.grantCurrent(parsed, grant)),
    }
  }

  private runAllowed(run: RunInfo): boolean {
    return !run.cancelled && !run.controller?.signal.aborted && run.source?.stillAllowed() === true
  }

  private checkRun(run: RunInfo): boolean {
    if (this.runAllowed(run)) return true
    getTrajectory()?.noteOutcome(run.cancelled ? "cancelled" : "denied")
    return false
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
    if (info.grant) this.stopRun(target, info)
    else this.abortRun(info)
    return `已取消任务 ${info.runId || target}。`
  }

  /** 丢弃该场所的答疑会话：同时清裸键与场景化键（Python 版只清裸键，场景化会话实际未重置）。 */
  private dropChat(convKey: string, abortActive = true): void {
    const active = this.runs.get(convKey)
    if (abortActive && active) this.abortRun(active)
    this.followups.delete(convKey)
    this.o.logs.clearPendingCommand(convKey)
    const a = this.d.agent.agent
    a.dropConversation?.(convKey)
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
    // command-rules.json 与 Python 回退共用（/定时、/监听、/autofix 规则仍在文件里）；
    // TS 侧过滤退役 intent，命中统一由 features/retired.ts 固定下线回复兜住。
    const rules = (Array.isArray(raw) ? (raw as CommandRule[]) : DEFAULT_COMMAND_RULES)
      .filter((r) => !RETIRED_INTENTS.has(r.intent))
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
  async handle(parsed: ParsedInbound, batchGrant?: BatchGrant, receipt?: { run?: RunInfo }): Promise<void> {
    const ctx = this.o.pipeline()
    if (ctx.accessPolicy === undefined) {
      if (!batchGrant) await this.handleLegacy(parsed, ctx)
      return
    }
    await this.handleStrict(parsed, ctx, batchGrant, receipt)
  }

  /** 严格轨复核合并后的来源；等待或处理期间换代则不接纳旧消息、不回旧回复。 */
  private async handleStrict(parsed: ParsedInbound, ctx: PipelineContext, batchGrant?: BatchGrant, receipt?: { run?: RunInfo }): Promise<void> {
    const traj = getTrajectory()
    const cls = classifyInbound(parsed, ctx)
    if (cls.kind === "skip_self") return
    if (cls.kind === "silent") {
      traj?.noteOutcome("silent")
      return
    }
    const grant = batchGrant ?? this.captureGrant(parsed, cls, ctx)
    if (!grant || !this.grantCurrent(parsed, grant, ctx, cls)) {
      traj?.noteOutcome("denied")
      return
    }
    const { sender, text, msgId } = parsed
    const isPrivate = cls.isPrivate === true
    const convKey = grant.convKey
    const receiverId = cls.receiverId || ""
    const replyGuard = () => this.grantCurrent(parsed, grant)

    // 合并批的名单外提示已在 flush 层处理；这里只处理直调路径。
    if (cls.kind === "policy_closed") {
      traj?.noteOutcome("denied")
      if (this.isDuplicate(sender, text, convKey)) return
      await this.fixedReply(isPrivate, receiverId, msgId, policyClosedText(ctx.botDisplayName), replyGuard)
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
    const question = cls.question ?? ""
    const cancel = isStrictCancelCommand(question)
    const reset = isStrictResetCommand(question)
    // 同文可在不同话题立即追问。会话命令优先按消息 ID 去重，区分重投和用户连续开话题。
    const sessionCommand = isSessionCommand(question)
    const scope = sessionCommand && msgId ? `session:${msgId}`
      : question.trimStart().startsWith("/") ? "" : this.d.router.currentTopic(convKey, "chat")
    const dedupScope = cancel || reset ? convKey : `${convKey}#${grant.resetVersion}#${scope}`
    if (this.isDuplicate(sender, text, dedupScope)) {
      traj?.noteOutcome("duplicate")
      log("消息", `重复消息跳过: ${sender} → ${text.slice(0, 50)}`)
      return
    }
    const bn = botName(this.d)
    if (cancel) {
      traj?.noteOutcome("cancelled")
      await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}】${this.cancelRun(convKey, sender, question.split(/\s+/, 2)[1] ?? "", cls.access?.id === "admin")}`, replyGuard)
      return
    }
    if (reset) {
      traj?.noteOutcome("reset")
      const resetGrant = { ...grant, resetVersion: grant.resetVersion + 1 }
      this.resetVersions.set(convKey, resetGrant.resetVersion)
      for (const [key, batch] of this.batches) {
        if (batch.grant?.convKey !== convKey) continue
        clearTimeout(batch.timer)
        this.batches.delete(key)
      }
      this.dropChat(convKey)
      this.o.idle.clear(convKey)
      await this.reply(isPrivate, receiverId, msgId, resetAck(bn), () => this.grantCurrent(parsed, resetGrant))
      return
    }

    const active = this.runs.get(convKey)
    if (active && (!active.grant || active.grant.fingerprint !== grant.fingerprint
      || !active.source?.stillAllowed())) {
      this.stopRun(convKey, active)
    } else if (active?.acceptsFollowups && !sessionCommand) {
      const list = this.followups.get(convKey) ?? []
      list.push({ parsed, question, grant })
      this.followups.set(convKey, list)
      this.abortRun(active)
      traj?.noteOutcome("queued")
      await this.d.messenger.emoji(receiverId, msgId).catch(() => undefined)
      return
    }
    await this.lock(convKey).run(() => this.handleLockedStrict(parsed, grant, receipt))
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
   * 游客/团队职责门禁（第二层；入口 ACL 是第一道闸；仅 legacy 测试轨）：FAQ 已下线、
   * 本地 ACP 是唯一 Agent 后端，未绑定 Agent 的角色一律固定就地提示（不拉起模型、
   * 不触发本地检索/执行/外发/写文件）。管理员走既有全流程。
   */
  private async handleRoleGated(
    role: Role, question: string, receiverId: string, isPrivate: boolean, chatKey: string,
    parsed: ParsedInbound, run: RunInfo,
  ): Promise<void> {
    const bn = botName(this.d)
    const roleName = role === "guest" ? "游客" : "团队成员"
    let q = question
    while (true) {
      if (run.cancelled) {
        getTrajectory()?.noteOutcome("cancelled")
        return
      }
      // 轨迹：职责门禁回合（未进管理员流程）单独标意图；固定提示非 FAQ，fromKb 恒 false。
      getTrajectory()?.noteIntent("role_gated")
      const answer = this.noAgentText(bn, roleName)
      const replyText = this.formatReply(q, clip(answer, maxReplyLen(this.d)), "qa")
      const sent = await this.reply(isPrivate, receiverId, parsed.msgId, replyText)
      getTrajectory()?.noteReply(replyText, { fromKb: false, sent })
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
  private admitAndRecord(
    cls: ClassifiedInbound, parsed: ParsedInbound, fingerprint: string,
  ): Admission | null {
    if (cls.buffer) this.o.groupCtx.append(cls.buffer.groupId, cls.buffer.userId, cls.buffer.displayName, cls.buffer.text)
    const admission = this.admitSession(cls, parsed, fingerprint)
    if (this.o.records) {
      logMsg(this.o.records, parsed.sender, parsed.text, parsed.msgId, cls.convKey, parsed.quoted_content, undefined,
        { fingerprint, epoch: admission?.grantedAt ?? 0 })
    }
    return admission
  }

  private admitSession(
    cls: ClassifiedInbound, parsed: ParsedInbound, fingerprint: string,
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

  /** 无 Agent 能力（含内置 guest）的固定就地提示：无 FAQ 问答，也不拉起任何模型。 */
  private noAgentText(botName_: string, roleName: string): string {
    return `🤖【${botName_}】当前角色「${roleName}」未开通智能问答（Agent）能力，暂不支持业务问答；如有需要请联系管理员。`
  }

  /** 已启用 Agent 能力但未绑定 ACP 助手的固定就地提示（acp_agent_unbound）：绑定/改绑都在角色配置里做。 */
  private unboundAgentText(botName_: string, roleName: string): string {
    return `🤖【${botName_}】当前角色「${roleName}」尚未绑定 ACP 助手，暂不支持智能问答。请联系管理员在「角色配置」的「配置」中绑定助手并保存权限策略。`
  }

  /** 非管理员自定义角色的能力拒绝提示。 */
  private capabilityDeniedText(intent: string, access: { id: string; role: AccessRole }): string {
    const bn = botName(this.d)
    const name = access.role.name || access.id
    return `🤖【${bn}】当前角色「${name}」未开放这项能力（当前支持：问答/闲聊/已发布技能查询/日志分析/会话管理）。`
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
    // 等待表情回执期间，来源、授权或路由可能已变。
    if (!this.checkRun(run)) return true
    const bn = botName(this.d)
    const isPrivate = cls.isPrivate === true
    const receiverId = cls.receiverId || ""
    const msgId = parsed.msgId
    const sender = parsed.sender
    const replyGuard = () => this.runAllowed(run)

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
      push?: (text: string, recipient: string, actor: string, kind: "immediate") => Promise<{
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

  /** 追加消息只能延续仍获准的原回合；显式取消、重置或换代后不再拼回旧问题。 */
  private takeValidFollowups(chatKey: string, run: RunInfo): Array<Followup & { grant: BatchGrant }> {
    const entries = this.takeFollowups(chatKey)
    if (!run.acceptsFollowups || !run.source?.stillAllowed()) return []
    return entries.filter((e): e is Followup & { grant: BatchGrant } =>
      Boolean(e.grant && e.grant.fingerprint === run.grant?.fingerprint && this.grantCurrent(e.parsed, e.grant)))
  }

  /** 追加消息构成新执行回合：废弃旧 signal，并把授权、路由和回复锚点切换到最新消息。 */
  private renewForFollowups(run: RunInfo, followups: Array<Followup & { grant: BatchGrant }>): void {
    for (const { parsed, grant } of followups) {
      this.admitAndRecord(classifyInbound(parsed, this.o.pipeline()), parsed, grant.fingerprint)
    }
    const last = followups[followups.length - 1]
    if (last) this.renewRun(run, last.parsed, last.grant)
  }

  /** 无 Agent 能力/未绑定 ACP 角色的固定就地提示：不发表情、不拉起模型、无 FAQ，也不落业务问答记录。 */
  private async handleNoAgentOnly(
    cls: ClassifiedInbound, parsed: ParsedInbound, run: RunInfo, notice: string,
  ): Promise<void> {
    const isPrivate = cls.isPrivate === true
    const receiverId = cls.receiverId || ""
    let q = cls.question ?? ""
    // 回复锚点：在跑回合追加消息后，回复锚定追加批（合法来源）的最后一个原消息 ID。
    let anchorMsgId = parsed.msgId
    run.acceptsFollowups = true
    while (true) {
      if (run.cancelled) {
        getTrajectory()?.noteOutcome("cancelled")
        return
      }
      // 回信前复核（兼作逐片 guard）：等待/处理期间撤权（指纹变化，含降权成游客）不再回旧回复。
      const replyGuard = () => this.runAllowed(run)
      if (!replyGuard()) {
        getTrajectory()?.noteOutcome("denied")
        return
      }
      getTrajectory()?.noteIntent("role_gated")
      const sent = await this.reply(isPrivate, receiverId, anchorMsgId, notice, replyGuard)
      getTrajectory()?.noteReply(notice, { fromKb: false, sent })
      log("消息", `处理完成: role=${cls.access?.id ?? "?"} q=${q.slice(0, 40)}（无 Agent 固定提示）`)
      const more = this.takeValidFollowups(cls.convKey, run)
      if (!more.length) return
      q = more.map((e) => e.question).filter((x) => x.trim()).join("\n")
      const lastMore = more[more.length - 1]?.parsed.msgId
      if (lastMore) anchorMsgId = lastMore
      this.renewForFollowups(run, more)
    }
  }

  /** 非管理员（自定义角色）意图约束：admin 分支外默认拒绝（无 Agent/未绑定的回合在路由前已被固定提示拦截）。 */
  private constrainedDenial(admin: boolean, access: { id: string; role: AccessRole }, intent: string): string | null {
    if (admin) return null
    return CONSTRAINED_INTENTS.has(intent) ? null : this.capabilityDeniedText(intent, access)
  }

  /**
   * 严格轨实际执行（会话锁内）：
   * /推送 显式代发（任何获准角色，authorizePush 裁定，独立于 Agent 绑定）→ 已下线命令固定
   * 下线回复 → 无 Agent 能力/未绑定 ACP 的固定就地提示 → 意图路由（非管理员受约束意图集合；
   * MR 自动触发/续跑/进度在严格轨关闭）→ 出站过滤 → 回信前复核。
   */
  private async handleLockedStrict(parsed: ParsedInbound, grant: BatchGrant, receipt?: { run?: RunInfo }): Promise<void> {
    const ctx = this.o.pipeline()
    const cls = classifyInbound(parsed, ctx)
    if (!this.grantCurrent(parsed, grant, ctx, cls) || cls.kind !== "allow" || !cls.access) {
      getTrajectory()?.noteOutcome("denied")
      return
    }
    const policy = ctx.accessPolicy ?? null
    const { sender, text, msgId } = parsed
    const isPrivate = cls.isPrivate === true
    const chatKey = grant.convKey
    const receiverId = cls.receiverId || ""
    const access = cls.access
    // 「本回合是否真 ACP 后端」按 Agent 客户端后端判定，而非仅看角色绑定：
    // 真实 ACP（外部 Agent 进程）自带按来源/场景/话题槽的会话，通用私聊历史不区分这些槽，
    // 绝不注入（见 promptContext）；测试替身（fake/pi 桩）仍按授权版本注入历史以覆盖记录链路。
    const acp = this.d.agent.agent.backend === "acp"
    const runId = randomUUID().replaceAll("-", "").slice(0, 12)
    const run: RunInfo = { runId, requester: sender, cancelled: false }
    this.renewRun(run, parsed, grant)
    if (receipt) receipt.run = run
    const replyGuard = () => this.runAllowed(run)
    this.runs.set(chatKey, run)
    const turn = getTrajectory()?.current()
    if (turn) {
      turn.chatKey = chatKey
      turn.runId = runId
    }
    try {
      const admission = this.admitAndRecord(cls, parsed, grant.fingerprint)
      if (this.o.idle.maybeIdleReset(chatKey, this.now(), Number(this.d.live("session_idle_sec", 1800)) || 1800)) {
        log("会话", `会话空闲超时，重置: ${chatKey}`)
        this.dropChat(chatKey, false)
      }
      audit({ requesterId: sender, convKey: chatKey, tool: "session_start", data: "", allowed: true, runId, baseDir: this.d.baseDir })
      // 会话锁等待返回后：按同一授权 + 群门禁整条复核——变化（含降权/群限制收紧）即止，
      // 不进下方命令/门禁/意图路径（仅严格轨）。
      if (!this.checkRun(run)) return
      const bn = botName(this.d)

      // 显式聊天代发（先于已下线命令与 Agent 门禁；推送能力独立于 Agent 绑定，模型文本不会到这里）
      const qCmd = (cls.question ?? "").trim()
      if (/^\/(推送|确认推送(?![A-Za-z0-9_])|取消推送(?![A-Za-z0-9_]))/u.test(qCmd)) {
        await this.d.messenger.emoji(receiverId, msgId).catch(() => undefined)
      }
      if (await this.handlePushCommands(policy, access, parsed, cls, run)) return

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

      // 已下线命令（/定时、/监听、/autofix）：固定下线回复（固定原路），绝不转成模型提示
      const retired = matchRetiredCommand(question || text)
      if (retired) {
        getTrajectory()?.noteIntent("retired_command")
        const replyText = retiredReply(this.d.templates, bn, retired)
        const sent = await this.fixedReply(isPrivate, receiverId, msgId, replyText, replyGuard)
        getTrajectory()?.noteReply(replyText, { fromKb: false, sent })
        log("已下线", `命令已固定回复: cmd=${retired} q=${question.slice(0, 40)}`)
        return
      }

      const rules = this.compiledRules()
      const cmd = matchCommand(question, rules)
      // /日志分析 两步的「命令步」是本地暂存（不拉起模型），先于 Agent 门禁：
      // 未绑定角色也能登记命令并收到上传提示；后续分析回合才需要绑定的 Agent。
      if (cmd === "log_analysis" && !text.includes("/:um_begin")) {
        this.o.logs.rememberCommand(chatKey, question, replyGuard)
        await this.reply(isPrivate, receiverId, msgId, `🤖【${bn}】请发送日志压缩包（zip）或截图，我将为您分析。`, replyGuard)
        return
      }

      // 无 Agent 能力或未绑定 ACP 助手（含内置 guest）：固定就地提示——不发表情、
      // 不拉起模型、无 FAQ，也不落业务问答记录（routeInfo 口径：access_denied / acp_agent_unbound）。
      if (!access.role.capabilities.agent || !access.role.agentId) {
        const notice = access.role.capabilities.agent
          ? this.unboundAgentText(bn, access.role.name || access.id)
          : this.noAgentText(bn, access.role.name || access.id)
        await this.handleNoAgentOnly(cls, parsed, run, notice)
        return
      }

      const admin = access.id === "admin"

      // 首次表情回执（获准且已绑定 Agent 的回合；无 Agent 固定提示与已下线命令不发表情）
      await this.d.messenger.emoji(receiverId, msgId)
      if (!this.checkRun(run)) return

      // 附件下载
      let imagePath = ""
      if (text.includes("/:um_begin")) {
        const [url, code, fname] = parseImageFromContent(text)
        if (url) {
          imagePath = (await this.o.downloadFile?.(url, code, fname)) ?? ""
          if (!this.checkRun(run)) return
          if (!imagePath) {
            log("消息", "附件下载失败，跳过")
            return
          }
          if (!question || ctx.mentionNames.every((n) => question.includes(n))) question = "请分析这张图片"
        }
      }

      // ACP 的上下文由来源、场景、话题槽内的会话提供；通用私聊记录不区分这些槽，不能注入。
      const groupCtxText = () => {
        const anchor = run.currentParsed ?? parsed
        return this.promptContext(chatKey, sender, anchor.quoted_content, runId,
          { msgId: anchor.msgId, text: question }, acp ? null : admission)
      }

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
        if (t.task && this.checkRun(run)) {
          const res = await this.o.teamwork.handle({ question: t.task, context: groupCtxText(), imagePath, chatKey, sender, agentSource: run.source!, acp })
          if (this.checkRun(run)) {
            await this.reply(isPrivate, receiverId, msgId, this.formatReply(question, res.answer, "teamwork"), replyGuard)
          }
        }
        return
      }

      // 日志分析两步：命令步已在 Agent 门禁前暂存（见上）；文件后到合并为分析回合
      if (!cmd && imagePath) {
        const pendingQ = this.o.logs.takePendingCommand(chatKey)
        if (pendingQ) question = pendingQ
      }

      const appendFollowups = (replace = false): boolean => {
        const more = this.takeValidFollowups(chatKey, run)
        if (!more.length) return false
        const questions = more.map((entry) => entry.question)
        question = replace ? questions.filter((q) => q.trim()).join("\n") : this.mergeQuestions(question, questions)
        this.renewForFollowups(run, more)
        return true
      }
      run.acceptsFollowups = true
      while (this.checkRun(run)) {
        const context = groupCtxText()
        const source = run.source!
        const anchorMsgId = run.currentParsed?.msgId || msgId
        // 关闭模型分类仍保留本地命令，/新话题 和 /会话 不应作为普通问题发给助手。
        let intent = matchCommand(question, rules) ?? "qa"
        let routingFailure: HandlerResult | undefined
        if (this.d.live("enable_intent_router", true)) {
          if (intent === "qa" && matchChitchat(question)) intent = "chitchat"
          if (intent === "qa") {
            if (this.o.teamwork.isActive(chatKey)) intent = "teamwork"
            else if (this.o.logs.followupActive(chatKey)) intent = "log_analysis"
            else {
              let routerTpl = ""
              try { routerTpl = this.d.prompts.raw("router").replace(/\n+$/, "") } catch { /* 缺失则默认 qa */ }
              // 私聊分类可以读取更长的本轮上下文；群聊沿用 200 字。
              const routed = await classifyIntent(this.d.agent, routerTpl, question, context,
                Number(this.d.live("router_timeout_sec", 60)) || 60, isPrivate ? 1000 : 200, { requesterId: sender, source, acp })
              if ("error" in routed) routingFailure = acpFailureReply(routed.error)
              else intent = routed.intent
            }
          }
        } else if (intent === "qa" && this.o.teamwork.isActive(chatKey)) intent = "teamwork"
        if (appendFollowups()) continue
        if (!this.checkRun(run)) return

        log("意图路由", `${intent} q=${question.slice(0, 40)}`)
        getTrajectory()?.noteIntent(intent)
        const deny = this.constrainedDenial(admin, access, intent)
        if (deny) {
          getTrajectory()?.noteOutcome("denied")
          await this.fixedReply(isPrivate, receiverId, anchorMsgId, deny, replyGuard)
          if (appendFollowups(true)) continue
          return
        }
        if (intent === "log_analysis") {
          await this.reply(isPrivate, receiverId, anchorMsgId, this.o.logs.waitMessage(bn, imagePath), replyGuard)
          if (appendFollowups()) continue
          if (!this.checkRun(run)) return
        }
        const h: HandlerInput = { question, context, imagePath, chatKey, sender, agentSource: source, acp }
        const result = this.scrub(intent, routingFailure ?? await this.dispatch(intent, h))
        if (appendFollowups()) continue
        if (!this.checkRun(run)) return

        if (!result.agentFailed) {
          this.o.integrity?.check()
          this.o.integrity?.refresh()
          if (this.o.records) logQa(this.o.records, sender, question, result.answer, result.fromKb, chatKey, undefined,
            { fingerprint: grant.fingerprint, epoch: admission?.grantedAt ?? 0 })
        }
        const replyText = this.formatReply(question, result.answer, intent)
        const sent = await this.reply(isPrivate, receiverId, anchorMsgId, replyText, replyGuard)
        getTrajectory()?.noteReply(replyText, { fromKb: result.fromKb, sent })
        log("消息", `处理完成: intent=${intent} q=${question.slice(0, 40)} a=${result.answer.slice(0, 200)}`)
        if (!appendFollowups(sent)) return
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
        this.dropChat(chatKey, false)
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

      // 已下线命令（/定时、/监听、/autofix）：固定下线回复，绝不转成模型提示
      const retired = matchRetiredCommand(question || text)
      if (retired) {
        await this.reply(isPrivate, receiverId, msgId, retiredReply(this.d.templates, bn, retired))
        log("已下线", `命令已固定回复: cmd=${retired} q=${question.slice(0, 40)}`)
        return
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
    // 旧 FAQ 写入（writeKb）已随 FaqService 下线：过滤后仅改写出站文本。
    return { ...r, answer: ident.text }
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
      case "session": {
        const result = handleSession(this.d, h)
        if (h.question.trimStart().startsWith("/新话题") && this.d.live("session_topic_enabled", true)) {
          this.o.logs.clearPendingCommand(h.chatKey)
        }
        return result
      }
      case "chitchat": return handleChitchat(this.d, h)
      case "codehub": case "onebox": case "wiki": return handleSkill(this.d, intent, h)
      case "teamwork": return this.o.teamwork.handle(h)
      case "log_analysis": return this.o.logs.handle(h)
      // 退役 intent 不再路由到任何实现：万一漏进 dispatch（规则过滤+入站拦截之外的第二道
      // 防线），也固定回下线文案，绝不落回模型答疑。
      case "autofix": case "schedule": case "watch":
        return kbReply(retiredReply(this.d.templates, botName(this.d), intent as RetiredCommand))
      default: return answerQuestion(this.d, h)
    }
  }
}
