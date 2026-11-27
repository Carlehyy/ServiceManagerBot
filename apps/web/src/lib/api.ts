export class ApiError extends Error { constructor(msg: string, public status: number) { super(msg) } }

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' })
  const text = await res.text()
  let data: any = text
  try { data = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (res.status === 401 && !url.startsWith('/api/auth/login')) window.dispatchEvent(new Event('smbot:unauthorized'))
  if (!res.ok) throw new ApiError(data?.error ?? data?.reason ?? `HTTP ${res.status}`, res.status)
  return data as T
}

export interface AuthUserView { username: string; mustChangePassword: boolean }
