import { api } from '@/lib/api'

/** 本进程管理 API（登录后走 Cookie）。路径与现网 /api/admin 对齐。 */
export const botApi = <T = any>(method: string, path: string, body?: unknown) =>
  api<T>(method, '/api/admin' + path, body)
