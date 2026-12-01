/**
 * 定时调度（对拍 eabot/scheduler.py TaskRunner）：
 * 任务表校验 → 启动补跑（catchup 窗口内）→ tick 推进 next_run 并落盘 → 单任务互斥（skipped_overlap）
 * → 超时不重试（防重复副作用）/ 失败按 retries 指数退避 → 按 notify_on / raw_notify 发送结果。
 *
 * v1 增补：
 * - 任务内容里的「收件人：a,b」行决定成功后的私聊对象（多收件人逐个发送，失败不影响任务状态）；
 * - 每次执行（含 skipped_overlap）追加一条 scheduler_runs.jsonl 执行记录（结果全文/耗时/投递明细）；
 * - 热重载时清理已删除任务的状态，避免 state 文件残留。
 *
 * v2（permission-governance，TaskRunnerOptions.accessPolicy 接线后生效）：
 * - 执行前与每次重试前逐次按最新策略闸门（taskIdentityOf/gateTask）：旧任务仅 created_by 合格式
 *   不视为已核实（默认暂停 skipped_owner）；撤权（无 schedule/agent 能力）暂停 skipped_denied；
 * - 来源 fail-closed：系统任务表（共享模式 loadFiles 中除用户任务表外的前置文件）来源的任务
 *   不采信行内身份字段（origin/created_by/creator_role/webOperatorId），仅允许受控内置无通知动作——
 *   系统表不是可信登记入口，用户任务只能经聊天/后台绑定入口登记；
 * - 仅受控内置无通知动作（SAFE_BUILTIN_ACTIONS）无可信身份也可执行；
 * - 投递一律走 Messenger.push 受控通道（逐收件人 authorizePush，群目标=零帧；显式 group
 *   receiver 不压成字符串再校验，id 形似工号也零帧）；发送前重取当前任务与最新策略；
 * - 运行绑定：invoke 排队/重试/投递/逐片 recheck 都以本次运行的定义快照（执行/投递定义+身份+来源）
 *   为准——任务暂停/删除、执行或投递定义、owner 或来源变化即停止旧执行与后续通知，
 *   不用新定义改派旧结果；label 等展示字段编辑不影响运行；
 * - Agent 槽按 owner+任务身份强隔离（makeAgentAction），不信任手填 chat_key 与存量角色快照。
 */
import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { Cron } from "croner"
import { log } from "../logger.js"
import { accessRoleFor, activePerson, boundWeLinkAccount, type AccessPolicy } from "../acl/access-policy.js"
import type { Messenger, Receiver } from "../chat/sender.js"
import { parseInstructionRecipients } from "./schedule-recipients.js"
import { appendSchedulerRun, deliveryStatusOf, newRunId, type RunRecipientRecord, type SchedulerRunRecord } from "./scheduler-runs.js"
import { readJsonFile, writeJsonFile } from "./util.js"

export interface Task {
  id: string
  cron: string
  action: string
  enabled: boolean
  send_via: string
  receiver: Receiver | Record<string, never>
  params: Record<string, unknown>
  catchup: boolean
  catchup_window_sec: number
  timeout_sec: number
  retries: number
  notify_on: "always" | "failure" | "never" | string
  raw_notify: boolean
  instruction: string
  chat_key: string
  created_by: string
  /** 创建人角色快照（延后执行沿用创建人角色，说明书 §2.3）；存量任务缺失时为空。 */
  creator_role?: string
  created_at: string
  label: string
  /** 收件人快照（后台创建时写入；执行时仍以 instruction 里的收件人行为准）。 */
  recipients?: string[]
  /**
   * 可信创建标记（permission-governance）：chat=聊天入口创建（创建人=消息发送人工号）；
   * admin=后台创建（owner=登录账号绑定工号，另记 webOperatorId）。
   * 旧任务无标记：仅 created_by 合格式不视为已核实，新策略接线下默认暂停。
   */
  origin?: "chat" | "admin"
  /** 后台创建任务的操作人账号稳定 ID（执行前核对其当前绑定仍等于任务 owner）。 */
  webOperatorId?: number
}

export interface TaskMeta {
  timezone: string
  tick_sec: number
}

export const DEFAULT_TIMEZONE = "Asia/Shanghai"
export const DEFAULT_TICK_SEC = 30

export type ActionFn = (kwargs: Record<string, unknown>) => Promise<string> | string

/** 校验 IANA 时区名（Intl 认识即可；非法/空串返回 false，绝不抛）。 */
export function isValidTimeZone(tz: unknown): boolean {
  if (typeof tz !== "string" || !tz.trim()) return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() })
    return true
  } catch {
    return false
  }
}

export function isValidCron(expr: string): boolean {
  if (!expr || expr.trim().split(/\s+/).length < 5) return false
  try {
    new Cron(expr, { paused: true })
    return true
  } catch {
    return false
  }
}

export function nextRunAfter(cron: string, base: Date, tz = DEFAULT_TIMEZONE): Date {
  const n = new Cron(cron, { timezone: isValidTimeZone(tz) ? tz.trim() : DEFAULT_TIMEZONE, paused: true }).nextRun(base)
  if (!n) throw new Error(`cron 无下次执行时间: ${cron}`)
  return n
}

/**
 * nextRunAfter 的安全版：时区非法或 cron 算不出下次时间时返回 null（不抛）。
 * 调度循环据此跳过单个坏任务，不影响其他任务与状态文件。
 */
export function safeNextRunAfter(cron: string, base: Date, tz = DEFAULT_TIMEZONE): Date | null {
  if (!isValidTimeZone(tz)) return null
  try {
    return nextRunAfter(cron, base, tz)
  } catch {
    return null
  }
}

function tzOffsetMs(d: Date, tz: string): number {
  // 时区非法（手工改坏 tasks 文件）时回退默认时区，绝不让格式化/调度抛异常。
  const zone = isValidTimeZone(tz) ? tz.trim() : DEFAULT_TIMEZONE
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d)
    const g = (t: string) => Number(p.find((x) => x.type === t)?.value)
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(d.getTime() / 1000) * 1000
  } catch {
    return 0
  }
}

/** Python isoformat(sep=" ") 的本地时间串（按任务时区；非法时区回退默认）。 */
export function toLocalIso(d: Date, tz = DEFAULT_TIMEZONE): string {
  const local = new Date(d.getTime() + tzOffsetMs(d, tz))
  return local.toISOString().slice(0, 19).replace("T", " ")
}

export function fromLocalIso(s: string, tz = DEFAULT_TIMEZONE): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/.test(s || "")) return null
  const naive = new Date(s.replace(" ", "T").slice(0, 19) + "Z")
  if (Number.isNaN(naive.getTime())) return null
  return new Date(naive.getTime() - tzOffsetMs(naive, tz))
}

function str(v: unknown): string {
  return typeof v === "string" ? v : ""
}

/** 只认真实键值对象：null / 数组 / 原始值都不算（调度状态文件容错用）。 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/**
 * 读单个任务文件并校验：缺 id / 重复 id / cron 非法 / 缺 action / agent 缺 instruction 一律抛错。
 * 返回的 meta 只包含文件里**显式出现**的字段，未出现的不填默认值——这样多文件合并时
 * 用户任务表没写 timezone 不会把系统任务表的显式时区覆盖掉。
 */
export function loadTaskFile(file: string): [Partial<TaskMeta>, Task[]] {
  const raw = readJsonFile<Record<string, unknown> | null>(file, null)
  if (!raw || typeof raw !== "object") throw new Error(`${path.basename(file)} 不是 JSON 对象`)
  const tasks: Task[] = []
  const seen = new Set<string>()
  for (const item of (raw.tasks as Array<Record<string, unknown>>) ?? []) {
    const id = str(item.id).trim()
    if (!id) throw new Error("tasks.json 存在缺少 id 的任务")
    if (seen.has(id)) throw new Error(`tasks.json 任务 id 重复: ${id}`)
    seen.add(id)
    const cron = str(item.cron).trim()
    if (!isValidCron(cron)) throw new Error(`任务 ${id} 的 cron 非法: '${cron}'`)
    const action = str(item.action).trim()
    if (!action) throw new Error(`任务 ${id} 缺少 action`)
    if (action === "agent" && !str(item.instruction).trim()) throw new Error(`任务 ${id} 是 agent 类型但缺少 instruction`)
    tasks.push({
      id, cron, action,
      enabled: item.enabled === undefined ? true : Boolean(item.enabled),
      send_via: str(item.send_via) || "gateway",
      receiver: (item.receiver as Receiver) ?? {},
      params: (item.params as Record<string, unknown>) ?? {},
      catchup: Boolean(item.catchup),
      catchup_window_sec: Number(item.catchup_window_sec ?? 6 * 3600),
      timeout_sec: Number(item.timeout_sec ?? 300),
      retries: Number(item.retries ?? 0),
      notify_on: str(item.notify_on) || "always",
      raw_notify: Boolean(item.raw_notify),
      instruction: str(item.instruction), chat_key: str(item.chat_key),
      created_by: str(item.created_by), creator_role: str(item.creator_role), created_at: str(item.created_at), label: str(item.label),
      recipients: Array.isArray(item.recipients) ? (item.recipients as unknown[]).map((x) => str(x).trim()).filter(Boolean) : undefined,
      origin: item.origin === "chat" || item.origin === "admin" ? item.origin : undefined,
      webOperatorId: Number.isSafeInteger(item.webOperatorId) && Number(item.webOperatorId) > 0 ? Number(item.webOperatorId) : undefined,
    })
  }
  const meta: Partial<TaskMeta> = {}
  if (raw.timezone !== undefined && raw.timezone !== null) meta.timezone = str(raw.timezone).trim()
  if (raw.tick_sec !== undefined && raw.tick_sec !== null) meta.tick_sec = Number(raw.tick_sec)
  return [meta, tasks]
}

/** loadAllTasks 的详细结果：坏文件与“文件 → 任务 id”归属，供热重载区分“文件解析失败”和“任务被删除”。 */
export interface TasksLoadResult {
  meta: TaskMeta
  tasks: Task[]
  /** 文件存在但读取/校验失败（本次被跳过）。 */
  failedFiles: Set<string>
  /** 本次成功解析的文件 → 该文件声明的任务 id（同一 id 可能出现在多个文件）。 */
  fileTaskIds: Map<string, string[]>
  /** 任务 id → 生效声明来源文件（同 id 多文件时后者覆盖，即最后一个声明该 id 的文件）。 */
  taskSources: Map<string, string>
}

/**
 * 合并多个任务文件：后者同 id 覆盖前者；坏文件只跳过自己。
 * meta 按文件顺序合并，但只有显式字段才覆盖；timezone 非法回退默认、tick_sec 非法忽略并告警。
 */
export function loadAllTasksDetailed(files: string[]): TasksLoadResult {
  const meta: TaskMeta = { timezone: DEFAULT_TIMEZONE, tick_sec: DEFAULT_TICK_SEC }
  const merged = new Map<string, Task>()
  const failedFiles = new Set<string>()
  const fileTaskIds = new Map<string, string[]>()
  const taskSources = new Map<string, string>()
  for (const f of files) {
    if (!existsSync(f)) continue
    try {
      const [m, ts] = loadTaskFile(f)
      if (m.timezone !== undefined) {
        if (isValidTimeZone(m.timezone)) meta.timezone = m.timezone.trim()
        else {
          log("调度", `${path.basename(f)} 的 timezone 非法: '${m.timezone}'，回退 ${DEFAULT_TIMEZONE}（其他任务继续加载）`)
          meta.timezone = DEFAULT_TIMEZONE
        }
      }
      if (m.tick_sec !== undefined) {
        if (Number.isFinite(m.tick_sec) && m.tick_sec >= 1 && m.tick_sec <= 3600) meta.tick_sec = Math.floor(m.tick_sec)
        else log("调度", `${path.basename(f)} 的 tick_sec 非法: '${String(m.tick_sec)}'，忽略（沿用 ${meta.tick_sec}s）`)
      }
      fileTaskIds.set(f, ts.map((t) => t.id))
      for (const t of ts) {
        merged.set(t.id, t)
        taskSources.set(t.id, f)
      }
    } catch (e) {
      failedFiles.add(f)
      log("调度", `跳过 ${path.basename(f)}: ${(e as Error).message}`)
    }
  }
  return { meta, tasks: [...merged.values()], failedFiles, fileTaskIds, taskSources }
}

/** 兼容旧调用方：只返回合并后的 meta 与任务列表。 */
export function loadAllTasks(files: string[]): [TaskMeta, Task[]] {
  const loaded = loadAllTasksDetailed(files)
  return [loaded.meta, loaded.tasks]
}

interface TaskState {
  next_run?: string
  last_fired_at?: string
  last_status?: string
  last_duration_ms?: number
  last_report?: string
}

class TimeoutError extends Error {}

export interface TaskRunnerOptions {
  taskFiles: string[]
  /** 热重载监听的文件（用户任务表；共享模式还含系统任务表）。 */
  watchFiles?: string[]
  statePath: string
  /** 执行记录 jsonl 路径；不传则只更新状态不记历史（旧调用方/单测兼容）。 */
  runsPath?: string
  actions: Record<string, ActionFn>
  messenger: Messenger
  /**
   * 新策略接线（生产 makeScheduler 必传）：开启后执行/重试前逐次校验任务身份与
   * schedule/agent 能力，投递改走 Messenger.push；未传=旧独立单测行为。
   */
  accessPolicy?: () => AccessPolicy | null
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  dryRun?: boolean
}

/**
 * 受控内置无通知动作：不跑模型、不主动投递（如午夜 FAQ 合并）。
 * 无可信主身份也可执行；其 notify/收件人投递仍需授权（未授权=零帧）。
 */
export const SAFE_BUILTIN_ACTIONS: ReadonlySet<string> = new Set(["faq_merge"])

/** 任务行内的身份字段（治理态系统任务表拒收；运行侧按来源 fail-closed 不采信）。 */
export const TASK_IDENTITY_FIELDS = ["origin", "created_by", "creator_role", "webOperatorId"] as const

export interface TaskIdentity {
  /** 可信主身份（当前策略下生效且与创建标记一致）；null=未核实（默认暂停）。 */
  owner: string | null
  /** owner 为空时的原因；owner 非空时为 ""。 */
  reason: "" | "no_trusted_marker" | "owner_not_active" | "operator_binding_changed"
  /** 创建来源标记：chat=聊天入口创建；admin=后台绑定创建；unknown=旧任务无标记。 */
  origin: "chat" | "admin" | "unknown"
}

/**
 * 任务身份核实（permission-governance）：
 * - 仅凭 created_by 合格式**不**视为已核实——须带可信创建标记：
 *   chat=聊天入口创建（创建人即消息发送人工号）；admin=后台创建（另核 webOperatorId 绑定）；
 * - admin 任务执行前核对操作人当前绑定仍等于任务 owner（解绑/换绑后任务暂停）；
 * - 旧任务无标记 → 未核实，默认暂停（受控内置无通知动作除外）。
 */
export function taskIdentityOf(
  t: { created_by?: unknown; origin?: unknown; webOperatorId?: unknown },
  policy: AccessPolicy | null | undefined,
): TaskIdentity {
  const origin: "chat" | "admin" | "unknown" = t.origin === "chat" || t.origin === "admin" ? t.origin : "unknown"
  const createdBy = typeof t.created_by === "string" ? t.created_by : ""
  if (origin === "admin") {
    const owner = activePerson(policy, createdBy)
    if (!owner) return { owner: null, reason: "owner_not_active", origin }
    const op = typeof t.webOperatorId === "number" && Number.isSafeInteger(t.webOperatorId) && t.webOperatorId > 0 ? t.webOperatorId : null
    if (op === null || boundWeLinkAccount(policy, op) !== owner) {
      return { owner: null, reason: "operator_binding_changed", origin }
    }
    return { owner, reason: "", origin }
  }
  if (origin === "chat") {
    const owner = activePerson(policy, createdBy)
    return owner ? { owner, reason: "", origin } : { owner: null, reason: "owner_not_active", origin }
  }
  return { owner: null, reason: "no_trusted_marker", origin }
}

export interface TaskGate {
  allowed: boolean
  owner: string | null
  /** allowed=false 时写入执行记录的暂停说明。 */
  note: string
  pauseStatus: "skipped_owner" | "skipped_denied"
  /** 运行绑定/来源中止时的机器原因码：task_deleted / task_paused / definition_changed / source_not_trusted（其余走身份/能力闸门）。 */
  code?: "task_deleted" | "task_paused" | "definition_changed" | "source_not_trusted"
}

/**
 * 执行闸门（执行前与每次重试前都用最新策略复检）：
 * - 非受控内置动作要求可信身份；所有非内置动作另要求 capabilities.schedule；
 * - agent（模型）动作再要求 capabilities.agent——已撤权任务的模型与投递一律不跑。
 * 入参宽松（后台读到的原始任务行可直接传入）。
 */
export function gateTask(policy: AccessPolicy | null | undefined, t: { action?: unknown } & Parameters<typeof taskIdentityOf>[0]): TaskGate {
  const action = String(t.action ?? "")
  const identity = taskIdentityOf(t, policy)
  if (!identity.owner) {
    if (SAFE_BUILTIN_ACTIONS.has(action)) return { allowed: true, owner: null, note: "", pauseStatus: "skipped_owner" }
    return {
      allowed: false, owner: null, pauseStatus: "skipped_owner",
      note: `任务无可信主身份（${identity.reason}），已暂停：旧任务仅 created_by 合格式不视为已核实（chat/admin 创建标记缺失）`,
    }
  }
  const access = accessRoleFor(policy, identity.owner)
  if (!access || !access.role.capabilities.schedule) {
    return { allowed: false, owner: identity.owner, pauseStatus: "skipped_denied", note: `任务 owner ${identity.owner} 当前无 schedule 能力（已撤权），暂停执行` }
  }
  if (action === "agent" && !access.role.capabilities.agent) {
    return { allowed: false, owner: identity.owner, pauseStatus: "skipped_denied", note: `任务 owner ${identity.owner} 当前无 agent 能力（已撤权），暂停执行` }
  }
  return { allowed: true, owner: identity.owner, note: "", pauseStatus: "skipped_denied" }
}

/**
 * 运行绑定定义快照：执行/投递定义 + 身份 + 启用状态（不含 label/creator_role/created_at 等
 * 展示或存档字段——label-only 编辑不中断运行；也不含 catchup 等调度簿记）。用于判定
 * 执行期间任务是否被改动：任一变化都停止旧执行/后续通知，不用新定义改派旧结果。
 */
function runSignatureOf(t: {
  action?: unknown; cron?: unknown; instruction?: unknown; chat_key?: unknown; params?: unknown
  timeout_sec?: unknown; retries?: unknown; send_via?: unknown; receiver?: unknown
  notify_on?: unknown; raw_notify?: unknown; recipients?: unknown; enabled?: unknown
  created_by?: unknown; origin?: unknown; webOperatorId?: unknown
}): string {
  return JSON.stringify([
    t.action, t.cron, t.instruction, t.chat_key, t.params, t.timeout_sec, t.retries, t.send_via,
    t.receiver, t.notify_on, t.raw_notify, t.recipients ?? null, t.enabled,
    t.created_by, t.origin ?? null, t.webOperatorId ?? null,
  ])
}

interface RunBinding {
  source: string | undefined
  signature: string
}

export class TaskRunner {
  meta: TaskMeta = { timezone: DEFAULT_TIMEZONE, tick_sec: DEFAULT_TICK_SEC }
  tasks: Task[] = []
  private state: { tasks: Record<string, TaskState> } = { tasks: {} }
  private running = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private mtimes = new Map<string, number>()
  /** 上次成功解析时“文件 → 任务 id”的归属（文件被删时同步清掉）。 */
  private fileTaskIds = new Map<string, string[]>()
  /** 来源随加载出的任务实例保留，热重载不改变已排队任务的来源。 */
  private readonly taskSources = new WeakMap<Task, string>()
  /** 最近一次加载中解析失败的文件（这些文件的任务只是暂时读不到，不能当删除）。 */
  private failedFiles = new Set<string>()
  readonly inflight = new Set<Promise<void>>()

  constructor(private readonly o: TaskRunnerOptions) {
    this.reloadTasks()
  }

  private now(): Date {
    return this.o.now ? this.o.now() : new Date()
  }

  private sleep(ms: number): Promise<void> {
    return this.o.sleep ? this.o.sleep(ms) : new Promise((r) => setTimeout(r, ms))
  }

  get tickSec(): number {
    const n = Number(this.meta.tick_sec)
    if (!Number.isFinite(n)) return DEFAULT_TICK_SEC
    return Math.min(3600, Math.max(5, Math.floor(n)))
  }

  /** 计算 next_run 的本地时间串；cron/时区算不出来时返回 null（调用方跳过该任务，不抛）。 */
  private safeNextLocal(t: Task, base: Date, where: string): string | null {
    const next = safeNextRunAfter(t.cron, base, this.meta.timezone)
    if (!next) {
      log("调度", `${where}：任务 ${t.id} 的 cron/timezone 无法计算下次执行（cron='${t.cron}' timezone='${this.meta.timezone}'），已跳过该任务的调度`)
      return null
    }
    return toLocalIso(next, this.meta.timezone)
  }

  private st(id: string): TaskState {
    return (this.state.tasks[id] ??= {})
  }

  /**
   * 读调度状态并做结构清洗：状态文件被手工改坏（tasks 为 null/数组、条目为 null）时
   * 回退空状态或丢弃坏条目，绝不让 start/tick/checkReload 抛错把进程带走。
   */
  private loadState(): void {
    const data = readJsonFile<unknown>(this.o.statePath, {})
    if (!isPlainObject(data)) {
      log("调度", `调度状态文件不是 JSON 对象，已回退空状态: ${this.o.statePath}`)
      this.state = { tasks: {} }
      return
    }
    if (data.tasks === undefined) {
      this.state = { tasks: {} }
      return
    }
    if (!isPlainObject(data.tasks)) {
      log("调度", `调度状态文件的 tasks 不是对象（${Array.isArray(data.tasks) ? "数组" : String(data.tasks)}），已回退空状态: ${this.o.statePath}`)
      this.state = { tasks: {} }
      return
    }
    const tasks: Record<string, TaskState> = {}
    for (const [id, raw] of Object.entries(data.tasks)) {
      if (!isPlainObject(raw)) {
        log("调度", `调度状态文件里任务 ${id} 的状态不是对象，已丢弃该条`)
        continue
      }
      const entry: TaskState = {}
      if (typeof raw.next_run === "string") entry.next_run = raw.next_run
      if (typeof raw.last_fired_at === "string") entry.last_fired_at = raw.last_fired_at
      if (typeof raw.last_status === "string") entry.last_status = raw.last_status
      if (typeof raw.last_duration_ms === "number" && Number.isFinite(raw.last_duration_ms)) entry.last_duration_ms = raw.last_duration_ms
      if (typeof raw.last_report === "string") entry.last_report = raw.last_report
      tasks[id] = entry
    }
    this.state = { tasks }
  }

  private saveState(): void {
    if (!this.o.dryRun) writeJsonFile(this.o.statePath, this.state)
  }

  reloadTasks(): void {
    const loaded = loadAllTasksDetailed(this.o.taskFiles)
    this.meta = loaded.meta
    this.tasks = loaded.tasks
    this.failedFiles = loaded.failedFiles
    for (const task of loaded.tasks) {
      const source = loaded.taskSources.get(task.id)
      if (source !== undefined) this.taskSources.set(task, source)
    }
    // 解析失败的文件保留上一次成功加载的归属，供 checkReload 判定“任务没被删，只是文件坏了”。
    for (const [file, ids] of loaded.fileTaskIds) this.fileTaskIds.set(file, ids)
    for (const file of [...this.fileTaskIds.keys()]) {
      if (!this.o.taskFiles.includes(file) || !existsSync(file)) this.fileTaskIds.delete(file)
    }
  }

  private fileStamp(f: string): number {
    return existsSync(f) ? statSync(f).mtimeMs : -1
  }

  /**
   * 监听文件变化则重载；新任务立即算 next_run，已删任务清状态并回写。
   *
   * 关键区分：文件**被删除**才清理其任务状态；文件还在但解析失败时，该文件原先声明的任务
   * 只是暂时读不到，必须保留 state（last_fired_at/next_run），否则文件修好后补跑信息就丢了。
   */
  checkReload(): boolean {
    let changed = false
    for (const f of this.o.watchFiles ?? []) {
      const m = this.fileStamp(f)
      if (this.mtimes.get(f) !== m) {
        this.mtimes.set(f, m)
        changed = true
      }
    }
    if (!changed) return false
    const before = new Set(this.tasks.map((t) => t.id))
    const prevFailed = new Set(this.failedFiles)
    const prevFileTaskIds = new Map(this.fileTaskIds)
    this.reloadTasks()
    const now = this.now()
    // 解析失败的文件里的任务：保留状态；文件恢复后其中的任务再按 last_fired_at 补跑。
    const retainedIds = new Set<string>()
    for (const f of this.failedFiles) for (const id of this.fileTaskIds.get(f) ?? []) retainedIds.add(id)
    const recoveredIds = new Set<string>()
    for (const f of prevFailed) {
      if (this.failedFiles.has(f)) continue
      for (const id of this.fileTaskIds.get(f) ?? []) recoveredIds.add(id)
    }
    // 上次加载失败、这次文件已经不在了：也算真正删除，必须清掉它的残留 state。
    const droppedFileIds = new Set<string>()
    for (const [f, ids] of prevFileTaskIds) {
      if (!this.o.taskFiles.includes(f) || !existsSync(f)) for (const id of ids) droppedFileIds.add(id)
    }
    for (const t of this.tasks) {
      const s = this.st(t.id)
      if (!s.next_run) {
        const nextRun = this.safeNextLocal(t, now, "热重载")
        if (nextRun) s.next_run = nextRun
      }
    }
    const after = new Set(this.tasks.map((t) => t.id))
    const removed = [
      ...before,
      ...droppedFileIds,
    ].filter((id) => !after.has(id) && !retainedIds.has(id)).sort()
    const retained = [...before].filter((id) => !after.has(id) && retainedIds.has(id)).sort()
    for (const id of removed) delete this.state.tasks[id]
    this.saveState()
    const added = this.tasks.map((t) => t.id).filter((id) => !before.has(id)).sort()
    const newlyAdded = added.filter((id) => !recoveredIds.has(id))
    const recovered = added.filter((id) => recoveredIds.has(id))
    const addedText = newlyAdded.length ? `新增任务: ${newlyAdded.join(", ")}` : `共 ${this.tasks.length} 个任务`
    const removedText = removed.length ? `；清理已删除任务状态: ${removed.join(", ")}` : ""
    const retainedText = retained.length ? `；文件解析失败，保留任务状态: ${retained.join(", ")}` : ""
    const recoveredText = recovered.length ? `；文件已恢复，任务继续: ${recovered.join(", ")}` : ""
    log("调度", `热重载完成，${addedText}${removedText}${retainedText}${recoveredText}`)
    // 文件修好后，之前停摆且仍在补跑窗口内的任务立即补跑一次（否则要等下一轮 tick）。
    for (const t of this.tasks) {
      if (!recoveredIds.has(t.id) || before.has(t.id)) continue
      if (this.catchupDue(t, now)) {
        log("调度", `${t.id} 文件恢复，立即补跑（延迟 ${this.catchupGap(t, now)}s）`)
        this.spawn(t, "catchup")
      }
    }
    return true
  }

  /** 计算“上次应执行时间”与现在的秒差；不满足补跑条件返回 null（只读状态，不写）。 */
  private catchupGap(t: Task, now: Date): number | null {
    if (!t.enabled || !t.catchup) return null
    const last = fromLocalIso(this.st(t.id).last_fired_at ?? "", this.meta.timezone)
    if (!last) return null
    const expected = safeNextRunAfter(t.cron, last, this.meta.timezone)
    if (!expected) {
      log("调度", `${t.id} 的 cron/timezone 无法计算漏跑时间（cron='${t.cron}'），跳过补跑`)
      return null
    }
    if (expected > now) return null
    const gap = (now.getTime() - expected.getTime()) / 1000
    if (gap > t.catchup_window_sec) {
      log("调度", `${t.id} 漏跑 ${Math.floor(gap)}s 超出补跑窗口，跳过补跑`)
      return null
    }
    return Math.floor(gap)
  }

  private catchupDue(t: Task, now: Date): boolean {
    return this.catchupGap(t, now) !== null
  }

  planCatchup(now: Date): Task[] {
    const due: Task[] = []
    for (const t of this.tasks) {
      const gap = this.catchupGap(t, now)
      if (gap === null) continue
      log("调度", `${t.id} 漏跑，立即补跑（延迟 ${gap}s）`)
      due.push(t)
    }
    return due
  }

  /** 启动：读状态 → 初始化 next_run → 补跑 → 周期 tick。 */
  start(): void {
    this.loadState()
    for (const f of this.o.watchFiles ?? []) this.mtimes.set(f, this.fileStamp(f))
    const now = this.now()
    for (const t of this.tasks) {
      const s = this.st(t.id)
      if (!s.next_run) {
        const nextRun = this.safeNextLocal(t, now, "启动")
        if (!nextRun) continue
        s.next_run = nextRun
      }
      log("调度", `任务 ${t.id} enabled=${t.enabled} cron='${t.cron}' next=${s.next_run}`)
    }
    this.saveState()
    for (const t of this.planCatchup(now)) this.spawn(t, "catchup")
    this.timer = setInterval(() => {
      try {
        this.checkReload()
      } catch (e) {
        log("调度", `热重载异常（已忽略，下轮继续）: ${(e as Error)?.message ?? String(e)}`)
      }
      void this.tick(this.now()).catch((e) => log("调度", `调度 tick 异常（已忽略，下轮继续）: ${(e as Error)?.message ?? String(e)}`))
    }, this.tickSec * 1000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private spawn(t: Task, trigger: "cron" | "catchup"): void {
    const p = this.runTask(t, trigger)
      .catch((e) => log("调度", `${t.id} 执行流程异常（已忽略）: ${(e as Error)?.message ?? String(e)}`))
      .finally(() => this.inflight.delete(p))
    this.inflight.add(p)
  }

  async tick(now: Date): Promise<void> {
    for (const t of this.tasks) {
      if (!t.enabled) continue
      const s = this.st(t.id)
      const nxt = fromLocalIso(s.next_run ?? "", this.meta.timezone) ?? safeNextRunAfter(t.cron, now, this.meta.timezone)
      if (!nxt) {
        log("调度", `tick：任务 ${t.id} 的 cron/timezone 无法计算下次执行（cron='${t.cron}'），已跳过该任务`)
        continue
      }
      if (now < nxt) continue
      const nextRun = this.safeNextLocal(t, now, "tick")
      if (!nextRun) continue
      // 先推进并落盘，避免同一分钟重复触发
      s.next_run = nextRun
      this.saveState()
      this.spawn(t, "cron")
    }
  }

  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  /** 策略接线状态：未传 accessPolicy=旧独立单测（无闸门、无受控投递）。绝不抛错。 */
  private policyState(): { wired: boolean; policy: AccessPolicy | null } {
    const getter = this.o.accessPolicy
    if (!getter) return { wired: false, policy: null }
    try {
      return { wired: true, policy: getter() ?? null }
    } catch (e) {
      log("调度", `accessPolicy 读取失败，按未配置处理: ${String(e)}`)
      return { wired: true, policy: null }
    }
  }

  /**
   * 系统任务表来源（治理态身份不信任的文件集合）。按真实装配（bot/assemble.ts 传入
   * schedulerPaths.loadFiles）确证：共享模式 [系统任务表, 用户任务表]（用户表恒排最后）、
   * 隔离模式 [用户任务表]——故未显式指定时按“除最后一个文件外均为系统表”推导（宁紧勿松）。
   */
  private systemFileSet(): Set<string> {
    const files = this.o.taskFiles.length > 1 ? this.o.taskFiles.slice(0, -1) : []
    return new Set(files.map((f) => path.resolve(f)))
  }

  /** 治理态执行闸门（按**来源** fail-closed）：系统任务表来源的任务不采信行内身份字段
   *  （origin/created_by/creator_role/webOperatorId——系统表不是可信登记入口），
   *  仅允许受控内置无通知动作；用户任务表来源按 gateTask 核实标记。 */
  private governedGate(policy: AccessPolicy | null, t: { action?: unknown } & Parameters<typeof taskIdentityOf>[0], source: string): TaskGate {
    if (this.systemFileSet().has(path.resolve(source))) {
      if (SAFE_BUILTIN_ACTIONS.has(String(t.action ?? ""))) return { allowed: true, owner: null, note: "", pauseStatus: "skipped_owner" }
      return {
        allowed: false, owner: null, pauseStatus: "skipped_owner", code: "source_not_trusted",
        note: `任务来自系统任务表（${source || "?"}）：系统表不是可信登记入口，行内身份字段不作为可信依据，仅允许受控内置无通知动作`,
      }
    }
    return gateTask(policy, t)
  }

  /**
   * 运行绑定校验（首次执行/重试/投递/逐片 recheck 共用）：重读任务表，要求当前任务
   * ① 仍存在（task_deleted）、② 闸门（身份/来源/能力）通过、③ 仍启用（task_paused）、
   * ④ 与本次运行的**定义快照**完全一致——执行/投递定义（action/instruction/cron/params/
   * timeout/retries/recipients/notify_on/raw_notify/receiver/send_via）与身份
   * （created_by/origin/webOperatorId）及生效来源均未变化（definition_changed）。
   * 任一不满足即停止旧执行/后续通知：invoke 排队用本次运行的快照定义，不用新定义改派旧结果；
   * label 等展示字段不进快照，正常 label-only 编辑不影响运行。
   */
  private runBindGate(t: Task, binding: RunBinding): TaskGate {
    const cur = this.currentTaskOf(t.id)
    if (!cur) {
      return { allowed: false, owner: null, pauseStatus: "skipped_owner", code: "task_deleted", note: `任务 ${t.id} 已从任务表消失，停止本次执行/投递` }
    }
    const gate = this.governedGate(this.policyState().policy, cur.task, cur.source)
    if (!gate.allowed) return gate
    if (!cur.task.enabled) {
      return { allowed: false, owner: gate.owner, pauseStatus: "skipped_owner", code: "task_paused", note: `任务 ${t.id} 已被暂停，停止本次执行/投递` }
    }
    if (runSignatureOf(cur.task) !== binding.signature || cur.source !== binding.source) {
      return { allowed: false, owner: gate.owner, pauseStatus: "skipped_owner", code: "definition_changed", note: `任务 ${t.id} 定义或来源与本次运行快照不一致，停止执行/投递（不用新定义改派旧结果）` }
    }
    return gate
  }

  /** 重读当前任务与其生效来源；无法核实来源也不继续旧运行。 */
  private currentTaskOf(id: string): { task: Task; source: string } | null {
    try {
      const loaded = loadAllTasksDetailed(this.o.taskFiles)
      const task = loaded.tasks.find((x) => x.id === id)
      const source = loaded.taskSources.get(id)
      return task && source !== undefined ? { task, source } : null
    } catch (e) {
      log("调度", `重读任务表失败，按任务已删除处理: ${String(e)}`)
      return null
    }
  }

  private async invoke(t: Task, instruction: string, owner: string | null): Promise<string> {
    const kwargs: Record<string, unknown> = { ...t.params }
    if (t.action === "agent") {
      if (this.o.accessPolicy) {
        // 新策略接线：Agent 槽按 owner+任务身份强隔离，不信任手填 chat_key；
        // 角色由执行时当前策略重算（makeAgentAction 内），不信任存量 creator_role 快照。
        Object.assign(kwargs, { instruction, task_id: t.id, owner: owner ?? "", task_timeout: t.timeout_sec })
      } else {
        // 携带创建人身份与角色快照：延后执行沿用当初下发人的角色（说明书 §2.3）
        Object.assign(kwargs, { instruction, chat_key: t.chat_key, task_timeout: t.timeout_sec, created_by: t.created_by, creator_role: t.creator_role })
      }
    }
    const fn = this.o.actions[t.action]
    if (!fn) throw new Error(`KeyError: 未注册的动作: ${t.action}`)
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new TimeoutError()), (t.timeout_sec + 30) * 1000)
    })
    try {
      return await Promise.race([Promise.resolve().then(() => fn(kwargs)), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /** 落一条执行记录；未配置 runsPath 时只更新状态（旧调用方兼容）。写失败不影响任务。 */
  private async writeRun(record: SchedulerRunRecord): Promise<void> {
    if (!this.o.runsPath) return
    try {
      await appendSchedulerRun(this.o.runsPath, record)
    } catch (e) {
      log("调度", `${record.task_id} 执行记录写入失败（不影响任务）: ${(e as Error)?.message ?? String(e)}`)
    }
  }

  /** 成功后的多收件人私聊投递（旧接线）：逐个 try/catch；任务失败/超时则全部 skipped。 */
  private async deliver(t: Task, status: string, result: string, recipients: string[]): Promise<RunRecipientRecord[]> {
    if (status !== "ok") {
      log("调度", `${t.id} 本次未成功（${status}），跳过 ${recipients.length} 个收件人投递`)
      return recipients.map((id) => ({ id, status: "skipped" as const }))
    }
    const body = (result || "").trim() || "（本次任务无输出）"
    const records: RunRecipientRecord[] = []
    for (const id of recipients) {
      try {
        const ok = await this.o.messenger.sendTo(body, { type: "private", id })
        if (ok) records.push({ id, status: "sent" })
        else records.push({ id, status: "failed", error: "发送未成功" })
      } catch (e) {
        records.push({ id, status: "failed", error: String(e) })
      }
    }
    const sent = records.filter((r) => r.status === "sent").length
    log("调度", `${t.id} 收件人投递 ${sent}/${records.length} 成功`)
    return records
  }

  /** 投递目标：结构化 recipients 优先；未写结构化字段的存量任务兼容解析指令「收件人：」行。 */
  private deliveryTargets(t: Task): string[] {
    return t.recipients ?? parseInstructionRecipients(t.instruction).recipients
  }

  /** 只向本次运行的收件人投递；发送前、逐片均确认任务与本次运行快照一致。 */
  private async deliverGoverned(t: Task, binding: RunBinding, status: string, result: string, durationMs: number): Promise<RunRecipientRecord[]> {
    const gate = this.runBindGate(t, binding)
    const targets = this.deliveryTargets(t)
    if (targets.length) {
      if (status !== "ok") {
        log("调度", `${t.id} 本次未成功（${status}），跳过 ${targets.length} 个收件人投递`)
        return targets.map((id) => ({ id, status: "skipped" as const }))
      }
      if (!gate.allowed || !gate.owner) {
        if (gate.code === "task_deleted") {
          log("调度", `${t.id} 执行期间已删除，投递中止（不沿用旧收件名单）`)
          return []
        }
        const reason = gate.code ?? (gate.owner ? "push_not_allowed" : taskIdentityOf(t, this.policyState().policy).reason)
        log("调度", `${t.id} 投递中止：${gate.note || "任务无可信主身份"}`)
        return targets.map((id) => ({ id, status: "denied" as const, reason }))
      }
      const body = (result || "").trim() || "（本次任务无输出）"
      const recheck = (): boolean => this.runBindGate(t, binding).allowed
      const records: RunRecipientRecord[] = []
      for (const o of (await this.o.messenger.push(body, targets, gate.owner, "scheduled", recheck)).outcomes) {
        if (o.ok) records.push({ id: o.recipient, status: "sent" })
        else if (o.reason === "send_failed") records.push({ id: o.recipient, status: "failed", error: "发送未成功" })
        else records.push({ id: o.recipient, status: "denied", reason: o.reason })
      }
      const sent = records.filter((r) => r.status === "sent").length
      log("调度", `${t.id} 收件人投递 ${sent}/${records.length} 成功`)
      return records
    }
    // 无收件人：沿用 notify_on / raw_notify 单发通知语义，目标一律经 push 授权（群目标=零帧）。
    if (t.notify_on === "never") return []
    if (t.notify_on === "failure" && status === "ok") return []
    const receiver = t.receiver as Receiver
    if (!receiver?.id) return []
    if (receiver.type === "group") {
      // 显式 group receiver 不压成字符串再校验：即使其 id 形似工号也一律零帧（群不是可投递目标）
      log("调度", `${t.id} 通知目标为显式 group receiver（${receiver.id}），不投递（零帧）`)
      return []
    }
    let text: string
    if (t.raw_notify && status === "ok") {
      text = (result || "").trim()
      if (!text) return []
    } else {
      let head = `${status === "ok" ? "✅" : "❌"}【定时任务】${t.id} ${status}`
      if (t.label) head += `（${t.label}）`
      text = `${head}\n耗时 ${durationMs}ms\n${result || "（无输出）"}`
    }
    if (!gate.owner) {
      log("调度", `${t.id} 通知中止：${gate.note || "任务无可信主身份"}`)
      return []
    }
    const recheck = (): boolean => this.runBindGate(t, binding).allowed
    try {
      const o = (await this.o.messenger.push(text, receiver.id, gate.owner, "scheduled", recheck)).outcomes[0]
      if (!o) return []
      if (o.ok) return [{ id: o.recipient, status: "sent" }]
      if (o.reason === "send_failed") return [{ id: o.recipient, status: "failed", error: "发送未成功" }]
      return [{ id: o.recipient, status: "denied", reason: o.reason }]
    } catch (e) {
      log("调度", `${t.id} 报告发送失败: ${String(e)}`)
      return [{ id: receiver.id, status: "failed", error: String(e) }]
    }
  }

  async runTask(t: Task, trigger: "cron" | "catchup" = "cron"): Promise<void> {
    const s = this.st(t.id)
    const parsed = parseInstructionRecipients(t.instruction)
    const invalid = parsed.errors.length ? `（收件人行忽略: ${parsed.errors.join("；")}）` : ""
    if (this.running.has(t.id)) {
      log("调度", `${t.id} 上一轮未结束，跳过本轮（skipped_overlap）${invalid}`)
      s.last_status = "skipped_overlap"
      this.saveState()
      const at = toLocalIso(this.now(), this.meta.timezone)
      await this.writeRun({
        run_id: newRunId(this.now()), task_id: t.id, label: t.label, fired_at: at, finished_at: at,
        duration_ms: 0, status: "skipped_overlap", attempts: 0, trigger,
        result: "上一轮未结束，跳过本轮", recipients: [], delivery_status: "none",
      })
      return
    }
    this.running.add(t.id)
    try {
      const started = Date.now()
      const firedAt = toLocalIso(this.now(), this.meta.timezone)
      s.last_fired_at = firedAt
      this.saveState()
      const binding: RunBinding | null = this.o.accessPolicy === undefined
        ? null
        : { source: this.taskSources.get(t), signature: runSignatureOf(t) }
      let owner: string | null = binding ? null : (t.created_by || null)
      if (binding) {
        const gate = this.runBindGate(t, binding)
        if (!gate.allowed) {
          const pauseStatus = gate.pauseStatus
          Object.assign(s, { last_status: pauseStatus, last_duration_ms: 0, last_report: gate.note })
          this.saveState()
          log("调度", `⏸ ${t.id} ${gate.note}`)
          await this.writeRun({
            run_id: newRunId(this.now()), task_id: t.id, label: t.label, fired_at: firedAt,
            finished_at: toLocalIso(this.now(), this.meta.timezone), duration_ms: 0,
            status: pauseStatus, attempts: 0, trigger, result: gate.note, recipients: [], delivery_status: "none",
          })
          return
        }
        owner = gate.owner
      }
      log("调度", `▶ 开始执行 ${t.id}（action=${t.action}${owner ? ` owner=${owner}` : ""}）${invalid}`)
      let result = ""
      let status: SchedulerRunRecord["status"] = "ok"
      let attempts = 0
      for (let attempt = 1; ; attempt++) {
        attempts = attempt
        if (binding) {
          // 每次尝试（含重试）都按运行绑定复检：重读任务表 + 最新策略（身份/来源/能力 + 仍启用 + 定义快照一致）
          const gate = this.runBindGate(t, binding)
          if (!gate.allowed) {
            status = gate.pauseStatus
            result = gate.note
            owner = gate.owner
            log("调度", `⏸ ${t.id} 第 ${attempt} 次尝试前停止执行: ${gate.note}`)
            break
          }
          owner = gate.owner
        }
        try {
          result = await this.invoke(t, parsed.cleanedInstruction, owner)
          status = "ok"
          break
        } catch (e) {
          if (e instanceof TimeoutError) {
            status = "timeout"
            result = `执行超时（>${t.timeout_sec}s）`
          } else {
            status = "failed"
            const err = e as Error
            result = err.message?.startsWith("KeyError") ? err.message : `${err.name}: ${err.message}`
          }
        }
        log("调度", `${t.id} 第 ${attempt} 次失败: ${result}`)
        if (status === "timeout") break // 超时不重试：旧调用可能仍在执行
        if (attempt > t.retries) break
        await this.sleep(Math.min(2 ** attempt, 30) * 1000)
      }
      const duration = Date.now() - started
      Object.assign(s, { last_status: status, last_duration_ms: duration, last_report: (result || "").slice(0, 1000) })
      this.saveState()
      log("调度", `■ ${t.id} 结束 status=${status} 耗时 ${duration}ms`)
      // 有收件人：成功则逐个私聊（不再走 receiver 单发）；无收件人：沿用旧 notify_on / raw_notify 行为。
      // 新策略接线一律走受控投递（发送前重取当前任务与最新策略，任务已删/改或撤权不沿用旧收件名单）。
      let recipients: RunRecipientRecord[] = []
      if (binding) recipients = await this.deliverGoverned(t, binding, status, result, duration)
      else if (parsed.recipients.length) recipients = await this.deliver(t, status, result, parsed.recipients)
      else await this.notify(t, status, result, duration)
      await this.writeRun({
        run_id: newRunId(this.now()), task_id: t.id, label: t.label, fired_at: firedAt,
        finished_at: toLocalIso(this.now(), this.meta.timezone), duration_ms: duration,
        status, attempts, trigger, result, recipients, delivery_status: deliveryStatusOf(recipients),
      })
    } finally {
      this.running.delete(t.id)
    }
  }

  /** 旧接线的单发通知（notify_on/raw_notify 语义）；新策略接线走 deliverGoverned 的 push 校验路径。 */
  private async notify(t: Task, status: string, result: string, durationMs: number): Promise<void> {
    if (t.notify_on === "never") return
    if (t.notify_on === "failure" && status === "ok") return
    const receiver = t.receiver as Receiver
    if (!receiver?.id) return
    let text: string
    if (t.raw_notify && status === "ok") {
      text = (result || "").trim()
      if (!text) return
    } else if (receiver.type === "group") {
      text = status !== "ok" ? `⚠️ 定时任务「${t.label || t.id}」本次未正常完成，详情已另行通知管理员。` : result || "（本次任务无输出）"
    } else {
      let head = `${status === "ok" ? "✅" : "❌"}【定时任务】${t.id} ${status}`
      if (t.label) head += `（${t.label}）`
      text = `${head}\n耗时 ${durationMs}ms\n${result || "（无输出）"}`
    }
    try {
      await this.o.messenger.sendTo(text, receiver)
    } catch (e) {
      log("调度", `${t.id} 报告发送失败: ${String(e)}`)
    }
  }

  status(): Array<Task & { state: TaskState }> {
    return this.tasks.map((t) => ({ ...t, state: { ...this.st(t.id) } }))
  }
}
