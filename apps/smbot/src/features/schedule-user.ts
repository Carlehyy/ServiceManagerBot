/** 用户定时任务（对拍 eabot/schedule_user.py + handlers.handle_schedule + scheduler_tasks.action_agent）。 */
import { randomBytes } from "node:crypto"
import { pyFormat } from "../templates/render.js"
import { sessionKey } from "../session/router.js"
import { accessRoleFor, authorizePush, type AccessPolicy } from "../acl/access-policy.js"
import { PendingQueue } from "./pending.js"
import { botName, infoRedline, isAdmin, kbReply, receiverFor, roleOf, type BotDeps, type HandlerInput, type HandlerResult } from "./context.js"
import { compactStamp, extractJsonObject, fmtTime, readJsonFile, writeJsonFile } from "./util.js"
import { isValidCron, nextRunAfter } from "./scheduler.js"
import { parseInstructionRecipients, screenRecipientsByPolicy, type RecipientScreen } from "./schedule-recipients.js"

export interface SchedulePlan {
  ok: boolean
  label?: string
  cron?: string
  instruction?: string
  confidence?: number
  ambiguity?: string
}

type UserTask = Record<string, unknown> & { id: string; cron: string; created_by?: string; enabled?: boolean; label?: string; instruction?: string }

export function nextRunOf(cron: string, base = new Date()): string {
  try {
    return fmtTime(nextRunAfter(cron, base))
  } catch {
    return "（cron 无法计算）"
  }
}

export class UserTaskStore {
  constructor(readonly file: string) {}
  private load(): { tasks: UserTask[]; [k: string]: unknown } {
    const d = readJsonFile<Record<string, unknown> | null>(this.file, null)
    if (!d || typeof d !== "object" || Array.isArray(d)) return { timezone: "Asia/Shanghai", tick_sec: 30, tasks: [] }
    return { ...d, tasks: Array.isArray(d.tasks) ? (d.tasks as UserTask[]) : [] }
  }
  private save(d: Record<string, unknown>): void {
    writeJsonFile(this.file, d)
  }
  list(owner: string): UserTask[] {
    return this.load().tasks.filter((t) => t.created_by === owner)
  }
  find(id: string, owner: string): UserTask | undefined {
    return this.load().tasks.find((t) => t.id === id && t.created_by === owner)
  }
  add(t: UserTask): void {
    const d = this.load()
    d.tasks.push(t)
    this.save(d)
  }
  remove(id: string, owner: string): boolean {
    const d = this.load()
    const left = d.tasks.filter((t) => !(t.id === id && t.created_by === owner))
    if (left.length === d.tasks.length) return false
    this.save({ ...d, tasks: left })
    return true
  }
  setEnabled(id: string, owner: string, enabled: boolean): boolean {
    const d = this.load()
    let hit = false
    for (const t of d.tasks) if (t.id === id && t.created_by === owner) {
      t.enabled = enabled
      hit = true
    }
    if (hit) this.save(d)
    return hit
  }
}

export function validateSchedulePlan(data: Record<string, unknown>): SchedulePlan {
  if (!data.ok) return { ok: false, ambiguity: String(data.ambiguity || "无法理解时间") }
  const cron = String(data.cron ?? "").trim()
  const instruction = String(data.instruction ?? "").trim()
  if (!isValidCron(cron)) return { ok: false, ambiguity: `生成的 cron 非法: ${cron}` }
  if (!instruction) return { ok: false, ambiguity: "生成的指令为空" }
  const conf = Number(data.confidence ?? 0) || 0
  if (conf < 0.6) return { ok: false, ambiguity: String(data.ambiguity || "置信度不足，请说得更明确些") }
  return { ok: true, label: String(data.label ?? "").slice(0, 20) || "定时任务", cron, instruction, confidence: conf, ambiguity: "" }
}

export class ScheduleService {
  readonly pending: PendingQueue<SchedulePlan>

  constructor(private readonly d: BotDeps, readonly store: UserTaskStore, private readonly stateFile: string) {
    this.pending = new PendingQueue(() => Number(d.live("pending_ttl_sec", 300)) || 300, d.now)
  }

  private bn(): string {
    return botName(this.d)
  }

  async parse(text: string, base: SchedulePlan | null = null): Promise<SchedulePlan> {
    let prompt: string
    try {
      const block = base ? `原任务（供沿用，非修改对象之外不要动）：\n  label: ${base.label ?? ""}\n  cron: ${base.cron ?? ""}\n  instruction: ${base.instruction ?? ""}\n` : ""
      prompt = pyFormat(this.d.prompts.raw("schedule-parse"), {
        now: fmtTime(new Date(), { seconds: true }), text: text.trim(), base_block: block,
        base_rules: base ? this.d.prompts.shared("schedule-base-rules") : "",
      })
    } catch (e) {
      return { ok: false, ambiguity: `解析调用失败: ${String(e)}` }
    }
    const j = extractJsonObject(await this.d.agent.askOnce(prompt, 120))
    return j.ok ? validateSchedulePlan(j.data) : { ok: false, ambiguity: j.error }
  }

  /** 收件人策略筛选：未接线（旧独立单测）不筛原样放行；接线后按创建人当前授权逐个 authorizePush（scheduled）。 */
  private screenRecipients(sender: string, recipients: string[]): RecipientScreen {
    const ps = this.d.messenger.policyState()
    if (!ps.wired) return { allowed: [...recipients], denied: [] }
    const policy: AccessPolicy | null = ps.policy
    return screenRecipientsByPolicy(recipients, (id) =>
      policy ? authorizePush(policy, sender, "scheduled", id) : { ok: false, reason: "policy_not_configured" })
  }

  formatPreview(plan: SchedulePlan, receiver: { type: string; id: string }, sender = ""): string {
    const parsed = parseInstructionRecipients(plan.instruction ?? "")
    const screen = sender ? this.screenRecipients(sender, parsed.recipients) : { allowed: [...parsed.recipients], denied: [] as Array<{ id: string; reason: string }> }
    const wired = this.d.messenger.policyState().wired
    const target = parsed.recipients.length
      ? screen.allowed.length
        ? `执行成功后私聊 ${screen.allowed.join("、")}（共 ${screen.allowed.length} 人）`
        : "执行成功后不通知任何人（声明的收件人都不在当前授权范围）"
      : receiver.type === "private" ? "私聊你" : `本群（${receiver.id}）`
    const extra = [
      ...parsed.warnings.map((w) => `⚠️ ${w}`),
      ...parsed.errors.map((e) => `❌ ${e}`),
      ...screen.denied.map((d) => `⚠️ 收件人 ${d.id} 不在当前授权投递范围（${d.reason}），不会收到结果`),
      ...(wired && !parsed.recipients.length && receiver.type === "group"
        ? ["⚠️ 新策略下定时结果不再投递到群（群通知未获授权）；需要通知请单独一行写「收件人：工号」"]
        : []),
    ]
    const notes = extra.length ? "\n" + extra.join("\n") : ""
    return `🤖【${this.bn()}·定时】请确认下面的任务：\n\n📌 标题：${plan.label}\n⏰ 时间：${nextRunOf(plan.cron ?? "")} 起，cron=\`${plan.cron}\`\n`
      + `📝 指令：${parsed.cleanedInstruction || plan.instruction}\n📮 结果发送：${target}${notes}\n\n回复「是」创建，「否」取消，「修改 <新描述>」调整（只改时间或只改内容都可以，未提到的部分沿用原配置，5 分钟内有效）`
  }

  build(plan: SchedulePlan, sender: string, receiver: { type: string; id: string }): UserTask {
    const now = new Date()
    const parsed = parseInstructionRecipients(plan.instruction ?? "")
    const screen = this.screenRecipients(sender, parsed.recipients)
    const hasRecipients = parsed.recipients.length > 0
    return {
      id: `user_${sender}_${compactStamp(now)}_${randomBytes(2).toString("hex")}`, enabled: true,
      cron: plan.cron ?? "", action: "agent", instruction: plan.instruction ?? "", chat_key: "", label: plan.label ?? "定时任务",
      send_via: "bot", receiver, params: {}, catchup: true, catchup_window_sec: 3600, timeout_sec: 600, retries: 1,
      // 有「收件人：」行：成功后私聊名单（不再按 receiver 发）；无该行：沿用原行为（私聊创建人）
      notify_on: hasRecipients ? "never" : "always",
      // 结构化收件人（新策略接线下已按创建人当前授权筛选；执行时仍逐个复检，被撤即零帧）
      ...(hasRecipients ? { recipients: screen.allowed } : {}),
      created_by: sender, created_at: fmtTime(now, { seconds: true }),
      // 可信创建标记（permission-governance）：聊天入口创建，创建人=消息发送人工号；执行侧据此核实身份
      origin: "chat",
      // 延后执行沿用创建人角色（说明书 §2.3：不换面孔）；执行时按最新策略重算，不信任此快照
      creator_role: this.creatorRoleOf(sender),
    }
  }

  /** 创建人角色快照（仅展示/存档；新策略接线下执行时由当前策略重算，不信任此快照）。 */
  private creatorRoleOf(sender: string): string {
    const ps = this.d.messenger.policyState()
    if (!ps.wired) return roleOf(this.d, sender)
    return ps.policy ? (accessRoleFor(ps.policy, sender)?.id ?? "") : ""
  }

  formatList(owner: string): string {
    const tasks = this.store.list(owner)
    if (!tasks.length) return `🤖【${this.bn()}·定时】你还没有定时任务。\n用法：@我 每天9点帮我看下 xxx`
    const lines = [`🤖【${this.bn()}·定时】你共有 ${tasks.length} 个任务：`]
    for (const t of tasks) {
      lines.push(`\n▸ \`${t.id}\`  ${t.label || "定时任务"}`)
      lines.push(`   ${t.enabled ? "启用" : "已暂停"} | cron=\`${t.cron}\` | 下次 ${t.enabled ? nextRunOf(t.cron) : "-"}`)
    }
    lines.push("\n详情：/定时详情 <id>")
    return lines.join("\n")
  }

  formatDetail(owner: string, id: string): string {
    const t = this.store.find(id, owner)
    if (!t) return `未找到任务 \`${id}\`（或不属于你）`
    const parsed = parseInstructionRecipients(t.instruction ?? "")
    const declared = Array.isArray(t.recipients) ? (t.recipients as unknown[]).map(String) : parsed.recipients
    const st = (readJsonFile<{ tasks?: Record<string, Record<string, string>> }>(this.stateFile, {}).tasks ?? {})[id] ?? {}
    const lines = [
      `🤖【${this.bn()}·定时】${t.label || id}`, `状态：${t.enabled ? "启用" : "已暂停"}`, `cron：\`${t.cron}\``,
      `指令：${parsed.cleanedInstruction || t.instruction || ""}`, `下次执行：${t.enabled ? nextRunOf(t.cron) : "-"}`,
    ]
    if (declared.length) lines.push(`收件人：${declared.join("、")}（执行成功后私聊）`)
    if (st.last_fired_at) lines.push(`上次执行：${st.last_fired_at}（${st.last_status ?? "?"}）`)
    if (st.last_report) lines.push(`上次结果：${String(st.last_report).slice(0, 300)}`)
    return lines.join("\n")
  }

  /** 「收件人：」行校验（与后台 API 共用同一解析器）；无问题返回 null。 */
  private recipientIssue(plan: SchedulePlan): string | null {
    const parsed = parseInstructionRecipients(plan.instruction ?? "")
    return parsed.errors.length ? `收件人配置有问题：${parsed.errors.join("；")}` : null
  }

  /**
   * 定时任务属「待归类」能力（说明书 §3.2）：当前仅管理员可创建/管理。
   * 新策略接线（permission-governance）后按角色 capabilities.schedule 判定（管理员内置具备）；
   * 未接线保持旧判定（isAdmin），旧 schedule_allowed 名单成员已并入团队成员名单派生（acl/roles.ts）。
   */
  private perm(sender: string, chatKey: string): [boolean, string] {
    const ps = this.d.messenger.policyState()
    if (ps.wired) {
      const access = ps.policy ? accessRoleFor(ps.policy, sender) : null
      if (access?.role.capabilities.schedule) return [true, ""]
      return [false, `🤖【${this.bn()}·定时】定时任务需要管理员在权限策略（access_policy）里为你的工号开通 schedule 能力${access ? `（当前角色：${access.role.name}）` : "（当前工号未在生效名单）"}。`]
    }
    if (isAdmin(this.d, sender)) return [true, ""]
    return [false, `🤖【${this.bn()}·定时】定时任务能力尚未归类开放，当前仅管理员可创建/管理（待管理员归类）。`]
  }

  async handle(h: HandlerInput): Promise<HandlerResult> {
    const [ok, err] = this.perm(h.sender, h.chatKey)
    if (!ok) return kbReply(err)
    const body = h.question.replace(/^\/定时\s*/u, "").trim()
    const low = body.toLowerCase()
    const receiver = receiverFor(h.chatKey, h.sender)
    if (body === "" || body === "列表" || body === "list") return kbReply(this.formatList(h.sender))
    if (low.startsWith("详情")) {
      const id = body.slice(2).trim()
      return kbReply(id ? this.formatDetail(h.sender, id) : "用法：/定时详情 <id>")
    }
    const sub = (re: RegExp) => body.replace(re, "").trim()
    if (low.startsWith("删除") || low.startsWith("delete")) {
      const id = sub(/^(删除|delete)/i)
      if (!id) return kbReply("用法：/定时删除 <id>")
      return kbReply(this.store.remove(id, h.sender) ? `✅ 已删除 \`${id}\`` : `未找到任务 \`${id}\`（或不属于你）`)
    }
    if (low.startsWith("暂停") || low.startsWith("pause")) {
      const id = sub(/^(暂停|pause)/i)
      return kbReply(this.store.setEnabled(id, h.sender, false) ? `⏸ 已暂停 \`${id}\`` : `未找到 \`${id}\``)
    }
    if (low.startsWith("恢复") || low.startsWith("resume")) {
      const id = sub(/^(恢复|resume)/i)
      return kbReply(this.store.setEnabled(id, h.sender, true) ? `▶️ 已恢复 \`${id}\`` : `未找到 \`${id}\``)
    }
    const max = Number(this.d.live("schedule_max_per_user", 10)) || 10
    const mine = this.store.list(h.sender)
    if (mine.length >= max) return kbReply(`你已有 ${mine.length} 个定时任务，上限 ${max} 个。请先用 /定时删除 <id> 清理。`)
    const plan = await this.parse(body)
    if (!plan.ok) {
      return kbReply(`🤖【${this.bn()}·定时】没能理解这个时间描述：${plan.ambiguity}\n请说得更明确些，例如「每天 9 点」「每周一 10 点」「每 2 小时」。`)
    }
    const issue = this.recipientIssue(plan)
    if (issue) {
      return kbReply(`🤖【${this.bn()}·定时】${issue}\n收件人行示例：「收件人：h00914276,z00100001」（单独一行；不要该行则只执行不通知）。`)
    }
    this.pending.stash(h.chatKey, { plan, sender: h.sender, receiver })
    return kbReply(this.formatPreview(plan, receiver, h.sender))
  }

  async handleVerdict(chatKey: string, sender: string, kind: "yes" | "no" | "modify", modifyBody: string): Promise<string | null> {
    if (!this.pending.owner(chatKey)) return null
    const bn = this.bn()
    if (kind === "modify") {
      const orig = this.pending.pop(chatKey, sender)
      if (!modifyBody) {
        if (orig) {
          this.pending.stash(chatKey, orig)
          return `🤖【${bn}·定时】请把新的时间描述发我，例如：\n「修改 每天 9 点」「修改 每 2 小时」\n原预览：\n` + this.formatPreview(orig.plan, orig.receiver as { type: string; id: string }, String(orig.sender ?? sender))
        }
        return `🤖【${bn}·定时】待确认任务已失效，请重新创建。`
      }
      const plan = await this.parse(modifyBody, orig?.plan ?? null)
      if (!plan.ok) {
        if (orig) this.pending.stash(chatKey, orig)
        return `🤖【${bn}·定时】没理解这次修改：${plan.ambiguity}\n可只改时间（「每天 9 点」）或只改内容（「改成查待我检视的 MR」），未提到的部分会沿用原配置。原任务还在待确认。`
      }
      const issue = this.recipientIssue(plan)
      if (issue) {
        if (orig) this.pending.stash(chatKey, orig)
        return `🤖【${bn}·定时】${issue}\n原任务还在待确认，可重新发「修改 <新描述>」。`
      }
      const receiver = (orig?.receiver as { type: string; id: string }) ?? receiverFor(chatKey, sender)
      this.pending.stash(chatKey, { plan, sender, receiver })
      return `🤖【${bn}·定时】已按新描述更新，请再次确认：\n` + this.formatPreview(plan, receiver, sender)
    }
    if (kind === "yes") {
      const item = this.pending.pop(chatKey, sender)
      if (!item) return null
      const declared = parseInstructionRecipients(item.plan.instruction ?? "").recipients
      if (declared.length) {
        const screen = this.screenRecipients(item.sender, declared)
        if (!screen.allowed.length) {
          return `🤖【${bn}·定时】声明的收件人都不在你当前的授权投递范围，未创建任务：\n`
            + screen.denied.map((d) => `- ${d.id}（${d.reason}）`).join("\n")
            + `\n请让管理员在权限策略（access_policy）里开通后再试，或去掉「收件人：」行改为只执行不通知。`
        }
      }
      const t = this.build(item.plan, item.sender, item.receiver as { type: string; id: string })
      this.store.add(t)
      const stored = Array.isArray(t.recipients) ? (t.recipients as unknown[]).map(String) : []
      const dropped = declared.filter((id) => !stored.includes(id))
      return `🤖【${bn}·定时】✅ 已创建\n📌 ${t.label}\n⏰ ${nextRunOf(t.cron)} 起\nID：${t.id}\n`
        + (dropped.length ? `⚠️ 以下收件人不在当前授权范围，未写入任务：${dropped.join("、")}\n` : "")
        + `用 /定时详情 ${t.id} 查看，/定时删除 ${t.id} 删除`
    }
    this.pending.pop(chatKey, sender)
    return `🤖【${bn}·定时】已取消，未创建任务。`
  }
}

/**
 * 调度动作 agent：无人值守一律完整红线；超时取任务值与上限较小者（防内外层超时错位导致重复执行）。
 *
 * kwargs 契约（新策略接线，TaskRunner 传入）：{ instruction, task_id, owner, task_timeout }——
 * Agent 槽按 owner+任务身份强隔离（sched:{角色}:{owner}:{task_id}），不信任手填 chat_key；
 * 角色按**当前策略**重算（不信任存量 creator_role 快照）；owner 未获 agent 能力即拒（fail-closed）。
 * 未接线（旧独立单测）：沿用 { instruction, chat_key, task_timeout, created_by, creator_role } 快照行为。
 */
export function makeAgentAction(d: BotDeps, maxTimeoutSec = 1200) {
  return async (kw: Record<string, unknown>): Promise<string> => {
    const instruction = String(kw.instruction ?? "").trim()
    if (!instruction) return "指令为空，跳过"
    const prompt = d.prompts.get("sched-agent", { info_redline: infoRedline(d, ""), instruction })
    const timeout = Math.max(30, Math.min(Number(kw.task_timeout) || maxTimeoutSec, maxTimeoutSec))
    const ps = d.messenger.policyState()
    if (ps.wired) {
      const owner = String(kw.owner ?? "").trim()
      const access = ps.policy ? accessRoleFor(ps.policy, owner) : null
      if (!owner || !access || !access.role.capabilities.agent) {
        return `任务身份未获当前策略授权（owner=${owner || "空"}，agent 能力缺失或已撤权），跳过执行`
      }
      const taskId = String(kw.task_id ?? "").trim().slice(0, 80) || "task"
      const key = sessionKey({ scene: "sched", scope: `sched:${access.id}:${owner}:${taskId}`.replaceAll("|", "/"), tier: "public" })
      return (await d.agent.ask(prompt, key, {
        timeoutSec: timeout, kind: "sched",
        requesterId: owner,
        role: access.id,
      })) || "（智能后端无有效输出）"
    }
    const key = sessionKey({ scene: "sched", scope: (String(kw.chat_key || "") || `sched:${instruction.slice(0, 16)}`).replaceAll("|", "/"), tier: "public" })
    // 延后执行沿用创建人身份与角色（说明书 §2.3）；存量任务无 creator_role 时缺省传，
    // agent 侧按最保守策略处理（fail-closed，见 agent/clients.ts AskOptions.role 注释）。
    const creator = String(kw.created_by ?? "").trim()
    return (await d.agent.ask(prompt, key, {
      timeoutSec: timeout, kind: "sched",
      requesterId: creator || undefined,
      role: String(kw.creator_role ?? "").trim() || undefined,
    })) || "（智能后端无有效输出）"
  }
}
