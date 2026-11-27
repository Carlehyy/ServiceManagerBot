import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import { spawn } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { validateAclValues } from "../acl/index.js"
import { auditPath } from "../agent/audit.js"
import { ConfigLoader, SECRET_KEYS, atomicWriteText } from "../config/loader.js"
import type { ListenPorts } from "../config/ports.js"
import { PRODUCTION_PORTS } from "../config/ports.js"
import { nowText } from "../logger.js"
import { DATA_FILE_DEFAULTS, DATA_DIR_NAME, LOGS_DIR_NAME, CONFIG_DIR_NAME, assertInside, dataFilePath } from "../paths.js"
import { tokenOk } from "./token.js"
import { AuthService, LoginLimiter, SESSION_COOKIE, SESSION_TTL_MS, MIN_PASSWORD_LEN, parseCookies, type AuthUser } from "./auth.js"
import { getOncallName } from "../features/duty.js"

const PM2_APP_DEFAULT = "smbot"
const PM2_DENYLIST = new Set([
  "weitsmbot", "paging-collector", "paging-collector-admin-dev",
  "dns-watchdog", "px", "w3-cookie-reporter", "web_auto_auth",
])
const PM2_ACTIONS = new Set(["start", "stop", "restart"])
const L2_ROOTS = ["prompts", "templates"]
const MAX_LOG_LINES = 1000

export interface AdminDeps {
  baseDir: string
  loader: ConfigLoader
  token: string
  ports: ListenPorts
  pm2App?: string
  startedAt?: Date
  auth?: AuthService
  failDelayMs?: number
  env?: NodeJS.Dict<string>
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
    try {
      const r = await runPm2(["jlist"])
      if (r.code === 0) {
        pm2Info = parsePm2App(r.out, pm2App)
        if (!pm2Info) pm2Error = `未找到 PM2 应用 ${pm2App}`
      } else pm2Error = (r.err || r.out || `pm2 exit ${r.code}`).slice(0, 500)
    } catch (e) {
      pm2Error = `${(e as Error).name}: ${(e as Error).message}`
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
      ports: {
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
    if (!patch || typeof patch !== "object" || !Object.keys(patch).length) {
      return reply.code(400).send({ ok: false, error: "需要 values 对象" })
    }
    const schema = schemaOf(deps.baseDir)
    const props = schema.properties ?? {}
    const rejected: string[] = []
    const unknown: string[] = []
    const fileCfg = deps.loader.readFileConfig()
    for (const key of Object.keys(patch)) {
      if (SECRET_KEYS.has(key) || key === "_comment") rejected.push(key)
      else if (!(key in props) && !(key in fileCfg)) unknown.push(key)
    }
    if (rejected.length) return reply.code(400).send({ ok: false, error: "不允许通过此接口读写凭据或注释字段", rejected })
    if (unknown.length) return reply.code(400).send({ ok: false, error: "未知配置项", unknown })
    const current = { ...fileCfg }
    const merged = { ...current, ...patch }
    const aclErrors = validateAclValues(merged)
    if (aclErrors.length) {
      return reply.code(400).send({ ok: false, error: "名单冲突，未保存。同一来源下同一对象不能同时出现在白名单和黑名单里。", conflicts: aclErrors })
    }
    const l0: string[] = []
    for (const key of Object.keys(patch)) {
      const meta = fieldMeta(schema, key)
      if (meta.layer === "L0" || !meta.hotReload) l0.push(key)
      current[key] = patch[key]
    }
    atomicWriteText(deps.loader.configPath(), JSON.stringify(current, null, 2) + "\n")
    deps.loader.load()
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

  app.get("/api/admin/faq", async () => {
    const p = dataPath(deps, "faq")
    return { ok: true, path: p, content: existsSync(p) ? readFileSync(p, "utf8") : "" }
  })
  app.put("/api/admin/faq", async (req, reply) => {
    const body = (req.body ?? {}) as { content?: string }
    if (typeof body.content !== "string") return reply.code(400).send({ ok: false, error: "需要 content" })
    atomicWriteText(dataPath(deps, "faq"), body.content)
    return { ok: true }
  })

  app.get("/api/admin/duty", async () => {
    const p = dataPath(deps, "duty")
    const duty = loadJson(p, { weeks: [] })
    return { ok: true, path: p, duty, oncall: getOncallName(new Date(), deps.baseDir, dataRel(deps.loader, "duty")) }
  })
  app.put("/api/admin/duty", async (req, reply) => {
    const body = (req.body ?? {}) as { duty?: unknown }
    if (!body.duty) return reply.code(400).send({ ok: false, error: "需要 duty" })
    atomicWriteText(dataPath(deps, "duty"), JSON.stringify(body.duty, null, 2) + "\n")
    return { ok: true }
  })

  app.get("/api/admin/schedule", async () => {
    const p = dataPath(deps, "tasks_system")
    const user = dataPath(deps, "tasks_user")
    return {
      ok: true,
      system: loadJson(p, { tasks: [] }),
      user: existsSync(user) ? loadJson(user, { tasks: [] }) : { tasks: [] },
      paths: { system: p, user },
    }
  })
  app.put("/api/admin/schedule", async (req, reply) => {
    const body = (req.body ?? {}) as { system?: unknown; user?: unknown }
    if (body.system) atomicWriteText(dataPath(deps, "tasks_system"), JSON.stringify(body.system, null, 2) + "\n")
    if (body.user) atomicWriteText(dataPath(deps, "tasks_user"), JSON.stringify(body.user, null, 2) + "\n")
    if (!body.system && !body.user) return reply.code(400).send({ ok: false, error: "需要 system 或 user" })
    return { ok: true }
  })

  const logSources: Record<string, string> = {
    "pm-out": path.join(LOGS_DIR_NAME, "pm-out.log"),
    "pm-err": path.join(LOGS_DIR_NAME, "pm-err.log"),
    data: path.join(LOGS_DIR_NAME, "data.log"),
    "config-audit": path.join(LOGS_DIR_NAME, "config-audit.jsonl"),
    "tool-audit": path.join(LOGS_DIR_NAME, "tool-audit.jsonl"),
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
    if (!PM2_ACTIONS.has(action)) return reply.code(400).send({ ok: false, error: "action 只允许 start/stop/restart" })
    if (body.confirm !== true) return reply.code(400).send({ ok: false, error: "必须 confirm=true" })
    if (PM2_DENYLIST.has(name) || name !== pm2App) {
      return reply.code(403).send({
        ok: false,
        error: `拒绝操作 PM2 应用 ${name}。本后台只能控制 ${pm2App}，且不会操作 weitsmbot / 采集器 / 其它进程。`,
      })
    }
    try {
      const r = await runPm2([action, name], 60_000)
      const st = await runPm2(["jlist"])
      return { ok: r.code === 0, code: r.code, out: r.out.slice(-2000), err: r.err.slice(-2000), pm2: parsePm2App(st.out, name) }
    } catch (e) {
      return reply.code(500).send({ ok: false, error: (e as Error).message })
    }
  })
}

