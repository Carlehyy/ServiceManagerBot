/**
 * 定时调度（对拍 eabot/scheduler.py TaskRunner）：
 * 任务表校验 → 启动补跑（catchup 窗口内）→ tick 推进 next_run 并落盘 → 单任务互斥（skipped_overlap）
 * → 超时不重试（防重复副作用）/ 失败按 retries 指数退避 → 按 notify_on / raw_notify 发送结果。
 */
import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { Cron } from "croner"
import { log } from "../logger.js"
import type { Messenger, Receiver } from "../chat/sender.js"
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
}

export interface TaskMeta {
  timezone: string
  tick_sec: number
}

export type ActionFn = (kwargs: Record<string, unknown>) => Promise<string> | string

export function isValidCron(expr: string): boolean {
  if (!expr || expr.trim().split(/\s+/).length < 5) return false
  try {
    new Cron(expr, { paused: true })
    return true
  } catch {
    return false
  }
}

export function nextRunAfter(cron: string, base: Date, tz = "Asia/Shanghai"): Date {
  const n = new Cron(cron, { timezone: tz, paused: true }).nextRun(base)
  if (!n) throw new Error(`cron 无下次执行时间: ${cron}`)
  return n
}

function tzOffsetMs(d: Date, tz: string): number {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d)
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value)
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(d.getTime() / 1000) * 1000
}

/** Python isoformat(sep=" ") 的本地时间串（按任务时区）。 */
export function toLocalIso(d: Date, tz = "Asia/Shanghai"): string {
  const local = new Date(d.getTime() + tzOffsetMs(d, tz))
  return local.toISOString().slice(0, 19).replace("T", " ")
}

export function fromLocalIso(s: string, tz = "Asia/Shanghai"): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/.test(s || "")) return null
  const naive = new Date(s.replace(" ", "T").slice(0, 19) + "Z")
  if (Number.isNaN(naive.getTime())) return null
  return new Date(naive.getTime() - tzOffsetMs(naive, tz))
}

function str(v: unknown): string {
  return typeof v === "string" ? v : ""
}

/** 读单个任务文件并校验：缺 id / 重复 id / cron 非法 / 缺 action / agent 缺 instruction 一律抛错。 */
export function loadTaskFile(file: string): [TaskMeta, Task[]] {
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
    })
  }
  return [{ timezone: str(raw.timezone) || "Asia/Shanghai", tick_sec: Number(raw.tick_sec ?? 30) }, tasks]
}

/** 合并多个任务文件：后者同 id 覆盖前者；坏文件只跳过自己。 */
export function loadAllTasks(files: string[]): [TaskMeta, Task[]] {
  const meta: TaskMeta = { timezone: "Asia/Shanghai", tick_sec: 30 }
  const merged = new Map<string, Task>()
  for (const f of files) {
    if (!existsSync(f)) continue
    try {
      const [m, ts] = loadTaskFile(f)
      Object.assign(meta, m)
      for (const t of ts) merged.set(t.id, t)
    } catch (e) {
      log("调度", `跳过 ${path.basename(f)}: ${(e as Error).message}`)
    }
  }
  return [meta, [...merged.values()]]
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
  /** 热重载监听的文件（用户任务表）。 */
  watchFiles?: string[]
  statePath: string
  actions: Record<string, ActionFn>
  messenger: Messenger
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  dryRun?: boolean
}

export class TaskRunner {
  meta: TaskMeta = { timezone: "Asia/Shanghai", tick_sec: 30 }
  tasks: Task[] = []
  private state: { tasks: Record<string, TaskState> } = { tasks: {} }
  private running = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private mtimes = new Map<string, number>()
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
    return Math.max(5, Number(this.meta.tick_sec) || 30)
  }

  private st(id: string): TaskState {
    return (this.state.tasks[id] ??= {})
  }

  private loadState(): void {
    const data = readJsonFile<{ tasks?: Record<string, TaskState> }>(this.o.statePath, {})
    if (data && typeof data.tasks === "object") this.state = { tasks: data.tasks }
  }

  private saveState(): void {
    if (!this.o.dryRun) writeJsonFile(this.o.statePath, this.state)
  }

  reloadTasks(): void {
    ;[this.meta, this.tasks] = loadAllTasks(this.o.taskFiles)
  }

  private fileStamp(f: string): number {
    return existsSync(f) ? statSync(f).mtimeMs : -1
  }

  /** 用户任务文件变化则重载；新任务立即算 next_run，已删任务清状态。 */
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
    this.reloadTasks()
    const now = this.now()
    for (const t of this.tasks) {
      const s = this.st(t.id)
      if (!s.next_run) s.next_run = toLocalIso(nextRunAfter(t.cron, now, this.meta.timezone), this.meta.timezone)
    }
    this.saveState()
    const added = this.tasks.map((t) => t.id).filter((id) => !before.has(id)).sort()
    log("调度", added.length ? `热重载完成，新增任务: ${added.join(", ")}` : `热重载完成，共 ${this.tasks.length} 个任务`)
    return true
  }

  planCatchup(now: Date): Task[] {
    const due: Task[] = []
    for (const t of this.tasks) {
      if (!t.enabled || !t.catchup) continue
      const last = fromLocalIso(this.st(t.id).last_fired_at ?? "", this.meta.timezone)
      if (!last) continue
      const expected = nextRunAfter(t.cron, last, this.meta.timezone)
      if (expected > now) continue
      const gap = (now.getTime() - expected.getTime()) / 1000
      if (gap > t.catchup_window_sec) {
        log("调度", `${t.id} 漏跑 ${Math.floor(gap)}s 超出补跑窗口，跳过补跑`)
        continue
      }
      log("调度", `${t.id} 漏跑，立即补跑（延迟 ${Math.floor(gap)}s）`)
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
      if (!s.next_run) s.next_run = toLocalIso(nextRunAfter(t.cron, now, this.meta.timezone), this.meta.timezone)
      log("调度", `任务 ${t.id} enabled=${t.enabled} cron='${t.cron}' next=${s.next_run}`)
    }
    this.saveState()
    for (const t of this.planCatchup(now)) this.spawn(t)
    this.timer = setInterval(() => {
      this.checkReload()
      void this.tick(this.now())
    }, this.tickSec * 1000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private spawn(t: Task): void {
    const p = this.runTask(t).finally(() => this.inflight.delete(p))
    this.inflight.add(p)
  }

  async tick(now: Date): Promise<void> {
    for (const t of this.tasks) {
      if (!t.enabled) continue
      const s = this.st(t.id)
      const nxt = fromLocalIso(s.next_run ?? "", this.meta.timezone) ?? nextRunAfter(t.cron, now, this.meta.timezone)
      if (now < nxt) continue
      // 先推进并落盘，避免同一分钟重复触发
      s.next_run = toLocalIso(nextRunAfter(t.cron, now, this.meta.timezone), this.meta.timezone)
      this.saveState()
      this.spawn(t)
    }
  }

  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  private async invoke(t: Task): Promise<string> {
    const kwargs: Record<string, unknown> = { ...t.params }
    // 携带创建人身份与角色快照：延后执行沿用当初下发人的角色（说明书 §2.3）
    if (t.action === "agent") Object.assign(kwargs, { instruction: t.instruction, chat_key: t.chat_key, task_timeout: t.timeout_sec, created_by: t.created_by, creator_role: t.creator_role })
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

  async runTask(t: Task): Promise<void> {
    const s = this.st(t.id)
    if (this.running.has(t.id)) {
      log("调度", `${t.id} 上一轮未结束，跳过本轮（skipped_overlap）`)
      s.last_status = "skipped_overlap"
      this.saveState()
      return
    }
    this.running.add(t.id)
    try {
      const started = Date.now()
      s.last_fired_at = toLocalIso(this.now(), this.meta.timezone)
      this.saveState()
      log("调度", `▶ 开始执行 ${t.id}（action=${t.action}）`)
      let result = ""
      let status = "ok"
      for (let attempt = 1; ; attempt++) {
        try {
          result = await this.invoke(t)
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
      await this.notify(t, status, result, duration)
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
