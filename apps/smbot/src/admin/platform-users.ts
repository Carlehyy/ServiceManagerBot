/**
 * 平台账号管理：管理员创建成员账号、重置密码、停用 / 启用。
 *
 * 安全口径：
 * - 授权边界绑定在账号路由自身的守卫上（路由级 onRequest，先于全局钩子与请求体解析）：
 *   no-store → 管理员 Cookie 会话（已完成首次改密）→ 同源。全局管理 Bearer 不具备账号身份，一律 403。
 * - 守卫按路由器实际匹配到的模板识别账号路由，不受请求行里客户端 URL 写法的影响。
 * - 审计只写固定文案与稳定 code：操作人、动作、目标（账号 ID / 工号）、结果范围；不含邮箱、姓名、口令、哈希或底层异常。
 *   匿名请求不落审计，避免未认证流量无成本地放大审计文件。
 *
 * 本文件同时导出全局授权用的路由分类（routeAccessKind）：管理路由的全局钩子据此决定
 * “公开 / 自助 / 成员可用 / 账号管理 / 平台通用”。平台通用接口对完成首次改密的登录会话与全局 Bearer 开放。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { normalizePersonId } from "../validators.js"
import { recordAdminAudit } from "./audit.js"
import {
  AccountStoreError,
  DEFAULT_USER,
  PLATFORM_EMAIL_MAX_LENGTH,
  PLATFORM_NAME_MAX_LENGTH,
  isSameOriginRequest,
  platformUserAccess,
  type AuthService,
  type PlatformAccount,
} from "./auth.js"

export const PLATFORM_USERS_PATH = "/api/admin/platform-users"
/** 单个账号的状态修改（停用 / 启用）。 */
export const PLATFORM_USERS_ITEM_PATH = `${PLATFORM_USERS_PATH}/:id`
/** 重置子路径的路由模板；与路由器匹配后 req.routeOptions.url 的写法一致。 */
export const PLATFORM_USERS_RESET_PATH = `${PLATFORM_USERS_PATH}/:id/reset-password`

/** 账号管理的实际路由：列表、创建（签发一次性初始密码）、重置、停用启用。 */
export type PlatformUserAction =
  | "platform-user-list"
  | "platform-user-create"
  | "platform-user-reset-password"
  | "platform-user-disable"
  | "platform-user-enable"

/**
 * 普通成员（role=user）可以按资源归属访问的 ACP 路由模板。授权按路由器匹配到的模板精确比对，
 * 不按 URL 前缀放行；成员对这些接口的读写范围由各接口自行校验，管理员可访问全部资源。
 */
export const MEMBER_ROUTE_TEMPLATES: readonly string[] = [
  "/api/admin/acp/workspace",
  "/api/admin/acp/host-history",
  "/api/admin/channels/history",
  "/api/admin/acp/openbot",
  "/api/admin/acp/test",
  "/api/admin/acp/environments",
  "/api/admin/acp/environments/install",
  "/api/admin/acp/environments/config",
  "/api/admin/acp/directories",
  "/api/admin/acp/hosts/pairing",
  "/api/admin/acp/pairing/:code",
  "/api/admin/acp/hosts/:hostId/revoke",
  "/api/admin/acp/hosts/:hostId/default",
  "/api/admin/acp/hosts/:hostId/autoUpgrade",
  "/api/admin/acp/hosts/:hostId/upgrade",
  "/api/admin/acp/hosts/:hostId/telemetry",
  "/api/admin/acp/assistants/:id/welink-identity",
  "/api/admin/digital-employee/agents",
  "/api/admin/digital-employee/agents/:id/models",
  "/api/admin/digital-employee/agents/:id/model-list",
  "/api/admin/digital-employee/agents/:id/files",
  "/api/admin/digital-employee/conversations",
  "/api/admin/digital-employee/conversations/:id",
  "/api/admin/digital-employee/conversations/:id/export",
  "/api/admin/digital-employee/conversations/:id/messages",
  "/api/admin/digital-employee/conversations/:id/events",
  "/api/admin/digital-employee/conversations/:id/asks/:askId/answer",
  "/api/admin/digital-employee/conversations/:id/cancel",
  "/api/admin/projects",
  "/api/admin/projects/members",
  "/api/admin/projects/:id",
  "/api/admin/projects/:id/tasks",
  "/api/admin/projects/tasks/:id",
  "/api/admin/projects/tasks/:id/progress",
  "/api/admin/shared-apps",
  "/api/admin/shared-apps/:id",
  "/api/admin/shared-apps/trash",
  "/api/admin/shared-apps/:id/trash",
  "/api/admin/shared-apps/:id/publish",
  "/api/admin/shared-apps/web",
  "/api/admin/shared-apps/:id/versions",
  "/api/admin/shared-apps/:id/download",
  "/api/admin/shared-apps/:id/page",
  "/api/admin/shared-apps/:id/icon",
  "/api/admin/shared-apps/:id/records",
  "/api/admin/shared-apps/:id/records/:recordId",
  "/api/admin/acp/assistants/:id/share",
  "/api/team-chat/inbox",
  "/api/team-chat/search",
  "/api/team-chat/messages",
  "/api/team-chat/send",
  "/api/team-chat/files/:id",
  "/api/team-chat/read",
  "/api/notes",
  "/api/notes/diagnostics",
  "/api/notes/:id",
  "/api/models",
  "/api/models/probe",
  "/api/admin/smart-routing",
  "/api/admin/smart-routing/settings",
  "/api/admin/smart-routing/channels/:id",
  "/api/admin/smart-routing/channels/:id/test",
  "/api/admin/smart-routing/channels/:id/rotate",
  "/api/admin/smart-routing/items/:id/task",
  "/api/admin/smart-routing/rules",
  "/api/admin/smart-routing/keys",
  "/api/admin/smart-routing/keys/:id",
  "/api/admin/smart-routing/events",
  "/api/admin/smart-routing/events/:id",
  "/api/admin/smart-routing/draft",
  "/api/admin/smart-routing/runs",
  "/api/admin/smart-routing/runs/:id",
  "/api/admin/smart-routing/attention",
  "/api/admin/smart-routing/attention/count",
  "/api/admin/smart-routing/strategy",
  "/api/admin/smart-routing/notices",
  "/api/admin/smart-routing/notices/:id",
  "/api/admin/smart-routing/attention/:id/discuss",
  "/api/admin/smart-routing/attention/:id",
]

/** 无需登录即可访问。 */
const PUBLIC_ROUTES: ReadonlySet<string> = new Set(["/api/admin/health", "/api/auth/team-name", "/api/auth/login", "/api/daemon/download", "/api/daemon/update", "/api/daemon/poll"])
/** 任何登录会话（含待首次改密）都可访问：只操作自己的账号。个人资料也属自助，但沿用首次改密门禁。 */
const SELF_SERVICE_ROUTES: ReadonlySet<string> = new Set(["/api/auth/me", "/api/auth/logout", "/api/auth/change-password", "/api/auth/profile"])
const ACCOUNT_ROUTES: ReadonlySet<string> = new Set([PLATFORM_USERS_PATH, PLATFORM_USERS_ITEM_PATH, PLATFORM_USERS_RESET_PATH])

export type RouteAccessKind = "public" | "self" | "member" | "account" | "platform"

/**
 * 路由模板 → 访问类别。未匹配到路由（404）时模板为空串，按平台通用接口处理：仍须登录或全局 Bearer。
 * 入参必须是 req.routeOptions.url 这类由路由器给出的模板，不能传入原始 URL。
 */
export function routeAccessKind(template: string): RouteAccessKind {
  if (!template) return "platform"
  if (PUBLIC_ROUTES.has(template)) return "public"
  if (SELF_SERVICE_ROUTES.has(template)) return "self"
  if (ACCOUNT_ROUTES.has(template)) return "account"
  if (MEMBER_ROUTE_TEMPLATES.includes(template)) return "member"
  return "platform"
}

export function isPlatformUserRoute(template: string | null | undefined): boolean {
  return typeof template === "string" && ACCOUNT_ROUTES.has(template)
}

export function isMemberRoute(template: string | null | undefined): boolean {
  return typeof template === "string" && MEMBER_ROUTE_TEMPLATES.includes(template)
}

/** 原始 URL 前缀。只作 no-store 等无害判断的辅助信号，不单独承担授权判定。 */
export function isPlatformUsersPath(url: string): boolean {
  return url === PLATFORM_USERS_PATH || url.startsWith(`${PLATFORM_USERS_PATH}/`)
}

export type AccessDenialCode =
  | "login_required"
  | "session_required"
  | "password_change_required"
  | "admin_required"
  | "origin_rejected"

export const ACCESS_DENIED: Record<AccessDenialCode, { status: number; message: string }> = {
  login_required: { status: 401, message: "请先登录" },
  session_required: { status: 403, message: "账号管理需要管理员登录会话" },
  password_change_required: { status: 403, message: "请先修改初始密码" },
  admin_required: { status: 403, message: "仅管理员可执行此操作" },
  origin_rejected: { status: 403, message: "不允许跨站请求" },
}

/** 统一的拒绝响应：固定文案 + 稳定 code，不回显任何请求内容。 */
export function denyAccess(reply: FastifyReply, code: AccessDenialCode) {
  const denial = ACCESS_DENIED[code]
  return reply.code(denial.status).send({ ok: false, error: denial.message, code })
}

export interface PlatformUserRouteDeps {
  baseDir: string
  auth: AuthService
  /** 管理端 Bearer 令牌。账号管理只用它区分“仅 Bearer”的拒绝口径，不因此授予访问权。 */
  token: string
}

/** 账号文件异常的对外口径：固定文案与稳定 code，不回显底层异常或文件路径。 */
export function accountStoreFailure(cause: unknown): { status: number; code: string; message: string; scope: string } {
  return cause instanceof AccountStoreError
    ? { status: 503, code: "account_store_unavailable", message: "账号存储暂时不可用，请稍后重试", scope: "账号存储不可用" }
    : { status: 500, code: "account_store_write_failed", message: "账号保存失败，请稍后重试", scope: "账号存储写入失败" }
}

/**
 * 账号管理审计：操作人、动作、目标（账号 ID / 工号或 "-"）、结果范围。
 * 只写固定文案与稳定 code，不含邮箱、姓名、口令、哈希或底层异常。
 */
function audit(baseDir: string, operator: string, action: PlatformUserAction, target: string, scope: string, allowed: boolean): void {
  if (!operator) return
  recordAdminAudit({ baseDir, operator, category: "名单与策略", action, target, scope, allowed })
}

function error(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ ok: false, error: message, code })
}

function storeError(reply: FastifyReply, cause: unknown) {
  const failure = accountStoreFailure(cause)
  return error(reply, failure.status, failure.code, failure.message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/** 账号路由守卫的拒绝原因 → 进入审计的固定文案。 */
const GUARD_DENIAL_SCOPES: Record<AccessDenialCode, string> = {
  login_required: "未登录，拒绝访问平台账号管理",
  session_required: "仅提供独立 Bearer，不具备账号身份，拒绝访问平台账号管理",
  password_change_required: "尚未完成首次改密，拒绝访问平台账号管理",
  admin_required: "非管理员，拒绝访问平台账号管理",
  origin_rejected: "跨站请求，拒绝访问平台账号管理",
}

type CreateRejectionCode = Exclude<ReturnType<AuthService["createPlatformUser"]>, { ok: true }>["code"]

const CREATE_REJECTIONS: Record<CreateRejectionCode, string> = {
  invalid_username: "工号格式无效，拒绝创建",
  reserved_username: "admin 为保留账号，拒绝创建",
  invalid_name: "姓名格式无效，拒绝创建",
  invalid_email: "邮箱格式无效，拒绝创建",
  invalid_role: "角色取值无效（只允许 admin / user），拒绝创建",
  reserved_role: "管理员只有保留账号 admin 一个，拒绝新增管理员",
  employee_id_conflict: "工号已存在平台账号，拒绝创建",
}

const CREATE_REJECTION_MESSAGES: Record<Exclude<CreateRejectionCode, "reserved_username" | "employee_id_conflict">, string> = {
  invalid_username: "请输入有效的完整工号",
  invalid_name: `姓名必填，且不能超过 ${PLATFORM_NAME_MAX_LENGTH} 个字符`,
  invalid_email: `请输入有效且长度不超过 ${PLATFORM_EMAIL_MAX_LENGTH} 的邮箱`,
  invalid_role: "角色只允许 admin 或 user",
  reserved_role: "管理员只有系统保留的 admin 一个账号，这里只能添加普通成员",
}

/**
 * 绑定在账号路由自身的守卫：no-store → 管理员会话 → 同源，四条账号路由共用。
 * 作为路由级 onRequest 先于全局钩子和请求体解析执行，不依赖任何按 URL 字符串的分类。
 * 账号身份用 platformUserAccess 实时重查会话（任何阶段都可用），并把结果写回请求上下文。
 */
function platformUserGuard(deps: PlatformUserRouteDeps, action: PlatformUserAction) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    reply.header("cache-control", "no-store")
    const access = platformUserAccess(req, deps)
    const operator = access.user?.username ?? (access.bearer ? "bearer-token" : "")
    // operator 为空表示匿名；其余拒绝都带可审计的操作人标识（登录名或固定 bearer-token）。
    const denial: AccessDenialCode | null = !access.user
      ? access.bearer ? "session_required" : "login_required"
      : access.user.mustChangePassword ? "password_change_required"
        : !access.isAdmin ? "admin_required" : null
    if (denial) {
      audit(deps.baseDir, operator, action, "-", GUARD_DENIAL_SCOPES[denial], false)
      return denyAccess(reply, denial)
    }
    // 显式带 Origin 且与访问地址不同源的请求一律拒绝；浏览器同源 GET 不带 Origin，不受影响。
    if (!isSameOriginRequest(req)) {
      audit(deps.baseDir, operator, action, "-", GUARD_DENIAL_SCOPES.origin_rejected, false)
      return denyAccess(reply, "origin_rejected")
    }
    return undefined
  }
}

function accountIdOf(req: FastifyRequest): number | null {
  const raw = String((req.params as { id?: string }).id ?? "")
  return /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

const accountTarget = (user: PlatformAccount) => `${user.id} / ${user.username}`

export function registerPlatformUserRoutes(app: FastifyInstance, deps: PlatformUserRouteDeps): void {
  const operatorOf = (req: FastifyRequest) => req.authUser?.username ?? ""

  app.get(PLATFORM_USERS_PATH, { onRequest: platformUserGuard(deps, "platform-user-list") }, async (req, reply) => {
    try {
      // 这一页列的是管理员添加的普通成员。保留账号 admin 不是被管理的对象：它不可重置、不可停用，
      // 密码只经账户菜单自助修改，所以不占一行；旧数据里已是 admin 角色的其它账号照常列出。
      return { users: deps.auth.listPlatformAccounts(req.authUser?.id).filter((account) => account.username !== DEFAULT_USER) }
    } catch (cause) {
      return storeError(reply, cause)
    }
  })

  app.post(PLATFORM_USERS_PATH, { onRequest: platformUserGuard(deps, "platform-user-create") }, async (req, reply) => {
    const operator = operatorOf(req)
    if (!isRecord(req.body)) {
      audit(deps.baseDir, operator, "platform-user-create", "-", "请求体格式不正确，拒绝创建", false)
      return error(reply, 400, "invalid_request", "请求体格式不正确")
    }
    // 审计目标只取能规范化的工号；其它输入（包括误填进用户名字段的敏感内容）不进入审计。
    const requested = normalizePersonId(req.body.username) ?? "-"
    let result: ReturnType<AuthService["createPlatformUser"]>
    try {
      result = deps.auth.createPlatformUser(req.body)
    } catch (cause) {
      const failure = accountStoreFailure(cause)
      audit(deps.baseDir, operator, "platform-user-create", requested, `${failure.scope}，未创建账号`, false)
      return storeError(reply, cause)
    }
    if (!result.ok) {
      audit(deps.baseDir, operator, "platform-user-create", result.code === "reserved_username" ? "admin" : requested, CREATE_REJECTIONS[result.code], false)
      const status = result.code === "employee_id_conflict" || result.code === "reserved_username" ? 409 : 400
      return result.code === "employee_id_conflict"
        ? error(reply, status, result.code, "该工号已存在平台账号")
        : result.code === "reserved_username"
          ? error(reply, status, result.code, "admin 为保留账号，不能创建")
          : error(reply, status, result.code, CREATE_REJECTION_MESSAGES[result.code])
    }
    audit(deps.baseDir, operator, "platform-user-create", accountTarget(result.user),
      `创建平台账号；角色 ${result.user.role}；初始密码仅本次响应展示`, true)
    return reply.code(201).send({ user: result.user, initialPassword: result.initialPassword })
  })

  app.post(PLATFORM_USERS_RESET_PATH, { onRequest: platformUserGuard(deps, "platform-user-reset-password") }, async (req, reply) => {
    const operator = operatorOf(req)
    const id = accountIdOf(req)
    if (id === null) {
      audit(deps.baseDir, operator, "platform-user-reset-password", "-", "账号 ID 无效，拒绝重置", false)
      return error(reply, 400, "invalid_user_id", "账号 ID 无效")
    }
    let result: ReturnType<AuthService["resetPlatformPassword"]>
    try {
      result = deps.auth.resetPlatformPassword(id)
    } catch (cause) {
      const failure = accountStoreFailure(cause)
      audit(deps.baseDir, operator, "platform-user-reset-password", String(id), `${failure.scope}，未重置密码`, false)
      return storeError(reply, cause)
    }
    if (!result.ok) {
      audit(deps.baseDir, operator, "platform-user-reset-password", String(id), result.code === "reserved_account"
        ? "admin 为保留账号，拒绝在此重置"
        : "平台账号不存在，未重置", false)
      return result.code === "reserved_account"
        ? error(reply, 409, result.code, "admin 为保留账号，不能在此重置密码")
        : error(reply, 404, result.code, "平台账号不存在")
    }
    audit(deps.baseDir, operator, "platform-user-reset-password", accountTarget(result.user),
      `重置平台账号密码；旧密码与旧会话失效${result.sessionsCleared ? "" : "；旧会话清理未落盘，已由凭据版本拒绝"}`, true)
    return reply.code(200).send({ user: result.user, initialPassword: result.initialPassword })
  })

  app.patch(PLATFORM_USERS_ITEM_PATH, { bodyLimit: 1024, onRequest: platformUserGuard(deps, "platform-user-disable") }, async (req, reply) => {
    const operator = operatorOf(req)
    const id = accountIdOf(req)
    if (id === null) {
      audit(deps.baseDir, operator, "platform-user-disable", "-", "账号 ID 无效，拒绝修改启用状态", false)
      return error(reply, 400, "invalid_user_id", "账号 ID 无效")
    }
    const enabled = isRecord(req.body) && typeof req.body.enabled === "boolean"
      && Object.keys(req.body).every((key) => key === "enabled") ? req.body.enabled : null
    if (enabled === null) {
      audit(deps.baseDir, operator, "platform-user-disable", String(id), "请求体格式不正确，拒绝修改启用状态", false)
      return error(reply, 400, "invalid_request", "需要 enabled 布尔值")
    }
    const action: PlatformUserAction = enabled ? "platform-user-enable" : "platform-user-disable"
    let result: ReturnType<AuthService["setPlatformUserEnabled"]>
    try {
      result = deps.auth.setPlatformUserEnabled(id, enabled, req.authUser?.id ?? -1)
    } catch (cause) {
      const failure = accountStoreFailure(cause)
      audit(deps.baseDir, operator, action, String(id), `${failure.scope}，未修改启用状态`, false)
      return storeError(reply, cause)
    }
    if (!result.ok) {
      audit(deps.baseDir, operator, action, String(id), ENABLE_REJECTIONS[result.code], false)
      return error(reply, ENABLE_REJECTION_STATUS[result.code], result.code, ENABLE_REJECTION_MESSAGES[result.code])
    }
    audit(deps.baseDir, operator, action, accountTarget(result.user), result.changed
      ? (enabled
        ? "启用平台账号；停用前的旧会话不会恢复"
        : `停用平台账号；该账号的登录与会话立即失效${result.sessionsCleared ? "" : "；旧会话清理未落盘，已由凭据版本拒绝"}`)
      : "启用状态未变化，未写入", true)
    return { user: result.user }
  })
}

type EnableRejectionCode = Exclude<ReturnType<AuthService["setPlatformUserEnabled"]>, { ok: true }>["code"]

const ENABLE_REJECTIONS: Record<EnableRejectionCode, string> = {
  user_not_found: "平台账号不存在，未修改启用状态",
  reserved_account: "admin 为保留账号，不能停用",
  self_disable: "不能停用当前登录的账号",
  last_admin: "停用后没有任何启用的管理员，拒绝",
}

const ENABLE_REJECTION_STATUS: Record<EnableRejectionCode, number> = {
  user_not_found: 404,
  reserved_account: 409,
  self_disable: 409,
  last_admin: 409,
}

const ENABLE_REJECTION_MESSAGES: Record<EnableRejectionCode, string> = {
  user_not_found: "平台账号不存在",
  reserved_account: "admin 为保留账号，不能停用",
  self_disable: "不能停用当前登录的账号",
  last_admin: "至少保留一名启用的管理员",
}
