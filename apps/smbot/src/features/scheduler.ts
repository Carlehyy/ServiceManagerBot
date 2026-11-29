/**
 * 定时调度（对拍 eabot/scheduler.py TaskRunner）：
 * 任务表校验 → 启动补跑（catchup 窗口内）→ tick 推进 next_run 并落盘 → 单任务互斥（skipped_overlap）
 * → 超时不重试（防重复副作用）/ 失败按 retries 指数退避 → 按 notify_on / raw_notify 发送结果。
 *
 * v1 增补：
 * - 任务内容里的「收件人：a,b」行决定成功后的私聊对象（多收件人逐个发送，失败不影响任务状态）；
 * - 每次执行（含 skipped_overlap）追加一条 scheduler_runs.jsonl 执行记录（结果全文/耗时/投递明细）；
 * - 热重载时清理已删除任务的状态，避免 state 文件残留。
 */
import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { Cron } from "croner"
import { log } from "../logger.js"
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
      for (const t of ts) merged.set(t.id, t)
    } catch (e) {
      failedFiles.add(f)
      log("调度", `跳过 ${path.basename(f)}: ${(e as Error).message}`)
    }
  }
  return { meta, tasks: [...merged.values()], failedFiles, fileTaskIds }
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
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  dryRun?: boolean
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

  private async invoke(t: Task, instruction: string): Promise<string> {
    const kwargs: Record<string, unknown> = { ...t.params }
    // 携带创建人身份与角色快照：延后执行沿用当初下发人的角色（说明书 §2.3）
    if (t.action === "agent") Object.assign(kwargs, { instruction, chat_key: t.chat_key, task_timeout: t.timeout_sec, created_by: t.created_by, creator_role: t.creator_role })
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

  /** 成功后的多收件人私聊投递：逐个 try/catch；任务失败/超时则全部 skipped。 */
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
      log("调度", `▶ 开始执行 ${t.id}（action=${t.action}）${invalid}`)
      let result = ""
      let status: SchedulerRunRecord["status"] = "ok"
      let attempts = 0
      for (let attempt = 1; ; attempt++) {
        attempts = attempt
        try {
          result = await this.invoke(t, parsed.cleanedInstruction)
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
      // 有收件人：成功则逐个私聊（不再走 receiver 单发）；无收件人：沿用旧 notify_on / raw_notify 行为
      let recipients: RunRecipientRecord[] = []
      if (parsed.recipients.length) recipients = await this.deliver(t, status, result, parsed.recipients)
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
