import { displayAssistantName } from "../branding.js"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { avatarChange, avatarPhoto, avatarView, AvatarConflict, InvalidAvatar } from "./profile-avatar.js"
import { spawn } from "node:child_process"
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { ACCESS_POLICY_KEY, type AccessPolicy } from "../acl/access-policy.js"
import { effectiveRoleLists, resolveRole } from "../acl/roles.js"
import { validAccount } from "../validators.js"
import { McpTokenStore } from "../mcp/tokens.js"
import { registerMcpRoutes } from "../mcp/routes.js"
import { registerMcpKeyRoutes } from "../push-mcp/keys.js"
import type { MessagePushService } from "../message-push/service.js"
import type { W3DirectoryLogin } from "../message-push/w3-login.js"
import { registerMessagePushRoutes } from "./message-push.js"
import { governedDispatch } from "./dispatch.js"
import { registerAccessPolicyRoutes } from "./access-policy.js"
import { registerAcpRoutes } from "./acp.js"
import { registerDigitalEmployeeRoutes, type DigitalEmployeeRuntime, type DigitalEmployeeRuntimeOptions } from "./digital-employee.js"
import { registerSharedAppRoutes, registerSharedAppUnavailableRoutes } from "./shared-apps.js"
import type { SharedAppsStore } from "./shared-apps-store.js"
import { registerAcpEnvironmentRoutes } from "./acp-environments.js"
import { registerAcpDirectoryRoutes } from "./acp-directories.js"
import { registerAcpAgentConfigRoutes } from "./acp-agent-config.js"
import type { AcpEnvironments } from "../agent/acp/environments.js"
import type { AcpDirectories } from "../agent/acp/directories.js"
import type { AcpAgentConfig } from "../agent/acp/agent-config.js"
import { auditPath } from "../agent/audit.js"
import { atomicWriteText, type ConfigLoader, SECRET_KEYS } from "../config/loader.js"
import type { ListenPorts } from "../config/ports.js"
import { PRODUCTION_PORTS } from "../config/ports.js"
import { nowText, log } from "../logger.js"
import { LOGS_DIR_NAME, CONFIG_DIR_NAME, assertInside, dataMode, runtimeDataPath } from "../paths.js"
import type { PushRecheck, PushResult } from "../chat/sender.js"
import { tokenOk } from "./token.js"
import { mobileOrigin } from "../config/mobile-origin.js"
import { registerSessionsRoutes } from "./sessions.js"
import type { NewsService } from "../topics/service.js"
import { registerNews } from "../topics/routes.js"
import { registerHotTopicRoutes, type HotTopicsService } from "./hot-topics.js"
import { registerOverviewRoutes, type OverviewRuntime } from "./overview.js"
import { recordAdminAudit, readAdminAudit } from "./audit.js"
import { GOVERNED_CONFIG_KEYS, RETIRED_CONFIG_KEYS, STRICT_MR_ACCOUNT_KEYS, canonicalConfigKey, canonicalConfigRecord, isAdminConfigKey, isReservedEnvConfigKey } from "./config-fields.js"
import {
  AuthService, LoginLimiter, SESSION_COOKIE, SESSION_TTL_MS, MIN_PASSWORD_LEN,
  checkDisplayName, isSameOriginRequest, parseCookies, SAFE_HTTP_METHODS,
  type AuthUser, type PasswordChangeResult,
} from "./auth.js"
import {
  accountStoreFailure, denyAccess, routeAccessKind, registerPlatformUserRoutes, type AccessDenialCode,
} from "./platform-users.js"
import { registerAcpDaemonRoutes } from "./acp-daemon.js"
import type { AcpDaemonService } from "../agent/acp/daemon-service.js"
import type { FeedbackStore } from "./feedback-store.js"
import { registerModelRoutes } from "../model-config/routes.js"
import { registerNoteRoutes } from "./notes.js"
import { registerProjectRoutes } from "./projects.js"
import { registerTeamChatRoutes } from "./team-chat.js"
import { registerFeedbackRoutes } from "./feedback.js"
import { registerTeamRoutes } from "./team.js"
import { registerCommunityRoutes } from "./community.js"
import type { CommunityStore } from "./community-store.js"
import { registerXiaolubanAdminRoutes, type IntegrationMcpAddress } from "../integrations/admin-routes.js"
import type { XiaolubanService } from "../integrations/service.js"
import { registerChannels } from "../channels/routes.js"
import type { OperationsHistory } from "../operations-history.js"
import type { Channels } from "../channels/runtime.js"
import { registerSmartRoutingRoutes } from "../smart-routing/routes.js"
import type { SmartRoutingRuntime } from "../smart-routing/runtime.js"

const PM2_APP_DEFAULT = "smbot"
const PM2_DENYLIST = new Set([
  "weitsmbot", "paging-collector", "paging-collector-admin-dev",
  "dns-watchdog", "px", "w3-cookie-reporter", "web_auto_auth",
])
const PM2_ACTIONS = new Set(["start", "stop", "restart"])
const L2_ROOTS = ["prompts", "templates"]
/** L2 共享回退项：留给现网 Python 用（TS 已切到 acp-* 现行项），仍可浏览/编辑但不算 TS 活跃项。 */
const L2_SHARED_FALLBACK = new Set(["prompts/qa.md", "templates/help-text.md"])
/** 随 FAQ 合并/定时/监听功能退役的孤儿提示词与模板：仅存档展示，不算活跃项。 */
const L2_RETIRED = new Set([
  "prompts/faq-merge.md", "prompts/sched-agent.md", "prompts/schedule-parse.md",
  "prompts/watcher-agent.md", "prompts/watcher-parse.md", "templates/watcher-formats.json",
])
const MAX_LOG_LINES = 1000

export interface AdminDeps {
  baseDir: string
  loader: ConfigLoader
  token: string
  ports: ListenPorts
  pm2App?: string
  /** 禁用本机端口探测与 PM2 操作，供隔离预览和测试使用。 */
  hostDiagnostics?: false
  /** 隔离预览显式提供合成环境，不执行真实的主机检测或安装。 */
  acpEnvironments?: AcpEnvironments
  /** 隔离预览显式提供合成目录树，不读取目标机的真实目录。 */
  acpDirectories?: AcpDirectories
  /** 隔离预览显式提供合成 Agent 配置，不读取目标机的真实配置文件。 */
  acpAgentConfig?: AcpAgentConfig
  startedAt?: Date
  auth?: AuthService
  failDelayMs?: number
  env?: NodeJS.Dict<string>
  /** 当前 Agent 后端，只用于会话记录的全局诊断，不用于推断历史后端。 */
  agentBackend?: string
  /** 数据模式（isolated / shared）；缺省按 env 推断。 */
  dataMode?: "isolated" | "shared"
  /** 生产接入实时策略；不传只用于独立的历史契约测试。 */
  accessPolicy?: () => AccessPolicy | null
  /** 总览只读运行态；缺失的提供者按 unknown 返回，不用配置意图冒充运行事实。 */
  overviewRuntime?: OverviewRuntime
  /** 社区热点话题只读服务；测试注入假请求，缺省使用 AI Hot。 */
  hotTopics?: HotTopicsService
  news?: NewsService
  pushDispatch?: (text: string, recipient: string, actor: string, recheck: PushRecheck) => Promise<PushResult>
  /** 旧版独立测试的内存发送替身。 */
  dispatchSend?: (account: string, text: string) => Promise<void>
  /** MCP 令牌存储；不传则落 eabot_config/smbot_mcp_tokens.json（哈希存储）。 */
  mcpTokens?: McpTokenStore
  /** 独立于角色策略的 Web/MCP 单人推送。 */
  messagePush?: MessagePushService
  /** 此应用是否同时提供专用的回环 MCP 传输。 */
  messagePushMcpEnabled?: boolean
  /** 员工目录登录（浏览器 SSO + 长轮询）；不传则不挂登录接口。 */
  messagePushDirectoryLogin?: W3DirectoryLogin
  /** Daemon 接入服务：配对、节点状态与 agent 连接的唯一入口；多端口实例必须共享同一个服务（同一个接入监听）。 */
  acpDaemon?: AcpDaemonService
  /** 意见反馈存储；多端口实例应共享同一个存储（读-改-写与限频窗口都在进程内）。缺省按数据模式落 data/ 下的文件。 */
  feedback?: FeedbackStore
  /**
   * 优秀实践帖子与媒体存储；多端口实例应共享同一个存储（上传名额、限频窗口都在进程内）。
   * 缺省按数据模式落 data/ 下；null 表示存储起不来，优秀实践接口一律 503，平台其余功能照常。
   */
  community?: CommunityStore | null
  /** 两个管理应用共用同一个外部集成服务实例。 */
  xiaoluban?: { service: XiaolubanService; mcpAddress: (req: FastifyRequest) => IntegrationMcpAddress }
  /** 数字员工独立聊天运行时；两个管理监听共用同一实例。 */
  digitalEmployee?: DigitalEmployeeRuntime
  /** 隔离预览为数字员工运行时显式指定电脑在线状态与租约参数（不读真实环境、不等真实空闲时长）。 */
  digitalEmployeeOptions?: DigitalEmployeeRuntimeOptions
  /** 轻量应用存储；两个管理监听共用同一数据库实例。 */
  sharedApps?: SharedAppsStore
  /**
   * 智能路由运行时；两个管理监听共用同一实例。null 表示运行库起不来，接口一律 503，平台其余功能照常。
   * 未传（undefined）表示本次装配不提供智能路由，路由不注册。
   */
  channels?: Channels | null
  history?: OperationsHistory
  smartRouting?: SmartRoutingRuntime | null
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

const profileBody = z.strictObject({
  displayName: z.string().optional(),
  avatar: avatarChange.optional(),
}).refine(body => body.displayName !== undefined || body.avatar !== undefined)

/** 全局钩子拒绝带身份的写请求时进入审计的固定文案；不记原始 URL、查询串或请求体。 */
const DENIED_SCOPES: Record<AccessDenialCode, string> = {
  login_required: "未登录，拒绝访问管理接口",
  session_required: "仅提供独立 Bearer，不具备账号身份，拒绝访问账号管理",
  password_change_required: "尚未完成首次改密，拒绝访问",
  admin_required: "普通成员访问账号管理接口，拒绝",
  origin_rejected: "跨站请求，拒绝",
}

export async function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const pm2App = deps.pm2App || process.env.SMBOT_PM2_APP || PM2_APP_DEFAULT
  const auth = deps.auth ?? new AuthService({ dir: path.join(deps.baseDir, CONFIG_DIR_NAME), env: deps.env })
  const avatarDir = runtimeDataPath(deps.baseDir, "profileAvatars", deps.dataMode ?? dataMode(deps.env ?? process.env))
  const mobileAddress = (deps.env ?? process.env).SMBOT_MOBILE_ORIGIN?.trim()
  const mobile = mobileAddress ? { mobileOrigin: mobileOrigin(mobileAddress) } : {}
  // 仅在本人的登录、me 和资料保存响应中读取头像，账号名册和常规会话校验不加载图片。
  function publicUser(user: AuthUser) {
    return { ...(user.role === "user" ? mobile : {}), username: user.username, role: user.role, mustChangePassword: user.mustChangePassword,
      displayName: user.displayName, avatar: avatarView(avatarDir, user.id, user.avatar) }
  }
  const limiter = new LoginLimiter(5, 60_000)
  const failDelay = deps.failDelayMs ?? 300

  app.decorateRequest("authUser", null)
  app.decorateRequest("sessionToken", null)
  app.decorateRequest("adminBearer", false)
  // 无 body 的 POST（logout）经代理转发时可能带任意 content-type，不要因此 415
  app.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body === "" ? undefined : body))

  /** 只审计带身份的写请求被拒：匿名请求不落审计，避免未认证流量无成本地放大审计文件。 */
  const auditDenied = (req: FastifyRequest, route: string, code: AccessDenialCode) => {
    if (SAFE_HTTP_METHODS.has(req.method)) return
    const operator = req.authUser?.username ?? (req.adminBearer ? "bearer-token" : "")
    if (operator) {
      recordAdminAudit({ baseDir: deps.baseDir, operator, category: "名单与策略", action: "access-denied", target: route || "(unmatched)", scope: DENIED_SCOPES[code], allowed: false })
    }
  }

  app.addHook("preHandler", async (req, reply) => {
    // rawUrl 来自请求行，由客户端书写；route 是路由器实际匹配到的模板（未匹配、即 404 时为空串）。
    // 授权只按模板判定：模板来自已注册路由，不受客户端 URL 写法影响；未匹配路由仍要求平台登录或全局 Bearer。
    const rawUrl = req.url.split("?")[0] || ""
    const route = req.routeOptions.url ?? ""
    if (!rawUrl.startsWith("/api/") && !route.startsWith("/api/")) return
    const kind = routeAccessKind(route)
    // 公开路由不在此处统一加 no-store：health 允许中间层缓存；login 的处理器对全部响应（含失败）自行设置 no-store。
    if (kind === "public") return
    // 其余 API 响应（含错误与未匹配的 /api/*）一律不允许被缓存。
    reply.header("cache-control", "no-store")

    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? null
    const bearer = bearerOk(req, deps.token)
    req.sessionToken = token
    req.authUser = token ? auth.userBySession(token) : null
    req.adminBearer = bearer
    const user = req.authUser

    // 带会话 Cookie 的写请求必须同源（在 SameSite 之上再加一层）：显式跨源的请求一律拒绝。
    // 个人资料始终依赖 Cookie，即使同时传了 Bearer，也要校验同源。
    if (token && (!bearer || route === "/api/auth/profile") && !SAFE_HTTP_METHODS.has(req.method) && !isSameOriginRequest(req)) {
      auditDenied(req, route, "origin_rejected")
      return denyAccess(reply, "origin_rejected")
    }
    // 自助接口只操作自己的账号，由各处理器要求登录会话（Bearer 没有账号身份）。
    // 个人资料也属自助，但保持既有契约：待首次改密的会话仍不能修改个人资料。
    if (kind === "self") {
      if (route === "/api/auth/profile" && user?.mustChangePassword) {
        auditDenied(req, route, "password_change_required")
        return denyAccess(reply, "password_change_required")
      }
      return
    }
    // 全局 Bearer 保留原有平台能力：除账号管理外的路由都可访问，且不受会话的首次改密门禁影响。
    if (bearer && kind !== "account") return
    if (!user) {
      auditDenied(req, route, "login_required")
      return denyAccess(reply, bearer ? "session_required" : "login_required")
    }
    // 未完成首次改密的会话除自助接口外一律拒绝。
    if (user.mustChangePassword) {
      auditDenied(req, route, "password_change_required")
      return denyAccess(reply, "password_change_required")
    }
    // 成员 ACP 接口与平台通用接口都不按账号角色拦截；ACP 接口内部继续校验资源归属。
    if (kind === "member" || kind === "platform") return
    // 只剩账号管理：仅管理员。路由自身守卫另要求任意方法都同源，这里保留全局防线。
    if (user.role !== "admin") {
      auditDenied(req, route, "admin_required")
      return denyAccess(reply, "admin_required")
    }
    if (!isSameOriginRequest(req)) {
      auditDenied(req, route, "origin_rejected")
      return denyAccess(reply, "origin_rejected")
    }
    return
  })

  app.post("/api/auth/login", async (req, reply) => {
    // 登录响应带账号身份与 Set-Cookie：成功与失败一律不允许被缓存。
    reply.header("cache-control", "no-store")
    // 显式跨源的登录请求一律拒绝（后台与接口同源部署）；非浏览器客户端不带 Origin，不受影响。
    if (!isSameOriginRequest(req)) return denyAccess(reply, "origin_rejected")
    const ip = clientIp(req)
    const wait = limiter.blockedFor(ip)
    if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ ok: false, error: `尝试次数过多，请 ${wait} 秒后再试`, code: "rate_limited", retryAfter: wait })
    const body = (req.body ?? {}) as { username?: unknown; password?: unknown }
    const username = typeof body.username === "string" ? body.username.trim() : ""
    const password = typeof body.password === "string" ? body.password : ""
    const outcome = username && password ? auth.verifyLoginState(username, password) : null
    if (!outcome) {
      limiter.fail(ip)
      await new Promise((r) => setTimeout(r, failDelay))
      return reply.code(401).send({ ok: false, error: "账号或密码不正确", code: "invalid_credentials" })
    }
    // 密码正确但账号已停用：只有持正确凭据时才会看到这条提示，不构成账号枚举。
    if (outcome.status === "disabled") return reply.code(401).send({ ok: false, error: "账号已停用，请联系管理员", code: "account_disabled" })
    limiter.reset(ip)
    const user = outcome.user
    const { token } = auth.createSession(user.id)
    setSessionCookie(req, reply, token, Math.floor(SESSION_TTL_MS / 1000))
    return { ok: true, user: publicUser(user) }
  })

  app.get("/api/member-avatars/:revision", async (req, reply) => {
    reply.header("cross-origin-resource-policy", "same-origin").header("x-content-type-options", "nosniff")
    if (!req.authUser || req.authUser.mustChangePassword || !isSameOriginRequest(req)) return reply.code(403).send()
    const owner = auth.memberPhotoOwner((req.params as { revision: string }).revision)
    const photo = owner && avatarPhoto(avatarDir, owner.id, owner.avatar)
    if (!photo) return reply.code(404).send()
    return reply.type("image/png").send(photo)
  })

  app.get("/api/auth/me", async (req, reply) => {
    if (!req.authUser) return reply.code(401).send({ ok: false, error: "请先登录", code: "login_required" })
    return { user: publicUser(req.authUser) }
  })

  app.put("/api/auth/profile", async (req, reply) => {
    // 身份只认登录会话：Bearer 管理令牌没有账号身份，不能改个人资料。
    if (!req.authUser) return reply.code(401).send({ ok: false, error: "请先登录（令牌方式不能修改个人资料）", code: "login_required" })
    const parsed = profileBody.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "请提交有效的显示名或头像" })
    const { displayName, avatar } = parsed.data
    if (displayName !== undefined) {
      const checked = checkDisplayName(displayName)
      if (!checked.ok) return reply.code(400).send({ ok: false, error: checked.error })
    }
    try {
      const user = auth.updateProfile(req.authUser.id, displayName, avatar && { dir: avatarDir, change: avatar })
      if (!user) return reply.code(401).send({ ok: false, error: "请先登录", code: "login_required" })
      return { ok: true, user: publicUser(user) }
    } catch (cause) {
      if (cause instanceof AvatarConflict) return reply.code(409).send({ ok: false, error: "头像已更新，请刷新页面后重试" })
      if (cause instanceof InvalidAvatar) return reply.code(400).send({ ok: false, error: "头像图片无效，请重新选择" })
      // 与自助改密同一套失败口径：读取不出、写不进去都如实返回失败，不把没写进去的资料报成成功，
      // 也不回显底层异常或文件路径。
      const failure = accountStoreFailure(cause)
      log("账号", `修改个人资料未完成（${failure.code}）；操作人 ${req.authUser.username}`)
      return reply.code(failure.status).send({ ok: false, error: failure.message, code: failure.code })
    }
  })

  app.post("/api/auth/logout", async (req, reply) => {
    auth.destroySession(req.sessionToken)
    setSessionCookie(req, reply, "", 0)
    return { ok: true }
  })

  app.post("/api/auth/change-password", async (req, reply) => {
    if (!req.authUser) return reply.code(401).send({ ok: false, error: "请先登录（令牌方式不能修改账号密码）", code: "login_required" })
    const ip = clientIp(req)
    const wait = limiter.blockedFor(ip)
    if (wait > 0) return reply.code(429).header("retry-after", String(wait)).send({ ok: false, error: `尝试次数过多，请 ${wait} 秒后再试`, code: "rate_limited", retryAfter: wait })
    const body = (req.body ?? {}) as { currentPassword?: unknown; newPassword?: unknown }
    const cur = typeof body.currentPassword === "string" ? body.currentPassword : ""
    const next = typeof body.newPassword === "string" ? body.newPassword : ""
    let r: PasswordChangeResult
    try {
      r = auth.changePassword(req.authUser.id, cur, next, req.sessionToken)
    } catch (cause) {
      // 走到这里说明账号文件没有写成功：密码与会话都没有变化。只返回固定文案，不回显底层异常或文件路径。
      const failure = accountStoreFailure(cause)
      log("账号", `自助改密未完成（${failure.code}）；操作人 ${req.authUser.username}`)
      return reply.code(failure.status).send({ ok: false, error: failure.message, code: failure.code })
    }
    if (r === "wrong_current") {
      limiter.fail(ip)
      await new Promise((x) => setTimeout(x, failDelay))
      return reply.code(400).send({ ok: false, error: "当前密码不正确", code: "wrong_current_password" })
    }
    if (r === "too_short") return reply.code(400).send({ ok: false, error: `新密码至少 ${MIN_PASSWORD_LEN} 位`, code: "password_too_short" })
    if (r === "same") return reply.code(400).send({ ok: false, error: "新密码不能与当前密码相同", code: "password_same" })
    if (r === "ok_relogin_required") {
      // 密码已修改并落盘，不能报成失败；只是会话文件没能更新，当前会话下次请求会被凭据版本拒绝。
      log("账号", `自助改密已落盘，但会话文件未能更新，当前会话需重新登录；操作人 ${req.authUser.username}`)
      return { ok: true, reloginRequired: true }
    }
    return { ok: true }
  })

  // 账号管理：授权、同源与 no-store 绑定在账号路由自身的守卫上，只接受管理员 Cookie 会话。
  registerPlatformUserRoutes(app, { baseDir: deps.baseDir, auth, token: deps.token })
  registerTeamRoutes(app, deps)
  if (deps.xiaoluban) registerXiaolubanAdminRoutes(app, { baseDir: deps.baseDir, auth, token: deps.token, ...deps.xiaoluban })

  await app.register(async instance => {
    registerModelRoutes(instance, runtimeDataPath(deps.baseDir, "modelConfig", deps.dataMode ?? dataMode(deps.env ?? process.env)))
  })

  await app.register(async instance => {
    registerNoteRoutes(instance, runtimeDataPath(deps.baseDir, "notes", deps.dataMode ?? dataMode(deps.env ?? process.env)))
    const projectFor = registerProjectRoutes(instance, auth, runtimeDataPath(deps.baseDir, "projects", deps.dataMode ?? dataMode(deps.env ?? process.env)))
    registerTeamChatRoutes(instance, auth, runtimeDataPath(deps.baseDir, "teamChat", deps.dataMode ?? dataMode(deps.env ?? process.env)), Date.now, projectFor)
  })

  // 意见反馈：用户侧按 Cookie 会话归属隔离，管理侧由处理器强制管理员；no-store、同源与首次改密门禁沿用全局钩子。
  // 提交接口在读取请求体之前先过路由门禁（身份 / 长度 / 并发 / 限频），被全局钩子拒绝的写请求的审计沿用 auditDenied。
  registerFeedbackRoutes(app, {
    baseDir: deps.baseDir,
    dataMode: deps.dataMode ?? dataMode(deps.env ?? process.env),
    auth,
    token: deps.token,
    feedback: deps.feedback,
    auditDenied,
  })

  // 优秀实践：帖子与媒体只对平台用户的登录会话开放、按归属隔离；上传在读取请求体之前先过路由门禁，审计沿用 auditDenied。
  registerCommunityRoutes(app, {
    baseDir: deps.baseDir,
    dataMode: deps.dataMode ?? dataMode(deps.env ?? process.env),
    auth,
    token: deps.token,
    community: deps.community,
    auditDenied,
  })

  app.get("/api/admin/health", async () => ({ ok: true, service: "smbot-admin", time: nowText() }))

  registerHotTopicRoutes(app, deps.hotTopics)
  await app.register(async scope => registerNews(scope, deps.news))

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
    return {
      ok: true,
      time: nowText(),
      bot: {
        displayName: displayAssistantName(cfg.bot_display_name),
        adminAcct: cfg.admin_acct || "",
        selfSender: cfg.self_sender || "",
        // 运行事实：TS 进程始终 5 秒热加载（checkReload 不受 enable_config_hot_reload 键控制）
        hotReloadEnabled: true,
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
      pm2Note: `本后台只允许操作 TypeScript 进程 ${pm2App}，不会启动/停止/重启现网 Python 进程 weitsmbot，也不会动采集器或其他 PM2 应用。4080/4081/4082 仅只读展示。`,
    }
  })

  app.get("/api/admin/config", async () => {
    const schema = schemaOf(deps.baseDir)
    // 旧键名（如复数 modules_scan_interval_sec）折叠到现行键展示：现行键优先，旧值只作回退。
    const merged = canonicalConfigRecord({ ...deps.loader.current })
    const fileCfg = canonicalConfigRecord(deps.loader.readFileConfig())
    const secretFlags = deps.loader.secretsPresent()
    // 旧键名不单独出现：schema 里的旧拼写折叠到现行键（值已在上面的 canonical 视图里合并）
    const keys = new Set<string>()
    for (const key of [...Object.keys(schema.properties ?? {}), ...Object.keys(fileCfg), ...Object.keys(merged)]) {
      if (canonicalConfigKey(key) === key) keys.add(key)
    }
    keys.delete("_comment")
    keys.delete(ACCESS_POLICY_KEY)
    // 只限环境变量的保留命名空间（SMBOT_WEKNORA_*）：误写进 config.json / local.json 的也不回显，不依赖权限策略是否接线
    for (const key of keys) if (isReservedEnvConfigKey(key)) keys.delete(key)
    if (deps.accessPolicy) {
      for (const key of GOVERNED_CONFIG_KEYS) keys.delete(key)
      // 严格轨：MR 专属账号名单与新版权限策略并行会造成两个放行口径，治理模式下不展示不可改
      for (const key of STRICT_MR_ACCOUNT_KEYS) keys.delete(key)
    }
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
    const raw = body.values
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length) {
      return reply.code(400).send({ ok: false, error: "需要 values 对象" })
    }
    // 旧键名平滑迁移：按现行键落盘（如复数 modules_scan_interval_sec → 单数 module_scan_interval_sec）
    const patch = canonicalConfigRecord(raw)
    const schema = schemaOf(deps.baseDir)
    const props = schema.properties ?? {}
    const rejected: string[] = []
    const retired: string[] = []
    const unknown: string[] = []
    const fileCfg = canonicalConfigRecord(deps.loader.readFileConfig())
    for (const key of Object.keys(patch)) {
      // 只限环境变量的保留命名空间排在「磁盘上有没有这个键」之前：config.json 里误写了旧值也不因此变得可改
      if (SECRET_KEYS.has(key)
        || key === "_comment"
        || key === ACCESS_POLICY_KEY
        || isReservedEnvConfigKey(key)
        || (deps.accessPolicy && (GOVERNED_CONFIG_KEYS.has(key) || STRICT_MR_ACCOUNT_KEYS.has(key)))) rejected.push(key)
      else if (RETIRED_CONFIG_KEYS.has(key)) retired.push(key)
      else if (!(key in props) && !(key in fileCfg) && !isAdminConfigKey(key)) unknown.push(key)
    }
    if (rejected.length) return reply.code(400).send({ ok: false, error: "不允许通过此接口修改凭据、注释、新版人员权限或仅限环境变量的配置项（如 SMBOT_WEKNORA_*）", rejected })
    if (retired.length) return reply.code(400).send({ ok: false, error: "已退役的配置键（人员权限请用新版消息路由；其余键磁盘旧值仅兼容读取）", retired })
    if (unknown.length) return reply.code(400).send({ ok: false, error: "未知配置项", unknown })
    const l0: string[] = []
    for (const key of Object.keys(patch)) {
      const meta = fieldMeta(schema, key)
      if (meta.layer === "L0" || !meta.hotReload) l0.push(key)
    }
    try { deps.loader.writeFileConfig(patch) } catch (error) {
      const { message, conflicts } = error as Error & { conflicts?: string[] }
      return reply.code(400).send({ ok: false, error: message, conflicts })
    }
    return {
      ok: true, restartRequired: l0.length > 0, restartKeys: l0, reloaded: true,
      message: l0.length ? "含 L0 或需重启字段，请确认后再重启对应进程。" : "已写入。L1 字段约 5 秒内热生效（现网 Python Bot 若正在跑也会读到）。",
    }
  })

  const L2_DENIED = "路径不允许"
  const L2_MAX_BYTES = 2 * 1024 * 1024
  /** 可直接展示给调用方的 L2 错误；其它异常（文件系统错误等）一律按「路径不允许」处理，不回显底层信息与路径。 */
  class L2Error extends Error {}
  const l2Path = (rel: string) => {
    const normalized = rel.replace(/\\/g, "/").replace(/^\/+/, "")
    if (!normalized) throw new L2Error(L2_DENIED)
    const parts = normalized.split("/")
    const top = parts[0]
    if (!L2_ROOTS.includes(top || "")) throw new L2Error(L2_DENIED)
    // 先拒绝路径语义段，再做目录级包含检查；否则 prompts/../eabot_config 会仍落在 baseDir 内。
    if (parts.some((part) => !part || part === "." || part === ".." || part.includes(":") || part.includes("\0"))) {
      throw new L2Error(L2_DENIED)
    }
    if (parts.length < 2) throw new L2Error(L2_DENIED)
    const root = path.resolve(deps.baseDir, top!)
    const p = path.resolve(root, ...parts.slice(1))
    const assertL2Inside = (rootPath: string, targetPath: string) => {
      const relative = path.relative(path.resolve(rootPath), path.resolve(targetPath))
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new L2Error(L2_DENIED)
      }
    }
    assertL2Inside(root, p)
    // 白名单目录中的符号链接/联接点也不能把读写带出白名单根。
    let current = path.resolve(deps.baseDir)
    for (const part of parts) {
      current = path.join(current, part)
      try {
        if (lstatSync(current).isSymbolicLink()) throw new L2Error(L2_DENIED)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break
        throw error
      }
    }
    return { path: p, root, assertInside: assertL2Inside }
  }

  const requireL2File = (root: string, file: string, assertL2Inside: (rootPath: string, targetPath: string) => void) => {
    const realRoot = realpathSync(root)
    const realFile = realpathSync(file)
    assertL2Inside(realRoot, realFile)
    if (!statSync(realFile).isFile()) throw new L2Error(L2_DENIED)
    return realFile
  }

  const writeL2Text = (file: string, content: string) => {
    // 超限是调用方可修正的入参问题：在创建任何临时文件之前判定，用可直接展示的文案返回。
    if (Buffer.byteLength(content, "utf8") > L2_MAX_BYTES) throw new L2Error(`内容超过 ${L2_MAX_BYTES} 字节上限`)
    // 与配置 / 账号文件共用同一套原子写入：随机临时名 + 独占创建 + 替换，Windows 上短暂占用会重试。
    atomicWriteText(file, content, L2_MAX_BYTES)
  }

  const l2ErrorBody = (error: unknown) => ({ ok: false, error: error instanceof L2Error ? error.message : L2_DENIED })

  // ---- 名单与策略：新版权限策略接口（人员/角色/助手绑定）；旧三角色接口已随 Pi 策略退役 ----

  await registerAccessPolicyRoutes(app, deps, auth)
  registerAcpRoutes(app, deps)
  registerAcpEnvironmentRoutes(app, deps)
  registerAcpDirectoryRoutes(app, deps)
  registerAcpAgentConfigRoutes(app, deps)
  // Daemon 电脑管理与安装包下载：始终注册，由模块内部决定可用性（未接线时管理接口返回 503）。
  // 注册点位于全局 preHandler 之内，仍按路由模板 + 角色统一授权。
  registerAcpDaemonRoutes(app, deps)
  if (deps.digitalEmployee) registerDigitalEmployeeRoutes(app, { ...deps, auth }, deps.digitalEmployee)
  else {
    app.get("/api/admin/digital-employee/agents", async (_req, reply) => reply.code(503).send({ ok: false, error: "数字员工聊天服务暂不可用" }))
  }
  if (deps.sharedApps) registerSharedAppRoutes(app, deps, { store: deps.sharedApps, auth })
  else registerSharedAppUnavailableRoutes(app)
  if (deps.channels !== undefined) registerChannels(app, deps.baseDir, deps.channels)
  if (deps.smartRouting !== undefined) registerSmartRoutingRoutes(app, {
    baseDir: deps.baseDir, auth, projectFile: runtimeDataPath(deps.baseDir, "projects", deps.dataMode ?? dataMode(deps.env ?? process.env)),
  }, deps.smartRouting)
  app.get("/api/admin/roles", async (_req, reply) =>
    reply.code(410).send({ ok: false, error: "旧角色接口已停用，请使用新版消息路由（/api/admin/access-policy）" }))
  app.put("/api/admin/roles", async (_req, reply) =>
    reply.code(410).send({ ok: false, error: "旧角色接口已停用，请使用新版消息路由（/api/admin/access-policy）" }))

  // ---- 平台用户交办：对外派发（须明确收件人与内容范围，并审计）----

  app.post("/api/admin/dispatch", async (req, reply) => {
    const body = (req.body ?? {}) as { recipient?: unknown; text?: unknown; confirm?: unknown }
    const operator = operatorOf(req)
    const base = { baseDir: deps.baseDir, operator }
    const recipient = typeof body.recipient === "string" ? body.recipient.trim() : ""
    const text = typeof body.text === "string" ? body.text.trim() : ""

    // 治理模式：校验 → 绑定工号 → 推送范围 → 逐分片复核 → 审计，与 MCP send_message 共用 governedDispatch。
    // 失败时 error 文案与状态码沿用旧口径，另给机器可读的 reason / code 供界面说明「为什么发不了」。
    if (deps.accessPolicy) {
      const operatorId = req.authUser?.id
      const outcome = await governedDispatch(
        { baseDir: deps.baseDir, accessPolicy: deps.accessPolicy, pushDispatch: deps.pushDispatch },
        {
          recipient, text, confirm: body.confirm === true, operator, operatorId, action: "dispatch",
          sourceValid: () => operatorId !== undefined && auth.userBySession(req.sessionToken)?.id === operatorId,
        },
      )
      if (outcome.ok) return { ok: true, recipient: outcome.recipient, role: outcome.roleId, note: "已派发并记审计" }
      return reply.code(outcome.status).send({ ok: false, error: outcome.message, reason: outcome.reason, code: `dispatch_${outcome.reason}` })
    }

    const auditDeny = (scope: string) => recordAdminAudit({ ...base, category: "对外派发", action: "dispatch", target: recipient || "-", scope, allowed: false })
    if (body.confirm !== true) {
      auditDeny("缺少显式确认（confirm=true），拒绝派发")
      return reply.code(400).send({ ok: false, error: "对外派发必须显式确认（confirm=true），并明确收件人与内容范围" })
    }
    if (!validAccount(recipient)) {
      auditDeny("收件人账号格式无效，拒绝派发")
      return reply.code(400).send({ ok: false, error: "收件人账号格式无效（个人工号或群 ID）" })
    }
    if (!text) {
      auditDeny("内容为空，拒绝派发")
      return reply.code(400).send({ ok: false, error: "需要 text（派发内容）" })
    }
    if (text.length > 6000) {
      auditDeny(`内容 ${text.length} 字超过上限，拒绝派发`)
      return reply.code(400).send({ ok: false, error: `内容过长（${text.length} 字，上限 6000）` })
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
      if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) continue
      const walk = (d: string, prefix: string) => {
        for (const name of readdirSync(d)) {
          const full = path.join(d, name)
          const rel = prefix ? `${prefix}/${name}` : `${root}/${name}`
          if (lstatSync(full).isSymbolicLink()) continue
          if (statSync(full).isDirectory()) walk(full, rel)
          else if (statSync(full).isFile()) files.push(rel.replace(/\\/g, "/"))
        }
      }
      walk(dir, root)
    }
    // 活跃项 = 全量文件去掉共享回退项（Python 侧继续用）与退役孤儿项；现行答疑/帮助入口：
    // prompts/acp-qa.md 与 templates/acp-help-text.md。
    const active = files.filter((f) => !L2_SHARED_FALLBACK.has(f) && !L2_RETIRED.has(f))
    return { ok: true, files, active }
  })
  app.get("/api/admin/l2-file", async (req, reply) => {
    const rel = (req.query as { path?: unknown }).path
    try {
      if (typeof rel !== "string") throw new L2Error(L2_DENIED)
      const target = l2Path(rel)
      if (!existsSync(target.path)) return reply.code(404).send({ ok: false, error: "not found" })
      const file = requireL2File(target.root, target.path, target.assertInside)
      return { ok: true, path: rel, content: readFileSync(file, "utf8") }
    } catch (error) {
      return reply.code(400).send(l2ErrorBody(error))
    }
  })
  app.put("/api/admin/l2-file", async (req, reply) => {
    const body = (req.body ?? {}) as { path?: unknown; content?: unknown }
    try {
      if (typeof body.path !== "string" || typeof body.content !== "string") throw new L2Error(L2_DENIED)
      const target = l2Path(body.path)
      const parent = path.dirname(target.path)
      if (!existsSync(target.path) || !existsSync(parent)) throw new L2Error(L2_DENIED)
      const file = requireL2File(target.root, target.path, target.assertInside)
      writeL2Text(file, body.content)
      return { ok: true }
    } catch (error) {
      if (error instanceof L2Error) return reply.code(400).send(l2ErrorBody(error))
      // 路径校验已通过之后的写入故障（占用、磁盘、权限）：不是路径问题，按服务端故障返回；只记错误码，不回显路径。
      log("后台", `L2 文件写入失败：${String((error as NodeJS.ErrnoException).code ?? "unknown").slice(0, 32)}`)
      return reply.code(500).send({ ok: false, error: "写入失败，请稍后重试" })
    }
  })

  // 旧「FAQ 知识治理」「定时任务」「模型配置」后台接口已随对应功能退役（知识/任务改走聊天侧与新版消息路由）。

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
    if (source === "admin-audit") return { ok: true, source, path: p, lines: readAdminAudit(deps.baseDir, n).map(row => JSON.stringify(row)) }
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

  await registerOverviewRoutes(app, deps)
  await registerSessionsRoutes(app, deps)

  if (deps.messagePush) {
    registerMessagePushRoutes(app, auth, deps.messagePush, deps.messagePushDirectoryLogin)
    await registerMcpKeyRoutes(app, { baseDir: deps.baseDir, auth, push: deps.messagePush, enabled: deps.messagePushMcpEnabled === true })
  }

  // MCP（/mcp 与令牌管理接口）：治理模式下启用，与手动派发共用授权链与审计。
  if (deps.accessPolicy) registerMcpRoutes(app, { baseDir: deps.baseDir, auth, accessPolicy: deps.accessPolicy, pushDispatch: deps.pushDispatch, tokens: deps.mcpTokens ?? new McpTokenStore(path.join(deps.baseDir, CONFIG_DIR_NAME)) })
}

