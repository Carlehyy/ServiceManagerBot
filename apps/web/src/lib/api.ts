export class ApiError extends Error {
  /** 后端响应体里的机器可读 code（如 models_revision_conflict / models_config_corrupt）；没有则不设。 */
  code?: string
  constructor(msg: string, public status: number, code?: string) {
    super(msg)
    if (code !== undefined) this.code = code
  }
}

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' })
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

/** 登录与当前会话共用的最小身份视图；角色只用于前端工作区分流，接口授权仍以服务端为准。 */
export interface AuthUserView {
  username: string
  role: AuthRole
  mustChangePassword: boolean
}
