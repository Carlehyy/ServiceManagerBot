import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { isSameOrigin } from "../message-push/origin.js"
import { normalizePersonId } from "../validators.js"
import { recordAdminAudit } from "./audit.js"
import { AccountStoreError, PLATFORM_EMAIL_MAX_LENGTH, PLATFORM_NAME_MAX_LENGTH, SESSION_COOKIE, parseCookies, type AuthService } from "./auth.js"
import { tokenOk } from "./token.js"

export const PLATFORM_USERS_PATH = "/api/admin/platform-users"
/** 重置子路径的路由模板；与路由器匹配后 req.routeOptions.url 的写法一致。 */
export const PLATFORM_USERS_RESET_PATH = `${PLATFORM_USERS_PATH}/:id/reset-password`

/** 账号管理的三个实际路由：列表、创建（签发一次性初始密码）、重置。 */
export type PlatformUserAction = "platform-user-list" | "platform-user-create" | "platform-user-reset-password"

/**
 * 账号管理路由的识别以路由器实际匹配到的模板为准。模板来自已注册路由，
 * 不受请求行里客户端 URL 写法的影响；未匹配到路由（404）时为 undefined。
 */
export function isPlatformUserRoute(template: string | null | undefined): boolean {
  return template === PLATFORM_USERS_PATH || template === PLATFORM_USERS_RESET_PATH
}

/** 原始 URL 前缀。只作 no-store 等无害判断的辅助信号，不再单独承担授权判定。 */
export function isPlatformUsersPath(url: string): boolean {
  return url === PLATFORM_USERS_PATH || url.startsWith(`${PLATFORM_USERS_PATH}/`)
}

export interface PlatformUserRouteDeps {
  baseDir: string
  auth: AuthService
  /** 管理端 Bearer 令牌。账号管理只用它区分“仅 Bearer”的拒绝口径，不因此授予访问权。 */
  token: string
}

interface Denial {
  status: number
  code: string
  message: string
  /** 进入审计的固定文案。 */
  scope: string
}

/**
 * 账号管理边界的唯一授权判定：只接受已完成首次改密的管理员 Cookie 会话。
 * 解析结果写回 req.sessionToken / req.authUser，供后续钩子与处理器复用。
 * operator 为空表示匿名；其余拒绝都带可审计的操作人标识（登录名或固定 bearer-token）。
 */
function platformUserAccess(req: FastifyRequest, deps: Pick<PlatformUserRouteDeps, "auth" | "token">): { operator: string; denial: Denial | null } {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  req.sessionToken = token ?? null
  req.authUser = deps.auth.userBySession(token)
  if (!req.authUser) {
    return tokenOk(req.headers.authorization, deps.token)
      ? { operator: "bearer-token", denial: { status: 403, code: "session_required", message: "平台账号管理需要管理员登录会话", scope: "仅提供独立 Bearer，不具备账号身份，拒绝访问平台账号管理" } }
      : { operator: "", denial: { status: 401, code: "login_required", message: "请先登录", scope: "未登录，拒绝访问平台账号管理" } }
  }
  const operator = req.authUser.username
  if (req.authUser.mustChangePassword) {
    return { operator, denial: { status: 403, code: "password_change_required", message: "请先修改初始密码", scope: "尚未完成首次改密，拒绝访问平台账号管理" } }
  }
  if (req.authUser.role !== "admin") {
    return { operator, denial: { status: 403, code: "admin_required", message: "仅管理员可管理平台账号", scope: "非管理员，拒绝访问平台账号管理" } }
  }
  return { operator, denial: null }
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
 * 匿名请求不落审计，避免未认证流量无成本地放大审计文件。
 */
function audit(baseDir: string, operator: string, action: PlatformUserAction, target: string, scope: string, allowed: boolean): void {
  if (!operator) return
  recordAdminAudit({ baseDir, operator, category: "名单与策略", action, target, scope, allowed })
}

function error(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: message, code })
}

function storeError(reply: FastifyReply, cause: unknown) {
  const failure = accountStoreFailure(cause)
  return error(reply, failure.status, failure.code, failure.message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

type CreateRejectionCode = Exclude<ReturnType<AuthService["createPlatformUser"]>, { ok: true }>["code"]

const CREATE_REJECTIONS: Record<CreateRejectionCode, string> = {
  invalid_username: "工号格式无效，拒绝创建",
  reserved_username: "admin 为保留账号，拒绝创建",
  invalid_name: "姓名格式无效，拒绝创建",
  invalid_email: "邮箱格式无效，拒绝创建",
  employee_id_conflict: "工号已存在平台账号，拒绝创建",
}

/**
 * 绑定在账号路由自身的守卫：no-store → 管理员会话 → 同源，三条账号路由共用。
 * 作为路由级 onRequest 先于全局钩子和请求体解析执行，不依赖任何按 URL 字符串的分类。
 */
function platformUserGuard(deps: PlatformUserRouteDeps, action: PlatformUserAction) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    reply.header("cache-control", "no-store")
    const { operator, denial } = platformUserAccess(req, deps)
    if (denial) {
      audit(deps.baseDir, operator, action, "-", denial.scope, false)
      return error(reply, denial.status, denial.code, denial.message)
    }
    // 显式带 Origin 且与 Host 不同源的请求一律拒绝；浏览器同源 GET 不带 Origin，不受影响。
    if (!isSameOrigin(req)) {
      audit(deps.baseDir, operator, action, "-", "跨站请求，拒绝", false)
      return error(reply, 403, "origin_rejected", "不允许跨站管理平台账号")
    }
    return undefined
  }
}

export function registerPlatformUserRoutes(app: FastifyInstance, deps: PlatformUserRouteDeps): void {
  const operatorOf = (req: FastifyRequest) => req.authUser?.username ?? ""

  app.get(PLATFORM_USERS_PATH, { onRequest: platformUserGuard(deps, "platform-user-list") }, async (_req, reply) => {
    try {
      return { users: deps.auth.listPlatformAccounts() }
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
      return error(reply, status, result.code, result.code === "employee_id_conflict"
        ? "该工号已存在平台账号"
        : result.code === "reserved_username"
          ? "admin 为保留账号，不能创建"
          : result.code === "invalid_name"
            ? `姓名必填，且不能超过 ${PLATFORM_NAME_MAX_LENGTH} 的字符`
            : result.code === "invalid_email"
              ? `请输入有效且长度不超过 ${PLATFORM_EMAIL_MAX_LENGTH} 的邮箱`
              : "请输入有效的完整工号")
    }
    audit(deps.baseDir, operator, "platform-user-create", `${result.user.id} / ${result.user.username}`, "创建平台账号；角色 user；初始密码仅本次响应展示", true)
    return reply.code(201).send({ user: result.user, initialPassword: result.initialPassword })
  })

  app.post(PLATFORM_USERS_RESET_PATH, { onRequest: platformUserGuard(deps, "platform-user-reset-password") }, async (req, reply) => {
    const operator = operatorOf(req)
    const raw = String((req.params as { id?: string }).id ?? "")
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      audit(deps.baseDir, operator, "platform-user-reset-password", "-", "账号 ID 无效，拒绝重置", false)
      return error(reply, 400, "invalid_user_id", "账号 ID 无效")
    }
    let result: ReturnType<AuthService["resetPlatformPassword"]>
    try {
      result = deps.auth.resetPlatformPassword(Number(raw))
    } catch (cause) {
      const failure = accountStoreFailure(cause)
      audit(deps.baseDir, operator, "platform-user-reset-password", raw, `${failure.scope}，未重置密码`, false)
      return storeError(reply, cause)
    }
    if (!result.ok) {
      audit(deps.baseDir, operator, "platform-user-reset-password", raw, result.code === "reserved_account"
        ? "admin 为保留账号，拒绝在此重置"
        : "平台账号不存在，未重置", false)
      return result.code === "reserved_account"
        ? error(reply, 409, result.code, "admin 为保留账号，不能在此重置密码")
        : error(reply, 404, result.code, "平台账号不存在")
    }
    audit(deps.baseDir, operator, "platform-user-reset-password", `${result.user.id} / ${result.user.username}`,
      `重置平台账号密码；旧密码与旧会话失效${result.sessionsCleared ? "" : "；旧会话清理未落盘，已由凭据版本拒绝"}`, true)
    return reply.code(200).send({ user: result.user, initialPassword: result.initialPassword })
  })
}
