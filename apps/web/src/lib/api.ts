import type { ProfileAvatar } from '../../../smbot/src/admin/profile-avatar-contract'

export class ApiError extends Error {
  /** 后端响应体里的机器可读 code（如 models_revision_conflict / models_config_corrupt）；没有则不设。 */
  code?: string
  constructor(msg: string, public status: number, code?: string) {
    super(msg)
    if (code !== undefined) this.code = code
  }
}

export async function api<T = any>(method: string, url: string, body?: unknown, options: { signal?: AbortSignal; requestId?: string; clientTrace?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {}
  if (options.clientTrace) headers['x-client-trace'] = options.clientTrace
  if (options.requestId) headers['idempotency-key'] = options.requestId
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', signal: options.signal })
  const text = await res.text()
  let data: any = text
  try { data = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (res.status === 401 && !url.startsWith('/api/auth/login')) window.dispatchEvent(new Event('smbot:unauthorized'))
  if (!res.ok) {
    const code = typeof data?.code === 'string' ? data.code : undefined
    throw new ApiError(data?.error ?? data?.reason ?? `HTTP ${res.status}`, res.status, code)
  }
  return data as T
}

export type AuthRole = 'admin' | 'user'

/** 角色在界面上的名称，只用于展示；接口授权仍以服务端为准。 */
export const AUTH_ROLE_LABELS: Record<AuthRole, string> = { admin: '平台管理员', user: '平台用户' }

/**
 * 登录与当前会话共用的最小身份视图；角色只用于前端工作区分流，接口授权仍以服务端为准。
 * displayName 是服务端算好的有效显示名（本人设置 > 管理员录入的姓名 > 登录账号）；
 * 前端仍按可缺省处理，兼容尚未返回该字段的响应。
 */
export interface AuthUserView {
  username: string
  role: AuthRole
  displayName?: string
  avatar?: { value: ProfileAvatar; revision: string }
  /** 未设置时使用当前 HTTPS 域名，配置无效时为 null。 */
  mobileOrigin?: string | null
  mustChangePassword: boolean
}
