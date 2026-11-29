/**
 * 后台「定时任务」API（挂在 /api/admin 下，沿用 preHandler 的 Cookie / Bearer 登录校验）。
 *
 * 约定（定时任务 v1）：
 * - GET   /api/admin/schedule          概览：系统/用户任务表、调度状态、文件路径、数据模式、调度器开关、系统表可写标记
 * - PUT   /api/admin/schedule          只接受 { system }：整体替换系统任务表（仅 shared 模式可写；保留未知顶层字段）
 * - POST  /api/admin/schedule/tasks    新建用户任务（默认值 + 校验 + 审计）
 * - PATCH /api/admin/schedule/tasks/:id  修改用户任务（系统任务 409、id 不存在 404）
 * - DELETE /api/admin/schedule/tasks/:id 删除用户任务（系统任务 409、id 不存在 404）
 * - POST  /api/admin/schedule/preview  预览接下来 3 次执行时间与「收件人：」解析结果
 * - GET   /api/admin/schedule/runs     执行记录（最新在前，可按 taskId 过滤）
 *
 * 用户任务表、调度状态与执行记录一律走 runtimeDataPath：隔离模式落在 data/smbot-dev/，
 * 绝不写现网 data/；系统任务表按 data_files 配置解析，且只在 shared 模式允许写。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/loader.js"
import { DATA_DIR_NAME, DATA_FILE_DEFAULTS, assertInside, dataFilePath, dataMode, runtimeDataPath, type DataMode } from "../paths.js"
import { DEFAULT_TICK_SEC, isValidCron, isValidTimeZone, nextRunAfter, toLocalIso } from "../features/scheduler.js"
import { parseInstructionRecipients } from "../features/schedule-recipients.js"
import { readSchedulerRuns } from "../features/scheduler-runs.js"
import type { AdminDeps } from "./routes.js"
import { recordAdminAudit } from "./audit.js"

const TZ = "Asia/Shanghai"
const LABEL_MAX = 80
const INSTRUCTION_MAX = 20000
const TIMEOUT_MIN = 60
const TIMEOUT_MAX = 3600
const RETRIES_MAX = 3
const RUNS_DEFAULT_LIMIT = 50
const RUNS_MAX_LIMIT = 500
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/
/** 新建任务默认值：执行失败的重试与超时按后台可调范围取中值，避免默认值太重。 */
const DEFAULTS = { enabled: true, timeout_sec: 600, retries: 1, catchup_window_sec: 3600 } as const

interface FieldErr { field: string; message: string }

interface Paths {
  mode: DataMode
  system: string
  user: string
  schedulerState: string
  runs: string
}

interface TaskInput {
  label: string
  instruction: string
  cron: string
  enabled: boolean
  timeout_sec: number
  retries: number
  recipients: string[]
}

function dataRel(deps: AdminDeps, key: string): string {
  const files = deps.loader.get<unknown>("data_files", {})
  const raw = files && typeof files === "object" && !Array.isArray(files) ? (files as Record<string, unknown>)[key] : undefined
  // 配置被手工改坏（数字/对象等）时按缺省处理，避免后台概览 500。
  if (typeof raw === "string" && raw.trim()) return raw
  return (DATA_FILE_DEFAULTS as Record<string, string>)[key] || path.join(DATA_DIR_NAME, key)
}

function dataPath(deps: AdminDeps, key: string): string {
  const p = dataFilePath(deps.baseDir, dataRel(deps, key))
  assertInside(deps.baseDir, p)
  return p
}

function envOf(deps: AdminDeps): NodeJS.Dict<string> {
  return deps.env ?? process.env
}

function pathsOf(deps: AdminDeps): Paths {
  const mode = dataMode(envOf(deps) as NodeJS.ProcessEnv)
  return {
    mode,
    system: dataPath(deps, "tasks_system"),
    user: runtimeDataPath(deps.baseDir, "tasks_user", mode),
    schedulerState: runtimeDataPath(deps.baseDir, "scheduler_state", mode),
    runs: runtimeDataPath(deps.baseDir, "scheduler_runs", mode),
  }
}

/** 容错读取：文件不存在/JSON 坏了都回退默认值，后台页面不因现网文件脏而 500。 */
function loadJson(file: string, fallback: unknown): unknown {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

function tasksOf(root: unknown): Array<Record<string, unknown>> {
  if (!isObject(root)) return []
  const tasks = root.tasks
  return Array.isArray(tasks) ? tasks.filter(isObject) : []
}

function userRoot(file: string): Record<string, unknown> {
  const raw = loadJson(file, { tasks: [] })
  return isObject(raw) ? raw : { tasks: [] }
}

/** 审计操作人：登录会话用用户名；Bearer 令牌方式只记固定标识（绝不记录令牌值本身）。 */
function operatorOf(req: FastifyRequest): string {
  return req.authUser?.username || "bearer-token"
}

function fail(reply: FastifyReply, code: 400 | 404 | 409, message: string, fields?: FieldErr[]) {
  return reply.code(code).send({ ok: false, error: message, ...(fields?.length ? { fields } : {}) })
}

function newTaskId(now = new Date()): string {
  return `web_${now.getTime().toString(36)}_${randomBytes(3).toString("hex")}`
}

function charLen(s: string): number {
  return [...s].length
}

/** 校验创建/更新入参；partial=true 时只校验出现的字段（PATCH）。 */
function validateTaskFields(body: unknown, partial: boolean): { value: Partial<TaskInput>; errors: FieldErr[] } {
  const value: Partial<TaskInput> = {}
  if (!isObject(body)) return { value, errors: [{ field: "body", message: "请求体必须是 JSON 对象" }] }
  const errors: FieldErr[] = []
  const has = (k: string): boolean => body[k] !== undefined && body[k] !== null

  if (!partial || has("label")) {
    const raw = body.label
    const text = typeof raw === "string" ? raw.trim() : ""
    if (!text) errors.push({ field: "label", message: "标题不能为空" })
    else if (charLen(text) > LABEL_MAX) errors.push({ field: "label", message: `标题最长 ${LABEL_MAX} 个字符（当前 ${charLen(text)}）` })
    else value.label = text
  }

  if (!partial || has("instruction")) {
    const raw = body.instruction
    const text = typeof raw === "string" ? raw.trim() : ""
    if (!text) errors.push({ field: "instruction", message: "任务内容不能为空" })
    else if (charLen(text) > INSTRUCTION_MAX) errors.push({ field: "instruction", message: `任务内容最长 ${INSTRUCTION_MAX} 个字符（当前 ${charLen(text)}）` })
    else {
      const parsed = parseInstructionRecipients(text)
      if (parsed.errors.length) errors.push({ field: "instruction", message: parsed.errors.join("；") })
      else {
        value.instruction = text
        value.recipients = parsed.recipients
      }
    }
  }

  if (!partial || has("cron")) {
    const raw = body.cron
    const expr = typeof raw === "string" ? raw.trim() : ""
    if (!expr) errors.push({ field: "cron", message: "频率不能为空" })
    else if (!isValidCron(expr)) errors.push({ field: "cron", message: `cron 表达式非法: '${expr}'` })
    else {
      try {
        nextRunAfter(expr, new Date(), TZ)
        value.cron = expr
      } catch {
        errors.push({ field: "cron", message: `cron 无法计算出下次执行时间: '${expr}'` })
      }
    }
  }

  if (has("enabled")) {
    if (typeof body.enabled !== "boolean") errors.push({ field: "enabled", message: "enabled 必须是布尔值" })
    else value.enabled = body.enabled
  }

  if (has("timeout_sec")) {
    const n = body.timeout_sec
    if (typeof n !== "number" || !Number.isInteger(n) || n < TIMEOUT_MIN || n > TIMEOUT_MAX) {
      errors.push({ field: "timeout_sec", message: `单次超时需为 ${TIMEOUT_MIN}..${TIMEOUT_MAX} 的整数秒` })
    } else value.timeout_sec = n
  }

  if (has("retries")) {
    const n = body.retries
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > RETRIES_MAX) {
      errors.push({ field: "retries", message: `重试次数需为 0..${RETRIES_MAX} 的整数` })
    } else value.retries = n
  }

  return { value, errors }
}

function nextRunsOf(cron: string, count = 3): string[] {
  const out: string[] = []
  let base = new Date()
  for (let i = 0; i < count; i++) {
    const next = nextRunAfter(cron, base, TZ)
    out.push(toLocalIso(next, TZ))
    base = next
  }
  return out
}

/** 系统任务表校验：id 唯一非空、cron 合法、action 非空、agent 必须有 instruction；未知字段原样保留。 */
function validateSystemPayload(input: unknown): { root?: Record<string, unknown>; errors: FieldErr[] } {
  const errors: FieldErr[] = []
  if (!isObject(input)) return { errors: [{ field: "system", message: "system 必须是 JSON 对象" }] }
  if (!Array.isArray(input.tasks)) return { errors: [{ field: "tasks", message: "system.tasks 必须是数组" }] }
  const seen = new Set<string>()
  const tasks: Array<Record<string, unknown>> = []
  input.tasks.forEach((raw, i) => {
    const at = `tasks[${i}]`
    if (!isObject(raw)) {
      errors.push({ field: at, message: "任务必须是 JSON 对象" })
      return
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    if (!id) errors.push({ field: `${at}.id`, message: "任务 id 不能为空" })
    else if (seen.has(id)) errors.push({ field: `${at}.id`, message: `任务 id 重复: ${id}` })
    else seen.add(id)
    const cron = typeof raw.cron === "string" ? raw.cron.trim() : ""
    if (!isValidCron(cron)) errors.push({ field: `${at}.cron`, message: `cron 非法: '${cron}'` })
    const action = typeof raw.action === "string" ? raw.action.trim() : ""
    if (!action) errors.push({ field: `${at}.action`, message: "缺少 action" })
    const instruction = typeof raw.instruction === "string" ? raw.instruction.trim() : ""
    if (action === "agent" && !instruction) errors.push({ field: `${at}.instruction`, message: "agent 任务缺少 instruction" })
    if (id && cron && action) tasks.push({ ...raw, id, cron, action })
  })
  if (errors.length) return { errors }

  const root: Record<string, unknown> = { ...input }
  root.tasks = tasks
  const timezone = root.timezone
  if (timezone !== undefined) {
    // 非法时区会让 croner/Intl 在调度时抛错，必须在落盘前拒绝（后台页面也无法安全渲染下次执行时间）。
    if (!isValidTimeZone(timezone)) {
      return { errors: [{ field: "timezone", message: "timezone 必须是合法的 IANA 时区名（如 Asia/Shanghai、UTC）" }] }
    }
    root.timezone = String(timezone).trim()
  }
  const tick = root.tick_sec
  if (tick !== undefined && (typeof tick !== "number" || !Number.isInteger(tick) || tick < 5 || tick > 3600)) {
    return { errors: [{ field: "tick_sec", message: "tick_sec 必须为 5..3600 的整数秒" }] }
  }
  return { root, errors: [] }
}

/** 同文件串行写：读-改-写在同一把锁里，避免并发请求互相覆盖。 */
const locks = new Map<string, Promise<unknown>>()
function withFileLock<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = locks.get(file) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  locks.set(file, next)
  const cleanup = (): void => {
    if (locks.get(file) === next) locks.delete(file)
  }
  void next.then(cleanup, cleanup)
  return next
}

function writeJsonAtomic(file: string, root: Record<string, unknown>): void {
  atomicWriteText(file, JSON.stringify(root, null, 2) + "\n")
}

function auditWrite(deps: AdminDeps, req: FastifyRequest, action: string, target: string, scope: string, allowed = true): void {
  recordAdminAudit({
    baseDir: deps.baseDir, operator: operatorOf(req), category: "定时任务", action,
    target, scope, allowed,
  })
}

function recipientsScope(recipients: string[]): string {
  return recipients.length ? recipients.join(",") : "无"
}

export async function registerScheduleRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  app.get("/api/admin/schedule", async () => {
    const p = pathsOf(deps)
    const state = loadJson(p.schedulerState, {})
    return {
      ok: true,
      system: loadJson(p.system, { tasks: [] }),
      user: loadJson(p.user, { tasks: [] }),
      state: isObject(state) ? state : {},
      paths: { system: p.system, user: p.user, schedulerState: p.schedulerState, runs: p.runs },
      mode: p.mode,
      schedulerEnabled: envOf(deps).SMBOT_SCHEDULER === "1",
      canWriteSystem: p.mode === "shared",
      userTasksPresent: existsSync(p.user),
    }
  })

  // 系统任务表整体替换：仅 shared 模式；保留 timezone/tick_sec/未知顶层字段，避免只写 tasks 时丢配置。
  app.put("/api/admin/schedule", async (req, reply) => {
    const body = req.body
    if (isObject(body) && body.user !== undefined) {
      auditWrite(deps, req, "schedule-write", "tasks_user", "PUT 不再支持直接写用户任务表（请使用 /tasks 接口）", false)
      return fail(reply, 400, "PUT 不再支持直接写用户任务表，请使用 /api/admin/schedule/tasks 接口")
    }
    if (!isObject(body) || body.system === undefined) {
      auditWrite(deps, req, "schedule-write", "-", "缺少 system，被拒绝", false)
      return fail(reply, 400, "需要 system", [{ field: "system", message: "缺少 system" }])
    }
    const p = pathsOf(deps)
    if (p.mode !== "shared") {
      auditWrite(deps, req, "schedule-write", "tasks", "隔离模式禁止修改系统任务表，被拒绝", false)
      return fail(reply, 409, "隔离模式不能修改系统任务表（需 SMBOT_DATA_MODE=shared）")
    }
    // 先在锁外做纯校验；读-改-写整段进同文件锁，避免并发 PUT 互相覆盖（丢任务/丢未知字段）。
    const { root: input, errors } = validateSystemPayload(body.system)
    if (!input) {
      return fail(reply, 400, errors[0]?.message ?? "系统任务表校验失败", errors)
    }
    return withFileLock(p.system, () => {
      const existing = loadJson(p.system, { tasks: [] })
      const before = tasksOf(existing).length
      // 只在输入里出现的顶层字段覆盖现有值，其余（含未知字段）保留。
      const root: Record<string, unknown> = { ...(isObject(existing) ? existing : {}) }
      for (const [k, v] of Object.entries(input)) root[k] = v
      root.tasks = input.tasks
      // timezone/tick_sec 等既未出现在输入也未出现在旧文件时补默认值；旧文件已有值则原样保留。
      if (!root.timezone) root.timezone = TZ
      if (root.tick_sec === undefined) root.tick_sec = DEFAULT_TICK_SEC
      writeJsonAtomic(p.system, root)
      auditWrite(deps, req, "schedule-write", "tasks", `系统任务 ${before}→${(root.tasks as unknown[]).length} 条；系统任务表已更新`)
      return { ok: true, count: (root.tasks as unknown[]).length }
    })
  })

  app.post("/api/admin/schedule/preview", async (req, reply) => {
    const body = isObject(req.body) ? req.body : {}
    const warnings: string[] = []
    const errors: string[] = []
    let nextRuns: string[] = []
    if (body.cron !== undefined && body.cron !== null) {
      const expr = typeof body.cron === "string" ? body.cron.trim() : ""
      if (!expr) return fail(reply, 400, "频率不能为空", [{ field: "cron", message: "频率不能为空" }])
      if (!isValidCron(expr)) return fail(reply, 400, `cron 表达式非法: '${expr}'`, [{ field: "cron", message: `cron 表达式非法: '${expr}'` }])
      try {
        nextRuns = nextRunsOf(expr)
      } catch {
        return fail(reply, 400, `cron 无法计算出下次执行时间: '${expr}'`, [{ field: "cron", message: "cron 无下次执行时间" }])
      }
    }
    let recipients: string[] = []
    let cleanedInstruction = ""
    if (body.instruction !== undefined && body.instruction !== null) {
      const text = typeof body.instruction === "string" ? body.instruction.trim() : ""
      if (!text) {
        errors.push("任务内容不能为空")
      } else {
        const parsed = parseInstructionRecipients(text)
        recipients = parsed.recipients
        cleanedInstruction = parsed.cleanedInstruction
        warnings.push(...parsed.warnings)
        errors.push(...parsed.errors)
      }
    }
    return { ok: true, nextRuns, recipients, cleanedInstruction, warnings, errors }
  })

  app.get("/api/admin/schedule/runs", async (req, reply) => {
    const q = isObject(req.query) ? req.query : {}
    const taskId = typeof q.taskId === "string" && q.taskId.trim() ? q.taskId.trim() : undefined
    let limit = RUNS_DEFAULT_LIMIT
    if (q.limit !== undefined && q.limit !== null && q.limit !== "") {
      const n = Number(q.limit)
      if (!Number.isInteger(n) || n < 1 || n > RUNS_MAX_LIMIT) {
        return fail(reply, 400, `limit 需为 1..${RUNS_MAX_LIMIT} 的整数`, [{ field: "limit", message: "limit 超出范围" }])
      }
      limit = n
    }
    const runs = await readSchedulerRuns(pathsOf(deps).runs, { taskId, limit })
    return { ok: true, runs, taskId: taskId ?? null, limit }
  })

  app.post("/api/admin/schedule/tasks", async (req, reply) => {
    const body = req.body
    const { value, errors } = validateTaskFields(body, false)
    if (errors.length) return fail(reply, 400, errors[0]!.message, errors)
    const p = pathsOf(deps)
    return withFileLock(p.user, () => {
      const root = userRoot(p.user)
      const tasks = tasksOf(root)
      const systemTasks = tasksOf(loadJson(p.system, { tasks: [] }))
      const requestedId = isObject(body) && typeof body.id === "string" ? body.id.trim() : ""
      if (requestedId && !ID_RE.test(requestedId)) {
        return fail(reply, 400, "任务 id 只能包含字母、数字、下划线、短横线（1..80）", [{ field: "id", message: "任务 id 非法" }])
      }
      if (requestedId && systemTasks.some((t) => String(t.id) === requestedId)) {
        return fail(reply, 409, `任务 id 与系统任务冲突: ${requestedId}`)
      }
      let id = requestedId
      if (!id) {
        id = newTaskId()
        while (systemTasks.some((t) => String(t.id) === id) || tasks.some((t) => String(t.id) === id)) id = newTaskId()
      } else if (tasks.some((t) => String(t.id) === id)) {
        return fail(reply, 409, `任务 id 已存在: ${id}`)
      }
      const operator = operatorOf(req)
      const task: Record<string, unknown> = {
        id,
        cron: value.cron,
        label: value.label,
        instruction: value.instruction,
        recipients: value.recipients,
        enabled: value.enabled ?? DEFAULTS.enabled,
        action: "agent",
        send_via: "bot",
        receiver: { type: "private", id: operator },
        notify_on: "never",
        raw_notify: false,
        catchup: true,
        catchup_window_sec: DEFAULTS.catchup_window_sec,
        timeout_sec: value.timeout_sec ?? DEFAULTS.timeout_sec,
        retries: value.retries ?? DEFAULTS.retries,
        params: {},
        chat_key: "",
        created_by: operator,
        creator_role: "admin",
        created_at: toLocalIso(new Date(), TZ),
      }
      writeJsonAtomic(p.user, { ...root, tasks: [...tasks, task] })
      auditWrite(deps, req, "schedule-task-create", id, `label=${String(task.label)}；收件人=${recipientsScope(value.recipients ?? [])}`)
      return { ok: true, task, warnings: parseInstructionRecipients(String(task.instruction)).warnings }
    })
  })

  app.patch("/api/admin/schedule/tasks/:id", async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? "").trim()
    if (!id) return fail(reply, 404, "任务不存在")
    const body = req.body
    const { value, errors } = validateTaskFields(body, true)
    if (errors.length) return fail(reply, 400, errors[0]!.message, errors)
    if (isObject(body) && body.id !== undefined && String(body.id).trim() !== id) {
      return fail(reply, 400, "不允许修改任务 id", [{ field: "id", message: "id 不可修改" }])
    }
    const p = pathsOf(deps)
    return withFileLock(p.user, () => {
      if (tasksOf(loadJson(p.system, { tasks: [] })).some((t) => String(t.id) === id)) {
        return fail(reply, 409, "系统任务只读，不能通过后台任务接口修改")
      }
      const root = userRoot(p.user)
      const tasks = tasksOf(root)
      const index = tasks.findIndex((t) => String(t.id) === id)
      if (index < 0) return fail(reply, 404, `任务不存在: ${id}`)
      const before = tasks[index]!
      const updated: Record<string, unknown> = { ...before }
      for (const [k, v] of Object.entries(value)) if (v !== undefined) updated[k] = v
      const nextTasks = [...tasks.slice(0, index), updated, ...tasks.slice(index + 1)]
      writeJsonAtomic(p.user, { ...root, tasks: nextTasks })
      const recipients = Array.isArray(updated.recipients) ? updated.recipients.map(String) : []
      const warnings = value.instruction !== undefined ? parseInstructionRecipients(value.instruction).warnings : []
      auditWrite(deps, req, "schedule-task-update", id, `label=${String(updated.label ?? "")}；收件人=${recipientsScope(recipients)}`)
      return { ok: true, task: updated, warnings }
    })
  })

  app.delete("/api/admin/schedule/tasks/:id", async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? "").trim()
    if (!id) return fail(reply, 404, "任务不存在")
    const p = pathsOf(deps)
    return withFileLock(p.user, () => {
      if (tasksOf(loadJson(p.system, { tasks: [] })).some((t) => String(t.id) === id)) {
        return fail(reply, 409, "系统任务只读，不能通过后台任务接口删除")
      }
      const root = userRoot(p.user)
      const tasks = tasksOf(root)
      const index = tasks.findIndex((t) => String(t.id) === id)
      if (index < 0) return fail(reply, 404, `任务不存在: ${id}`)
      const removed = tasks[index]!
      writeJsonAtomic(p.user, { ...root, tasks: [...tasks.slice(0, index), ...tasks.slice(index + 1)] })
      auditWrite(deps, req, "schedule-task-delete", id, `label=${String(removed.label ?? "")}`)
      return { ok: true, deleted: id }
    })
  })
}
