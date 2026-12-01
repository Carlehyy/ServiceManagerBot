import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import { spawn } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { validateAclValues } from "../acl/index.js"
import { effectiveRoleLists, resolveRole } from "../acl/roles.js"
import { ACCESS_POLICY_KEY, accessRoleFor, authorizePush, boundWeLinkAccount, type AccessPolicy } from "../acl/access-policy.js"
import { registerAccessPolicyRoutes } from "./access-policy.js"
import { auditPath } from "../agent/audit.js"
import { CONFIG_KEY_ROLE_POLICIES, CONFIG_KEY_TEAM_WORKSPACE_ROOT } from "../agent/pi/role-policy.js"
import { ConfigLoader, SECRET_KEYS, atomicWriteText } from "../config/loader.js"
import type { ListenPorts } from "../config/ports.js"
import { PRODUCTION_PORTS } from "../config/ports.js"
import { nowText } from "../logger.js"
import { DATA_FILE_DEFAULTS, DATA_DIR_NAME, LOGS_DIR_NAME, CONFIG_DIR_NAME, assertInside, dataFilePath } from "../paths.js"
import { normalizePersonId, validAccount } from "../validators.js"
import type { PushRecheck, PushResult } from "../chat/sender.js"
import { tokenOk } from "./token.js"
import { registerModelRoutes } from "./models.js"
import { registerFaqRoutes } from "./faq.js"
import { registerScheduleRoutes } from "./schedule.js"
import { registerSessionsRoutes } from "./sessions.js"
import { recordAdminAudit, readAdminAudit } from "./audit.js"
import { ROLE_CONFIG_KEYS, describeRoleChange, roleConfigView, validateRoleConfig } from "./roles.js"
import { AuthService, LoginLimiter, SESSION_COOKIE, SESSION_TTL_MS, MIN_PASSWORD_LEN, parseCookies, type AuthUser } from "./auth.js"

const PM2_APP_DEFAULT = "smbot"
const PM2_DENYLIST = new Set([
  "weitsmbot", "paging-collector", "paging-collector-admin-dev",
  "dns-watchdog", "px", "w3-cookie-reporter", "web_auto_auth",
])
const PM2_ACTIONS = new Set(["start", "stop", "restart"])
const L2_ROOTS = ["prompts", "templates"]
const MAX_LOG_LINES = 1000
const GOVERNED_CONFIG_KEYS = new Set(["admins", "team_members", "dm_whitelist", "dm_blacklist", "sender_whitelist", "sender_blacklist", "role_policies"])

export interface AdminDeps {
  baseDir: string
  loader: ConfigLoader
  token: string
  ports: ListenPorts
  pm2App?: string
  /** 禁用本机端口探测与 PM2 操作，供隔离预览和测试使用。 */
  hostDiagnostics?: false
  startedAt?: Date
  auth?: AuthService
  failDelayMs?: number
  env?: NodeJS.Dict<string>
  /** 当前 agent 后端（pi / codeagent…），只用于会话记录诊断展示；缺省显示空。 */
  agentBackend?: string
  /** 数据模式（isolated / shared）；缺省按 env 推断。 */
  dataMode?: "isolated" | "shared"
  /** 生产接入实时策略；不传只用于独立的历史契约测试。 */
  accessPolicy?: () => AccessPolicy | null
  pushDispatch?: (text: string, recipient: string, actor: string, recheck: PushRecheck) => Promise<PushResult>
  /** 旧版独立测试的内存发送替身。 */
  dispatchSend?: (account: string, text: string) => Promise<void>
}

declare module "fastify" {
  interface FastifyRequest {
    authUser: AuthUser | null
    sessionToken: string | null
  }
}

function schemaOf(baseDir: string): { properties?: Record<string, any> } {
  const p = path.join(baseDir, "eabot_config", "config.schema.json")
  try { return JSON.parse(readFileSync(p, "utf8")) as { properties?: Record<string, any> } } catch { return {} }
}

function fieldMeta(schema: { properties?: Record<string, any> }, key: string) {
  const prop = schema.properties?.[key] ?? {}
  const layer = prop["x-layer"] || "L1"
  let hot = prop["x-hot-reload"]
  if (hot === undefined) hot = layer !== "L0"
  return { layer, hotReload: Boolean(hot), description: prop.description || "", type: prop.type }
}

function dataRel(loader: ConfigLoader, key: string): string {
  const files = (loader.get("data_files", {}) ?? {}) as Record<string, string>
  return files[key] || (DATA_FILE_DEFAULTS as Record<string, string>)[key] || path.join(DATA_DIR_NAME, key)
}

function dataPath(deps: AdminDeps, key: string): string {
  const p = dataFilePath(deps.baseDir, dataRel(deps.loader, key))
  assertInside(deps.baseDir, p)
  return p
}

function loadJson(file: string, fallback: unknown): unknown {
  if (!existsSync(file)) return fallback
  return JSON.parse(readFileSync(file, "utf8"))
}

async function probePort(port: number, host = "127.0.0.1"): Promise<boolean> {
  const net = await import("node:net")
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port })
    const done = (ok: boolean) => { sock.removeAllListeners(); sock.destroy(); resolve(ok) }
    sock.setTimeout(400)
    sock.on("connect", () => done(true))
    sock.on("timeout", () => done(false))
    sock.on("error", () => done(false))
  })
}

function pm2Argv(args: string[]): string[] {
  if (process.platform === "win32") return ["cmd", "/c", "pm2", ...args]
  return ["pm2", ...args]
}

function runPm2(args: string[], timeoutMs = 20_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(pm2Argv(args)[0]!, pm2Argv(args).slice(1), { windowsHide: true })
    let out = "", err = ""
    child.stdout?.on("data", (b) => { out += String(b) })
    child.stderr?.on("data", (b) => { err += String(b) })
    const t = setTimeout(() => { child.kill(); reject(new Error("pm2 命令超时")) }, timeoutMs)
    child.on("error", (e) => { clearTimeout(t); resolve({ code: 1, out, err: String(e) }) })
    child.on("close", (code) => { clearTimeout(t); resolve({ code: code ?? 1, out, err }) })
  })
}

function parsePm2App(jlist: string, name: string) {
  try {
    const apps = JSON.parse(jlist) as any[]
    if (!Array.isArray(apps)) return null
    const app = apps.find((a) => a && a.name === name)
    if (!app) return null
    const env = app.pm2_env || {}
    const monit = app.monit || {}
    const uptimeMs = env.pm_uptime
    let uptimeSec: number | null = null
    if (typeof uptimeMs === "number" && uptimeMs > 0) uptimeSec = Math.max(0, Math.trunc(Date.now() / 1000 - uptimeMs / 1000))
    return {
      name, status: env.status, pid: app.pid, restarts: env.restart_time,
      uptimeSec, memory: monit.memory, cpu: monit.cpu, cwd: env.pm_cwd,
    }
  } catch { return null }
}

function clientIp(req: FastifyRequest): string {
  const remote = req.socket?.remoteAddress ?? req.ip ?? ""
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim()
  return xff && /^(127\.|::1|::ffff:127\.)/.test(remote) ? xff : remote
}

function isHttps(req: FastifyRequest): boolean {
  return String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim() === "https" || req.protocol === "https"
}

function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string, maxAgeSec: number): void {
  const secure = isHttps(req) ? "; Secure" : ""
  reply.header("set-cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`)
}

function bearerOk(req: FastifyRequest, token: string): boolean {
  return tokenOk(req.headers.authorization, token)
}

/** 审计操作人：登录会话用用户名；Bearer 令牌方式只记固定标识（绝不记录令牌值本身）。 */
function operatorOf(req: FastifyRequest): string {
  return req.authUser?.username || "bearer-token"
}

export async function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const pm2App = deps.pm2App || process.env.SMBOT_PM2_APP || PM2_APP_DEFAULT
  const auth = deps.auth ?? new AuthService({ dir: path.join(deps.baseDir, CONFIG_DIR_NAME), env: deps.env })
  const limiter = new LoginLimiter(5, 60_000)
  const failDelay = deps.failDelayMs ?? 300

  app.decorateRequest("authUser", null)
  app.decorateRequest("sessionToken", null)
  // 无 body 的 POST（logout）经代理转发时可能带任意 content-type，不要因此 415
  app.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body === "" ? undefined : body))

  app.addHook("preHandler", async (req, reply) => {
    const url = req.url.split("?")[0] || ""
    if (!url.startsWith("/api/")) return
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    req.sessionToken = token ?? null
    req.authUser = auth.userBySession(token)
    if (url === "/api/admin/health" || url === "/api/auth/login") return
    if (req.authUser || bearerOk(req, deps.token)) return
    return reply.code(401).send({ ok: false, error: "请先登录" })
  })

  app.post("/api/auth/login", async (req, reply) => {
    const ip = clientIp(req)
    const wait = limiter.blockedFor(ip)
    if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ ok: false, error: `尝试次数过多，请 ${wait} 秒后再试`, retryAfter: wait })
    const body = (req.body ?? {}) as { username?: string; password?: string }
    const username = String(body.username ?? "").trim()
    const password = String(body.password ?? "")
    const user = username && password ? auth.verifyLogin(username, password) : null
    if (!user) {
      limiter.fail(ip)
      await new Promise((r) => setTimeout(r, failDelay))
      return reply.code(401).send({ ok: false, error: "账号或密码不正确" })
    }
    limiter.reset(ip)
    const { token } = auth.createSession(user.id)
    setSessionCookie(req, reply, token, Math.floor(SESSION_TTL_MS / 1000))
    return { ok: true, user: { username: user.username, mustChangePassword: user.mustChangePassword } }
  })

  app.get("/api/auth/me", async (req, reply) => {
    if (!req.authUser) return reply.code(401).send({ ok: false, error: "请先登录" })
    return { user: { username: req.authUser.username, mustChangePassword: req.authUser.mustChangePassword } }
  })

  app.post("/api/auth/logout", async (req, reply) => {
    auth.destroySession(req.sessionToken)
    setSessionCookie(req, reply, "", 0)
    return { ok: true }
  })

  app.post("/api/auth/change-password", async (req, reply) => {
    if (!req.authUser) return reply.code(401).send({ ok: false, error: "请先登录（令牌方式不能修改账号密码）" })
    const ip = clientIp(req)
    const wait = limiter.blockedFor(ip)
    if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ ok: false, error: `尝试次数过多，请 ${wait} 秒后再试`, retryAfter: wait })
    const body = (req.body ?? {}) as { currentPassword?: string; newPassword?: string }
    const cur = String(body.currentPassword ?? "")
    const next = String(body.newPassword ?? "")
    const r = auth.changePassword(req.authUser.id, cur, next, req.sessionToken)
    if (r === "wrong_current") {
      limiter.fail(ip)
      await new Promise((x) => setTimeout(x, failDelay))
      return reply.code(400).send({ ok: false, error: "当前密码不正确" })
    }
    if (r === "too_short") return reply.code(400).send({ ok: false, error: `新密码至少 ${MIN_PASSWORD_LEN} 位` })
    if (r === "same") return reply.code(400).send({ ok: false, error: "新密码不能与当前密码相同" })
    return { ok: true }
  })

  app.get("/api/admin/health", async () => ({ ok: true, service: "smbot-admin", time: nowText() }))

  app.get("/api/admin/status", async () => {
    let pm2Info = null
    let pm2Error: string | null = null
    if (deps.hostDiagnostics === false) {
      pm2Error = "隔离环境未启用本机诊断"
    } else {
      try {
        const r = await runPm2(["jlist"])
        if (r.code === 0) {
          pm2Info = parsePm2App(r.out, pm2App)
          if (!pm2Info) pm2Error = `未找到 PM2 应用 ${pm2App}`
        } else pm2Error = (r.err || r.out || `pm2 exit ${r.code}`).slice(0, 500)
      } catch (e) {
        pm2Error = `${(e as Error).name}: ${(e as Error).message}`
      }
    }
    const cfg = deps.loader.current
    let sched: any = {}
    try { sched = loadJson(dataPath(deps, "scheduler_state"), {}) } catch { sched = {} }
    const stateTasks = sched && typeof sched === "object" ? sched.tasks : {}
    return {
      ok: true,
      time: nowText(),
      bot: {
        displayName: cfg.bot_display_name || "服务经理Bot",
        adminAcct: cfg.admin_acct || "",
        selfSender: cfg.self_sender || "",
        hotReloadEnabled: cfg.enable_config_hot_reload !== false,
      },
      ports: deps.hostDiagnostics === false ? {} : {
        [String(deps.ports.callback)]: await probePort(deps.ports.callback, deps.ports.host),
        [String(deps.ports.admin)]: await probePort(deps.ports.admin, deps.ports.host),
        [String(deps.ports.ui)]: await probePort(deps.ports.ui, deps.ports.host),
        "4080": await probePort(PRODUCTION_PORTS.ws),
        "4081": await probePort(PRODUCTION_PORTS.callback),
        "4082": await probePort(PRODUCTION_PORTS.admin),
      },
      pm2: pm2Info,
      pm2Error,
      scheduler: { ids: stateTasks && typeof stateTasks === "object" ? Object.keys(stateTasks) : [] },
      pm2Note: `本后台只允许操作 TypeScript 进程 ${pm2App}，不会启动/停止/重启现网 Python 进程 weitsmbot，也不会动采集器或其他 PM2 应用。4080/4081/4082 仅只读展示。`,
    }
  })

  app.get("/api/admin/config", async () => {
    const schema = schemaOf(deps.baseDir)
    const merged = { ...deps.loader.current }
    const fileCfg = deps.loader.readFileConfig()
    const secretFlags = deps.loader.secretsPresent()
    const keys = new Set([...Object.keys(schema.properties ?? {}), ...Object.keys(fileCfg), ...Object.keys(merged)])
    keys.delete("_comment")
    keys.delete(ACCESS_POLICY_KEY)
    if (deps.accessPolicy) for (const key of GOVERNED_CONFIG_KEYS) keys.delete(key)
    const fields: Record<string, unknown> = {}
    const values: Record<string, unknown> = {}
    for (const key of [...keys].sort()) {
      fields[key] = fieldMeta(schema, key)
      if (SECRET_KEYS.has(key)) values[key] = { secret: true, configured: Boolean(secretFlags[key]) }
      else if (key in merged) values[key] = merged[key]
      else if (key in fileCfg) values[key] = fileCfg[key]
    }
    return {
      ok: true,
      note: "L1/L2 保存后约 5 秒热加载；L0（路径/端口/凭据）需重启才生效。凭据只显示是否已配置，不回显。写入 eabot_config/config.json 会同时被现网 Python Bot 热加载。",
      fields, values,
      files: {
        config: deps.loader.configPath(),
        localPresent: existsSync(path.join(deps.loader.configDir(), "local.json")),
        secretsPresent: existsSync(path.join(deps.loader.configDir(), "secrets.json")),
      },
    }
  })

  app.put("/api/admin/config", async (req, reply) => {
    const body = (req.body ?? {}) as { values?: Record<string, unknown> }
    const patch = body.values
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length) {
      return reply.code(400).send({ ok: false, error: "需要 values 对象" })
    }
    const schema = schemaOf(deps.baseDir)
    const props = schema.properties ?? {}
    const rejected: string[] = []
    const unknown: string[] = []
    const fileCfg = deps.loader.readFileConfig()
    for (const key of Object.keys(patch)) {
      if (SECRET_KEYS.has(key) || key === "_comment" || key === ACCESS_POLICY_KEY || (deps.accessPolicy && GOVERNED_CONFIG_KEYS.has(key))) rejected.push(key)
      else if (!(key in props) && !(key in fileCfg)) unknown.push(key)
    }
    if (rejected.length) return reply.code(400).send({ ok: false, error: "不允许通过此接口修改凭据、注释或新版人员权限", rejected })
    if (unknown.length) return reply.code(400).send({ ok: false, error: "未知配置项", unknown })
    // 岗位与权限四键走专用接口同一套 fail-closed 校验（ask→deny 改写、拒绝 yolo/未知开关/红线工作区根），防止绕过
    const roleTouched = ROLE_CONFIG_KEYS.some((k) => Object.prototype.hasOwnProperty.call(patch, k))
    if (roleTouched) {
      const rv = validateRoleConfig(patch, deps.baseDir)
      if (rv.errors.length) {
        return reply.code(400).send({ ok: false, error: "角色配置校验失败，未保存（fail-closed）", errors: rv.errors })
      }
      for (const [k, v] of Object.entries(rv.normalized)) patch[k] = v
    }
    const l0: string[] = []
    for (const key of Object.keys(patch)) {
      const meta = fieldMeta(schema, key)
      if (meta.layer === "L0" || !meta.hotReload) l0.push(key)
    }
    try { deps.loader.writeFileConfig(patch) } catch (error) {
      const { message, conflicts } = error as Error & { conflicts?: string[] }
      return reply.code(400).send({ ok: false, error: message, conflicts })
    }
    if (roleTouched) {
      recordAdminAudit({
        baseDir: deps.baseDir,
        operator: operatorOf(req),
        category: "名单与策略",
        action: "config-update",
        target: ROLE_CONFIG_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(patch, k)).join(","),
        scope: "经通用配置接口保存岗位与权限键（已过同一套 fail-closed 校验）",
        allowed: true,
      })
    }
    return {
      ok: true, restartRequired: l0.length > 0, restartKeys: l0, reloaded: true,
      message: l0.length ? "含 L0 或需重启字段，请确认后再重启对应进程。" : "已写入。L1 字段约 5 秒内热生效（现网 Python Bot 若正在跑也会读到）。",
    }
  })

  const l2Path = (rel: string) => {
    const normalized = rel.replace(/\\/g, "/").replace(/^\/+/, "")
    const top = normalized.split("/")[0]
    if (!L2_ROOTS.includes(top || "")) throw new Error("路径不允许")
    const p = path.join(deps.baseDir, ...normalized.split("/"))
    assertInside(deps.baseDir, p)
    return p
  }

  // ---- 岗位与权限（说明书 §5）：两份工号名单 + 三角色 Pi 策略 + 团队工作区根 ----
  // 数据源与角色认定（acl/roles.ts）、agent 侧策略绑定共用 eabot_config/config.json（gitignored 运行态）。

  await registerAccessPolicyRoutes(app, deps, auth)
  app.get("/api/admin/roles", async (_req, reply) => deps.accessPolicy
    ? reply.code(410).send({ ok: false, error: "旧角色接口已停用，请使用新版用户配置" })
    : roleConfigView(deps.loader, deps.baseDir))

  app.put("/api/admin/roles", async (req, reply) => {
    if (deps.accessPolicy) return reply.code(410).send({ ok: false, error: "旧角色接口已停用，请使用新版用户配置" })
    const body = (req.body ?? {}) as Record<string, unknown>
    if (!body || typeof body !== "object" || Array.isArray(body) || !Object.keys(body).length) {
      return reply.code(400).send({ ok: false, error: "需要 admins/team_members/role_policies/team_workspace_root 至少一项" })
    }
    const rv = validateRoleConfig(body, deps.baseDir)
    if (rv.errors.length) {
      recordAdminAudit({
        baseDir: deps.baseDir, operator: operatorOf(req), category: "名单与策略", action: "roles-update",
        target: Object.keys(body).join(","), scope: "校验失败被整体拒绝（fail-closed）", allowed: false,
      })
      return reply.code(400).send({ ok: false, error: "角色配置校验失败，未保存（fail-closed）", errors: rv.errors })
    }
    const fileCfg = deps.loader.readFileConfig()
    const merged = { ...fileCfg, ...rv.normalized }
    const conflicts = validateAclValues(merged)
    if (conflicts.length) {
      recordAdminAudit({
        baseDir: deps.baseDir, operator: operatorOf(req), category: "名单与策略", action: "roles-update",
        target: Object.keys(body).join(","), scope: "名单冲突被拒绝", allowed: false,
      })
      return reply.code(400).send({ ok: false, error: "名单冲突，未保存。同一工号不能同时是团队成员和管理员（一人一角色）。", conflicts })
    }
    const before: Record<string, unknown> = {
      admins: fileCfg.admins ?? null,
      team_members: fileCfg.team_members ?? null,
      role_policies: fileCfg.role_policies ?? null,
      team_workspace_root: fileCfg.team_workspace_root ?? null,
    }
    const current = { ...fileCfg, ...rv.normalized }
    atomicWriteText(deps.loader.configPath(), JSON.stringify(current, null, 2) + "\n")
    deps.loader.load()
    const changed = ROLE_CONFIG_KEYS.filter((k) => JSON.stringify(current[k] ?? null) !== JSON.stringify(before[k] ?? null))
    const restartKeys = changed.filter((k) => k === CONFIG_KEY_ROLE_POLICIES || k === CONFIG_KEY_TEAM_WORKSPACE_ROOT)
    recordAdminAudit({
      baseDir: deps.baseDir,
      operator: operatorOf(req),
      category: "名单与策略",
      action: "roles-update",
      target: changed.join(",") || "-",
      scope: describeRoleChange(before, current),
      allowed: true,
    })
    return {
      ok: true,
      changed,
      restartRequired: restartKeys.length > 0,
      restartKeys,
      warnings: rv.warnings,
      message: restartKeys.length
        ? "已写入。名单约 5 秒热加载生效；role_policies / team_workspace_root 为装配期快照，需重启服务经理Bot 进程后生效（本后台不会自动重启进程）。"
        : "已写入，名单约 5 秒内热加载生效。",
    }
  })

  // ---- 管理员交办：对外派发（说明书 §3.3/§7：仅管理员交办，须明确收件人与内容范围，并审计）----

  app.post("/api/admin/dispatch", async (req, reply) => {
    const body = (req.body ?? {}) as { recipient?: unknown; text?: unknown; confirm?: boolean }
    const operator = operatorOf(req)
    const base = { baseDir: deps.baseDir, operator }
    const recipient = typeof body.recipient === "string" ? body.recipient.trim() : ""
    const text = typeof body.text === "string" ? body.text.trim() : ""
    const auditDeny = (scope: string) => recordAdminAudit({ ...base, category: "对外派发", action: "dispatch", target: recipient || "-", scope, allowed: false })
    if (body.confirm !== true) {
      auditDeny("缺少显式确认（confirm=true），拒绝派发")
      return reply.code(400).send({ ok: false, error: "对外派发必须显式确认（confirm=true），并明确收件人与内容范围" })
    }
    if (!(deps.accessPolicy ? normalizePersonId(recipient) : validAccount(recipient))) {
      auditDeny("收件人账号格式无效，拒绝派发")
      return reply.code(400).send({ ok: false, error: deps.accessPolicy ? "收件人必须是人员白名单中的有效工号" : "收件人账号格式无效（个人工号或群 ID）" })
    }
    if (!text) {
      auditDeny("内容为空，拒绝派发")
      return reply.code(400).send({ ok: false, error: "需要 text（派发内容）" })
    }
    if (text.length > 6000) {
      auditDeny(`内容 ${text.length} 字超过上限，拒绝派发`)
      return reply.code(400).send({ ok: false, error: `内容过长（${text.length} 字，上限 6000）` })
    }
    const policyOf = deps.accessPolicy
    if (policyOf) {
      const policy = policyOf()
      const operatorId = req.authUser?.id
      const actor = boundWeLinkAccount(policy, operatorId)
      if (!actor) {
        auditDeny("后台账号未绑定有效的 WeLink 工号")
        return reply.code(403).send({ ok: false, error: "后台账号未绑定有效的 WeLink 工号" })
      }
      const decision = authorizePush(policy, actor, "immediate", recipient)
      if (!decision.ok || !deps.pushDispatch) {
        auditDeny(decision.ok ? "派发通道未启用" : decision.reason)
        return reply.code(403).send({ ok: false, error: "收件人不在当前角色的即时推送范围" })
      }
      const recheck = () => auth.userBySession(req.sessionToken)?.id === operatorId && boundWeLinkAccount(policyOf(), operatorId) === actor
      let result: PushResult
      try {
        result = await deps.pushDispatch(text, decision.recipient, actor, recheck)
      } catch {
        auditDeny("send_failed")
        return reply.code(502).send({ ok: false, error: "未能派发消息", reason: "send_failed" })
      }
      if (!result.ok) {
        const reason = result.outcomes[0]?.reason ?? "send_failed"
        auditDeny(reason)
        return reply.code(reason === "send_failed" ? 502 : 403).send({ ok: false, error: "未能派发消息", reason })
      }
      recordAdminAudit({ ...base, category: "对外派发", action: "dispatch", target: decision.recipient, scope: `发起工号 ${actor}；内容 ${text.length} 字`, allowed: true })
      return { ok: true, recipient: decision.recipient, role: accessRoleFor(policyOf(), decision.recipient)?.id, note: "已派发并记审计" }
    }
    const roles = effectiveRoleLists(deps.loader.current)
    const role = resolveRole(recipient, roles)
    const inLists = role !== "guest"
    const scope = `收件人角色=${role}${inLists ? "" : "（名单外）"} 内容 ${text.length} 字：${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`
    try {
      if (!deps.dispatchSend) throw new Error("派发通道未启用")
      await deps.dispatchSend(recipient, text)
      recordAdminAudit({ ...base, category: "对外派发", action: "dispatch", target: recipient, scope, allowed: true })
      return { ok: true, recipient, role, note: "已发送并记录审计（操作人/时间/收件人/内容范围）" }
    } catch (e) {
      recordAdminAudit({ ...base, category: "对外派发", action: "dispatch", target: recipient, scope: `${scope}；失败: ${String((e as Error).message).slice(0, 120)}`, allowed: false })
      return reply.code(500).send({ ok: false, error: "发送失败：" + String((e as Error).message).slice(0, 200) })
    }
  })

  // ---- 交办动作审计查询（本机执行 / 定时任务 / 对外派发 / 名单与策略）----

  app.get("/api/admin/audit", async (req) => {
    const q = req.query as { lines?: string }
    const n = Math.min(MAX_LOG_LINES, Math.max(1, Number(q.lines) || 200))
    return { ok: true, records: readAdminAudit(deps.baseDir, n) }
  })

  app.get("/api/admin/l2", async () => {
    const files: string[] = []
    for (const root of L2_ROOTS) {
      const dir = path.join(deps.baseDir, root)
      if (!existsSync(dir)) continue
      const walk = (d: string, prefix: string) => {
        for (const name of readdirSync(d)) {
          const full = path.join(d, name)
          const rel = prefix ? `${prefix}/${name}` : `${root}/${name}`
          if (statSync(full).isDirectory()) walk(full, rel)
          else files.push(rel.replace(/\\/g, "/"))
        }
      }
      walk(dir, root)
    }
    return { ok: true, files }
  })
  app.get("/api/admin/l2-file", async (req, reply) => {
    const rel = String((req.query as { path?: string }).path || "")
    try {
      const p = l2Path(rel)
      if (!existsSync(p)) return reply.code(404).send({ ok: false, error: "not found" })
      return { ok: true, path: rel, content: readFileSync(p, "utf8") }
    } catch (e) {
      return reply.code(400).send({ ok: false, error: (e as Error).message })
    }
  })
  app.put("/api/admin/l2-file", async (req, reply) => {
    const body = (req.body ?? {}) as { path?: string; content?: string }
    try {
      const p = l2Path(String(body.path || ""))
      atomicWriteText(p, String(body.content ?? ""))
      return { ok: true }
    } catch (e) {
      return reply.code(400).send({ ok: false, error: (e as Error).message })
    }
  })

  await registerFaqRoutes(app, deps)

  await registerScheduleRoutes(app, deps)

  const logSources: Record<string, string> = {
    "pm-out": path.join(LOGS_DIR_NAME, "pm-out.log"),
    "pm-err": path.join(LOGS_DIR_NAME, "pm-err.log"),
    data: path.join(LOGS_DIR_NAME, "data.log"),
    "config-audit": path.join(LOGS_DIR_NAME, "config-audit.jsonl"),
    "tool-audit": path.join(LOGS_DIR_NAME, "tool-audit.jsonl"),
    "admin-audit": path.join(LOGS_DIR_NAME, "admin-audit.jsonl"),
  }
  app.get("/api/admin/logs", async (req) => {
    const q = req.query as { source?: string; lines?: string }
    const source = q.source || "tool-audit"
    const rel = logSources[source]
    if (!rel) return { ok: false, error: "未知日志源", sources: Object.keys(logSources) }
    const p = source === "tool-audit" ? auditPath(deps.baseDir) : path.join(deps.baseDir, rel)
    assertInside(deps.baseDir, p)
    const n = Math.min(MAX_LOG_LINES, Math.max(1, Number(q.lines) || 200))
    if (!existsSync(p)) return { ok: true, source, path: p, lines: [] }
    const text = readFileSync(p, "utf8")
    const lines = text.split(/\r?\n/).filter((x) => x.length > 0).slice(-n)
    return { ok: true, source, path: p, lines }
  })

  app.post("/api/admin/pm2", async (req, reply) => {
    const body = (req.body ?? {}) as { action?: string; confirm?: boolean; name?: string }
    const action = String(body.action || "")
    const name = String(body.name || pm2App)
    const base = { baseDir: deps.baseDir, operator: operatorOf(req), category: "本机执行" as const, target: name }
    if (!PM2_ACTIONS.has(action)) {
      recordAdminAudit({ ...base, action: `pm2 ${action || "-"}`, scope: "action 非法被拒绝", allowed: false })
      return reply.code(400).send({ ok: false, error: "action 只允许 start/stop/restart" })
    }
    if (body.confirm !== true) {
      recordAdminAudit({ ...base, action: `pm2 ${action}`, scope: "缺少显式确认（confirm=true）被拒绝", allowed: false })
      return reply.code(400).send({ ok: false, error: "必须 confirm=true" })
    }
    if (PM2_DENYLIST.has(name) || name !== pm2App) {
      recordAdminAudit({ ...base, action: `pm2 ${action}`, scope: `目标 ${name} 不在允许范围（denylist/非本进程），拒绝执行`, allowed: false })
      return reply.code(403).send({
        ok: false,
        error: `拒绝操作 PM2 应用 ${name}。本后台只能控制 ${pm2App}，且不会操作 weitsmbot / 采集器 / 其它进程。`,
      })
    }
    if (deps.hostDiagnostics === false) {
      recordAdminAudit({ ...base, action: `pm2 ${action}`, scope: "隔离环境未启用 PM2 操作", allowed: false })
      return reply.code(403).send({ ok: false, error: "隔离环境未启用 PM2 操作" })
    }
    try {
      const r = await runPm2([action, name], 60_000)
      recordAdminAudit({ ...base, action: `pm2 ${action}`, scope: `本机 PM2 命令，exit ${r.code}`, allowed: r.code === 0 })
      const st = await runPm2(["jlist"])
      return { ok: r.code === 0, code: r.code, out: r.out.slice(-2000), err: r.err.slice(-2000), pm2: parsePm2App(st.out, name) }
    } catch (e) {
      recordAdminAudit({ ...base, action: `pm2 ${action}`, scope: `执行失败: ${String((e as Error).message).slice(0, 120)}`, allowed: false })
      return reply.code(500).send({ ok: false, error: (e as Error).message })
    }
  })

  await registerModelRoutes(app, deps)
  await registerSessionsRoutes(app, deps)
}

