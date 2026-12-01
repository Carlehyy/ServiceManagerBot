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
 *
 * 治理模式（permission-governance，AdminDeps.accessPolicy 提供时）：
 * - 任务 owner 只认登录会话（req.authUser.id）经 access_policy.adminBindings 绑定的工号；
 *   不信任 body owner / 网页登录名 / 旧 creator_role；Bearer 无会话身份不能创建/编辑/删除（403）；
 * - 收件人支持结构化多选（body.recipients），也兼容任务内容「收件人：」行；
 *   创建/编辑均按 owner 当前授权逐个复核（越权 400 逐人原因）；
 * - 新任务写 origin:"admin" + webOperatorId + created_by=绑定工号（执行侧核实身份用）；
 * - GET 概览给前端 access 块（owner/能力/收件人候选）与 identity 暂停标记。
 * deps.accessPolicy 未提供=旧回归兼容（仅按旧规则校验，供历史契约测试）。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/loader.js"
import { DATA_DIR_NAME, DATA_FILE_DEFAULTS, assertInside, dataFilePath, dataMode, runtimeDataPath, type DataMode } from "../paths.js"
import { accessRoleFor, authorizePush, boundWeLinkAccount, type AccessPolicy } from "../acl/access-policy.js"
import { gateTask, taskIdentityOf, TASK_IDENTITY_FIELDS } from "../features/scheduler.js"
import { DEFAULT_TICK_SEC, isValidCron, isValidTimeZone, nextRunAfter, toLocalIso } from "../features/scheduler.js"
import { parseInstructionRecipients, screenRecipientsByPolicy } from "../features/schedule-recipients.js"
import { readSchedulerRuns } from "../features/scheduler-runs.js"
import { normalizePersonId } from "../validators.js"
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
  const mode = deps.dataMode ?? dataMode(envOf(deps) as NodeJS.ProcessEnv)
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

/**
 * 治理判定（permission-governance）：deps.accessPolicy 未提供=旧回归兼容（只按旧规则校验）；
 * 提供后（生产必传）一律按当前策略治理（绑定工号做任务 owner、收件人逐个授权、可信创建标记）。
 */
function policyStateOf(deps: AdminDeps): { governed: boolean; policy: AccessPolicy | null } {
  const getter = deps.accessPolicy
  if (!getter) return { governed: false, policy: null }
  try {
    return { governed: true, policy: getter() ?? null }
  } catch {
    return { governed: true, policy: null }
  }
}

/** 后台操作人可信工号：登录会话账号稳定 ID 经 access_policy.adminBindings 映射（Bearer 无会话=不可信）。 */
function operatorPerson(policy: AccessPolicy | null, req: FastifyRequest): string | null {
  return boundWeLinkAccount(policy, req.authUser?.id)
}

/** 收件人候选：owner 当前可定时（scheduled）投递的生效人员（后台多选来源）。 */
function recipientCandidatesOf(policy: AccessPolicy | null, owner: string | null): string[] {
  if (!policy || !owner) return []
  return Object.keys(policy.people).filter((id) => authorizePush(policy, owner, "scheduled", id).ok).sort()
}

/** 逐个收件人按 owner 当前授权校验（结构化多选与兼容行共用）；未通过返回逐人 400 字段错误。 */
function screenRecipientsForOwner(policy: AccessPolicy | null, owner: string, recipients: string[]): FieldErr[] {
  const { denied } = screenRecipientsByPolicy(recipients, (id) =>
    policy ? authorizePush(policy, owner, "scheduled", id) : { ok: false, reason: "policy_not_configured" })
  return denied.map((d) => ({ field: "recipients", message: `收件人 ${d.id} 不在 ${owner} 当前可定时投递范围（${d.reason}）` }))
}

/** 任务 owner 的能力校验（治理模式）：定时任务执行需 schedule + agent 双能力（执行前仍会逐次复检）。 */
function ownerCapabilityErrors(policy: AccessPolicy | null, owner: string): string | null {
  const access = policy ? accessRoleFor(policy, owner) : null
  if (!access) return `工号 ${owner} 不在当前权限策略生效名单`
  const caps = access.role.capabilities
  if (!caps.schedule && !caps.agent) return `工号 ${owner}（${access.role.name}）缺少 schedule 与 agent 能力，不能创建/维护定时任务`
  if (!caps.schedule) return `工号 ${owner}（${access.role.name}）缺少 schedule 能力，不能创建/维护定时任务`
  if (!caps.agent) return `工号 ${owner}（${access.role.name}）缺少 agent 能力，不能创建/维护定时任务`
  return null
}

function fail(reply: FastifyReply, code: 400 | 403 | 404 | 409, message: string, fields?: FieldErr[]) {
  return reply.code(code).send({ ok: false, error: message, ...(fields?.length ? { fields } : {}) })
}

function newTaskId(now = new Date()): string {
  return `web_${now.getTime().toString(36)}_${randomBytes(3).toString("hex")}`
}

function charLen(s: string): number {
  return [...s].length
}

/**
 * 校验创建/更新入参；partial=true 时只校验出现的字段（PATCH）。
 * 收件人来源：body.recipients（结构化多选）优先；否则从任务内容「收件人：」兼容行派生。
 */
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

  // 结构化收件人（多选）：仅接受字符串数组，逐个 normalizePersonId 校验，去重保序。
  const structuredRecipients: string[] | null = body.recipients === undefined || body.recipients === null
    ? null
    : (() => {
        if (!Array.isArray(body.recipients)) {
          errors.push({ field: "recipients", message: "recipients 必须是工号字符串数组" })
          return null
        }
        const out: string[] = []
        let bad = false
        for (const raw of body.recipients) {
          const id = typeof raw === "string" ? normalizePersonId(raw) : null
          if (!id) {
            errors.push({ field: "recipients", message: `收件人 ${JSON.stringify(raw)} 不是有效工号（应为 person 账号，如 h00914276）` })
            bad = true
            continue
          }
          if (!out.includes(id)) out.push(id)
        }
        return bad ? null : out
      })()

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
        // 兼容行派生仅在未提供结构化收件人时生效；两者同时提供时以结构化为准（行内名单仅作提示不再覆盖）。
        value.recipients = structuredRecipients ?? parsed.recipients
      }
    }
  }

  // 独立结构化收件人（PATCH 只改收件人）：显式空数组=「只执行不通知」（多选语义），不被兼容行覆盖。
  if (structuredRecipients !== null) value.recipients = structuredRecipients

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

/**
 * 系统任务表校验：id 唯一非空、cron 合法、action 非空、agent 必须有 instruction；未知字段原样保留
 * （既有原配置/未知顶层字段照旧回写，不扩大范围）。治理模式另拒收行内身份字段——
 * 系统任务表不是可信登记入口（运行侧 TaskRunner 另按来源 fail-closed 兜底）。
 */
function validateSystemPayload(input: unknown, opts: { governed?: boolean } = {}): { root?: Record<string, unknown>; errors: FieldErr[] } {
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
    if (opts.governed) {
      // 身份字段不采信：系统表里的任务只能靠平台受控动作运行，行内身份字段一律拒收（不扩大未知字段的保留范围）
      for (const key of TASK_IDENTITY_FIELDS) {
        if (raw[key] !== undefined) {
          errors.push({ field: `${at}.${key}`, message: `系统任务不允许携带身份字段 ${key}（可信登记入口仅聊天/后台绑定创建）` })
        }
      }
    }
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
  app.get("/api/admin/schedule", async (req) => {
    const p = pathsOf(deps)
    const state = loadJson(p.schedulerState, {})
    const ps = policyStateOf(deps)
    const owner = ps.governed ? operatorPerson(ps.policy, req) : null
    const userTasks = tasksOf(loadJson(p.user, { tasks: [] }))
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
      // 前端治理接线（permission-governance）：登录者绑定工号 + 可定时投递候选；identity 为用户任务的身份/暂停标记。
      // operatorId=当前登录后台账号 ID（admin origin 任务的编辑条件：webOperatorId === operatorId）。
      access: {
        governed: ps.governed,
        owner,
        operatorId: req.authUser?.id ?? null,
        schedule: Boolean(owner && ps.policy && accessRoleFor(ps.policy, owner)?.role.capabilities.schedule),
        canManageAgentTasks: Boolean(owner && !ownerCapabilityErrors(ps.policy, owner)),
        recipientCandidates: recipientCandidatesOf(ps.policy, owner),
      },
      ...(ps.governed
        ? {
            identity: Object.fromEntries(userTasks.map((t) => {
              const id = taskIdentityOf(t, ps.policy)
              const gate = gateTask(ps.policy, t)
              return [String(t.id), {
                owner: id.owner,
                reason: id.reason,
                origin: id.origin,
                paused: !gate.allowed,
                ...(gate.allowed ? {} : { pauseStatus: gate.pauseStatus, note: gate.note }),
              }]
            })),
          }
        : {}),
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
    const { root: input, errors } = validateSystemPayload(body.system, { governed: policyStateOf(deps).governed })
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
    // 结构化收件人（多选）优先；否则解析任务内容「收件人：」兼容行。
    let recipients: string[] = []
    let cleanedInstruction = ""
    if (Array.isArray(body.recipients)) {
      const out: string[] = []
      for (const raw of body.recipients) {
        const id = typeof raw === "string" ? normalizePersonId(raw) : null
        if (!id) errors.push(`收件人 ${JSON.stringify(raw)} 不是有效工号（应为 person 账号，如 h00914276）`)
        else if (!out.includes(id)) out.push(id)
      }
      recipients = out
    }
    if (body.instruction !== undefined && body.instruction !== null) {
      const text = typeof body.instruction === "string" ? body.instruction.trim() : ""
      if (!text) {
        errors.push("任务内容不能为空")
      } else {
        const parsed = parseInstructionRecipients(text)
        if (!Array.isArray(body.recipients)) recipients = parsed.recipients
        cleanedInstruction = parsed.cleanedInstruction
        warnings.push(...parsed.warnings)
        errors.push(...parsed.errors)
      }
    }
    // 治理模式：按当前登录者绑定工号的授权逐个复核收件人（未绑定=无法复核，创建将被拒绝）。
    const ps = policyStateOf(deps)
    let denied: Array<{ id: string; reason: string }> = []
    if (ps.governed) {
      const owner = operatorPerson(ps.policy, req)
      if (!owner) warnings.push("当前登录未绑定 WeLink 工号，无法校验收件人投递范围（创建/编辑将被拒绝）")
      else {
        denied = screenRecipientsByPolicy(recipients, (id) =>
          ps.policy ? authorizePush(ps.policy, owner, "scheduled", id) : { ok: false, reason: "policy_not_configured" }).denied
      }
    }
    return { ok: true, nextRuns, recipients, cleanedInstruction, warnings, errors, denied }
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
    const ps = policyStateOf(deps)
    // 治理模式：任务 owner 只认登录会话绑定工号（不信任 body owner / 网页登录名）；Bearer 无会话=拒绝创建。
    let owner = ""
    let webOperatorId: number | undefined
    if (ps.governed) {
      owner = operatorPerson(ps.policy, req) ?? ""
      if (!owner) {
        auditWrite(deps, req, "schedule-task-create", "-", "后台账号未绑定有效工号（Bearer 无会话身份），拒绝创建", false)
        return fail(reply, 403, "后台定时任务需要登录会话且账号已绑定 WeLink 工号（access_policy.adminBindings）；令牌方式不支持创建")
      }
      // 创建校验：任务执行需 schedule + agent 双能力（执行前仍会逐次复检）
      const capability = ownerCapabilityErrors(ps.policy, owner)
      if (capability) {
        auditWrite(deps, req, "schedule-task-create", "-", `${capability}，拒绝创建`, false)
        return fail(reply, 403, capability, [{ field: "recipients", message: capability }])
      }
      const screen = screenRecipientsForOwner(ps.policy, owner, value.recipients ?? [])
      if (screen.length) return fail(reply, 400, screen[0]!.message, screen)
      webOperatorId = req.authUser?.id
    }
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
        receiver: { type: "private", id: owner || operator },
        notify_on: "never",
        raw_notify: false,
        catchup: true,
        catchup_window_sec: DEFAULTS.catchup_window_sec,
        timeout_sec: value.timeout_sec ?? DEFAULTS.timeout_sec,
        retries: value.retries ?? DEFAULTS.retries,
        params: {},
        chat_key: "",
        // 治理模式 owner=登录绑定工号（不信任 body/登录名）；旧回归兼容沿用操作人标识。
        created_by: owner || operator,
        // 角色快照仅展示/存档（执行时按最新策略重算，不信任此快照）
        creator_role: ps.governed ? (accessRoleFor(ps.policy, owner)?.id ?? "") : "admin",
        created_at: toLocalIso(new Date(), TZ),
        ...(ps.governed ? { origin: "admin" as const, webOperatorId } : {}),
      }
      writeJsonAtomic(p.user, { ...root, tasks: [...tasks, task] })
      auditWrite(deps, req, "schedule-task-create", id,
        `label=${String(task.label)}；owner=${owner || operator}${ps.governed ? `；绑定会话=${webOperatorId ?? "-"}` : ""}；收件人=${recipientsScope(value.recipients ?? [])}`)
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
    const ps = policyStateOf(deps)
    // 治理模式：编辑者须登录绑定；执行内容（指令/频率/收件人/超时/重试/重新启用）仅任务可信 owner 本人可改
    // （admin origin 须同一后台账号），不代替所有者授予；暂停/删除等单向收紧对任意绑定编辑者开放。
    const editor = ps.governed ? operatorPerson(ps.policy, req) : null
    if (ps.governed && !editor) {
      auditWrite(deps, req, "schedule-task-update", id, "后台账号未绑定有效工号（Bearer 无会话身份），拒绝编辑", false)
      return fail(reply, 403, "编辑定时任务需要登录会话且账号已绑定 WeLink 工号（access_policy.adminBindings）；令牌方式不支持编辑")
    }
    return withFileLock(p.user, () => {
      if (tasksOf(loadJson(p.system, { tasks: [] })).some((t) => String(t.id) === id)) {
        return fail(reply, 409, "系统任务只读，不能通过后台任务接口修改")
      }
      const root = userRoot(p.user)
      const tasks = tasksOf(root)
      const index = tasks.findIndex((t) => String(t.id) === id)
      if (index < 0) return fail(reply, 404, `任务不存在: ${id}`)
      const before = tasks[index]!
      if (ps.governed) {
        // 执行内容编辑边界：仅任务可信 owner（admin origin 还须同一 webOperatorId）且当前保留
        // schedule+agent 能力；旧任务无可信身份不复活、不换绑（origin/webOperatorId/created_by 不可经此接口修改）。
        const restricted =
          value.instruction !== undefined || value.cron !== undefined || value.recipients !== undefined ||
          value.timeout_sec !== undefined || value.retries !== undefined || value.enabled === true
        if (restricted) {
          const identity = taskIdentityOf(before, ps.policy)
          const ownerOk = Boolean(identity.owner && editor && identity.owner === editor &&
            (before.origin !== "admin" || before.webOperatorId === req.authUser?.id))
          if (!ownerOk) {
            auditWrite(deps, req, "schedule-task-update", id, `执行内容仅任务可信 owner 本人可改（编辑者=${editor ?? "未绑定"}，任务 owner=${identity.owner ?? "无可信身份"}），拒绝`, false)
            return fail(reply, 403, "修改任务执行内容（指令/频率/收件人/超时/重试/重新启用）仅限任务可信所有者本人（后台创建的任务还须同一后台账号）；其他账号可暂停或删除该任务", [
              { field: "instruction", message: "仅任务可信所有者本人可修改执行内容" },
            ])
          }
          const capability = ownerCapabilityErrors(ps.policy, identity.owner!)
          if (capability) {
            auditWrite(deps, req, "schedule-task-update", id, `${capability}，拒绝修改执行内容`, false)
            return fail(reply, 403, capability, [{ field: "instruction", message: capability }])
          }
          if (value.recipients !== undefined && value.recipients.length) {
            const screen = screenRecipientsForOwner(ps.policy, identity.owner!, value.recipients)
            if (screen.length) return fail(reply, 400, screen[0]!.message, screen)
          }
        }
      }
      const updated: Record<string, unknown> = { ...before }
      for (const [k, v] of Object.entries(value)) if (v !== undefined) updated[k] = v
      const nextTasks = [...tasks.slice(0, index), updated, ...tasks.slice(index + 1)]
      writeJsonAtomic(p.user, { ...root, tasks: nextTasks })
      const recipients = Array.isArray(updated.recipients) ? updated.recipients.map(String) : []
      const warnings = value.instruction !== undefined ? parseInstructionRecipients(value.instruction).warnings : []
      auditWrite(deps, req, "schedule-task-update", id, `label=${String(updated.label ?? "")}；owner=${String(before.created_by ?? "")}；收件人=${recipientsScope(recipients)}`)
      return { ok: true, task: updated, warnings }
    })
  })

  app.delete("/api/admin/schedule/tasks/:id", async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? "").trim()
    if (!id) return fail(reply, 404, "任务不存在")
    const p = pathsOf(deps)
    const ps = policyStateOf(deps)
    // 治理模式：删除同属变更操作，要求登录绑定工号（审计记录到人）。
    if (ps.governed && !operatorPerson(ps.policy, req)) {
      auditWrite(deps, req, "schedule-task-delete", id, "后台账号未绑定有效工号（Bearer 无会话身份），拒绝删除", false)
      return fail(reply, 403, "删除定时任务需要登录会话且账号已绑定 WeLink 工号（access_policy.adminBindings）；令牌方式不支持删除")
    }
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
