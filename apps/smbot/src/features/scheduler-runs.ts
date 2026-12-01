/**
 * 定时任务执行记录（scheduler_runs.jsonl）：
 * - 每执行一次（含 skipped_overlap 跳过）追加一行 JSON，方便后台按任务查看最近执行；
 * - 追加按文件串行化，避免并发写交错；
 * - 读取容错（坏行跳过），不读整份大 JSON；超过 MAX_RUN_RECORDS 行时原子重写只保留最近 KEPT_RUN_RECORDS 行。
 *
 * 记录里 result 保留结果全文（不截断）；失败/超时记录错误信息。
 * 该文件是「执行历史」，与 scheduler_state.json（下次执行时间）职责不同。
 */
import { randomBytes } from "node:crypto"
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { log } from "../logger.js"

/** 单次执行状态：成功 / 失败 / 超时 / 上一轮未结束跳过 / 新策略下无可信主身份暂停 / 已撤权（无能力）暂停。 */
export type RunStatus = "ok" | "failed" | "timeout" | "skipped_overlap" | "skipped_owner" | "skipped_denied"
/** 单个收件人的投递状态：已发送 / 发送失败 / 未发送（任务失败或超时）/ 策略拒绝（零帧）。 */
export type RecipientDeliveryStatus = "sent" | "failed" | "skipped" | "denied"
/** 整体投递状态：无收件人 / 全部成功 / 部分成功 / 全部失败。 */
export type DeliveryStatus = "none" | "ok" | "partial" | "failed"

export interface RunRecipientRecord {
  id: string
  status: RecipientDeliveryStatus
  /** 仅 status=failed 时记录原因。 */
  error?: string
  /** 仅 status=denied 时记录策略拒绝原因（authorizePush 原因码或身份暂停原因）。 */
  reason?: string
}

export interface SchedulerRunRecord {
  run_id: string
  task_id: string
  label: string
  /** 本地时间（Asia/Shanghai）'YYYY-MM-DD HH:mm:ss'。 */
  fired_at: string
  finished_at: string
  duration_ms: number
  status: RunStatus
  /** 实际尝试次数（含重试；skipped_overlap 为 0）。 */
  attempts: number
  trigger: "cron" | "catchup"
  /** 结果全文（失败/超时为错误信息）。 */
  result: string
  recipients: RunRecipientRecord[]
  delivery_status: DeliveryStatus
}

/** 文件行数上限：超过后只保留最近 KEPT_RUN_RECORDS 行。 */
export const MAX_RUN_RECORDS = 5000
export const KEPT_RUN_RECORDS = 4000

export interface ReadRunsOptions {
  /** 只看某个任务。 */
  taskId?: string
  /** 最多返回条数（默认 50，最多 500）。 */
  limit?: number
}

export function newRunId(now: Date = new Date()): string {
  return `run_${now.getTime().toString(36)}_${randomBytes(3).toString("hex")}`
}

/** 由收件人投递明细汇总整体投递状态。 */
export function deliveryStatusOf(recipients: RunRecipientRecord[]): DeliveryStatus {
  if (!recipients || recipients.length === 0) return "none"
  const sent = recipients.filter((r) => r.status === "sent").length
  if (sent === recipients.length) return "ok"
  return sent > 0 ? "partial" : "failed"
}

// 每个文件的追加链与已知行数（行数只用于判断是否需要裁剪，进程内缓存）。
const chains = new Map<string, Promise<void>>()
const counts = new Map<string, number>()

async function countLines(file: string): Promise<number> {
  try {
    const text = await readFile(file, "utf8")
    return text.split("\n").filter((l) => l.trim()).length
  } catch {
    return 0
  }
}

async function rewriteAtomically(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  await writeFile(tmp, text, "utf8")
  await rename(tmp, file)
}

async function trimIfNeeded(file: string): Promise<void> {
  const lines = (await readFile(file, "utf8")).split(/\r?\n/).filter((l) => l.trim())
  if (lines.length <= MAX_RUN_RECORDS) {
    counts.set(file, lines.length)
    return
  }
  const kept = lines.slice(-KEPT_RUN_RECORDS)
  await rewriteAtomically(file, kept.join("\n") + "\n")
  counts.set(file, kept.length)
  log("调度", `执行记录超过 ${MAX_RUN_RECORDS} 条，已裁剪为最近 ${KEPT_RUN_RECORDS} 条: ${path.basename(file)}`)
}

async function doAppend(file: string, record: SchedulerRunRecord): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, JSON.stringify(record) + "\n", "utf8")
  const known = counts.get(file)
  let n: number
  if (known === undefined) n = await countLines(file)
  else {
    n = known + 1
    counts.set(file, n)
  }
  if (n > MAX_RUN_RECORDS) await trimIfNeeded(file)
}

/** 追加一条执行记录；同一文件串行写入。写失败只记日志，不影响任务本身。 */
export function appendSchedulerRun(file: string, record: SchedulerRunRecord): Promise<void> {
  const prev = chains.get(file) ?? Promise.resolve()
  const next = prev.then(() => doAppend(file, record)).catch((e: unknown) => {
    log("调度", `执行记录写入失败 ${path.basename(file)}: ${String(e)}`)
  })
  chains.set(file, next)
  void next.finally(() => {
    if (chains.get(file) === next) chains.delete(file)
  })
  return next
}

/** 读取执行记录（容错：坏行/非对象行跳过）；返回最近的在最前。 */
export async function readSchedulerRuns(file: string, opts: ReadRunsOptions = {}): Promise<SchedulerRunRecord[]> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch {
    return []
  }
  const limit = Math.min(500, Math.max(1, Number(opts.limit ?? 50) || 50))
  const out: SchedulerRunRecord[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue
    const rec = obj as SchedulerRunRecord
    if (typeof rec.run_id !== "string" || typeof rec.task_id !== "string") continue
    if (opts.taskId && rec.task_id !== opts.taskId) continue
    out.push(rec)
  }
  return out.reverse().slice(0, limit)
}
