/**
 * ACP 管理接口的服务端授权口径。
 * 身份只认 platformUserAccess（登录账号或全局管理 Bearer）；未知身份一律拒绝。
 * 资源按 ownerId 判定：账号只能看到和修改自己名下的主机与助手，管理员与全局 Bearer 可以操作全部。
 */
import type { FastifyRequest } from "fastify"
import { DEFAULT_USER, platformUserAccess } from "./auth.js"
import type { AdminDeps } from "./routes.js"

export type AcpOperator =
  | { userId: number; isAdmin: boolean; label: string }
  | { userId: number | null; isAdmin: true; label: string }

export type AcpAccess =
  | { ok: true; operator: AcpOperator }
  | { ok: false; status: 401 | 403; error: string }

export const ACP_LOGIN_REQUIRED = "登录状态无效或已过期，请重新登录后台"
export const ACP_PASSWORD_CHANGE_REQUIRED = "请先修改初始密码，再管理助手与主机"

export function acpAccess(req: FastifyRequest): AcpAccess {
  const access = platformUserAccess(req)
  if (access.bearer) {
    // 全局管理 Bearer 优先：同时带着成员 Cookie 或首次改密未完成时，仍保留全局管理能力。
    // 有登录账号时新建资源仍归该账号（见 creationOwner），没有账号才落到初始管理员。
    return { ok: true, operator: { userId: access.userId, isAdmin: true, label: access.user ? `${access.user.username}+bearer` : "bearer-token" } }
  }
  if (access.userId === null) return { ok: false, status: 401, error: ACP_LOGIN_REQUIRED }
  if (access.mustChangePassword) return { ok: false, status: 403, error: ACP_PASSWORD_CHANGE_REQUIRED }
  return { ok: true, operator: { userId: access.userId, isAdmin: access.isAdmin, label: access.user?.username ?? String(access.userId) } }
}

export function canAccess(operator: AcpOperator, ownerId: number): boolean {
  return operator.isAdmin || operator.userId === ownerId
}

/**
 * 新建资源的归属：有登录账号（含 Bearer + Cookie）时用自己的 ID；仅 Bearer 时落到初始管理员（启用且角色为 admin）。
 * 解析不出归属就返回 null，调用方必须拒绝创建，不能落下没有主人的资源。
 */
export function creationOwner(operator: AcpOperator, deps: Pick<AdminDeps, "auth">): number | null {
  if (operator.userId !== null) return operator.userId
  if (deps.auth === undefined) return null
  let accounts
  try {
    accounts = deps.auth.listPlatformAccounts()
  } catch {
    return null
  }
  const admins = accounts.filter((account) => account.enabled && account.role === "admin")
  return (admins.find((account) => account.username === DEFAULT_USER) ?? admins[0])?.id ?? null
}

/** 归属校验失败时的统一错误：不区分“不存在”和“无权访问”，避免借接口探测他人资源。 */
export class AcpScopeError extends Error {
  readonly status: 400 | 403
  constructor(status: 400 | 403, message: string) {
    super(message)
    this.status = status
  }
}
