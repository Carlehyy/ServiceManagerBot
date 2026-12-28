import { mobileOrigin } from '../../../smbot/src/config/mobile-origin'
import type { AuthRole } from './api'
import type { LocationLike } from './router'

export const MOBILE_LOGIN = '/mobile-login'
const conversationId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

/** 仅接续数字员工的会话编号。片段不发往登录服务器，不转发当前页的其它参数。 */
export function mobileLink(configured: string | null | undefined, current: LocationLike & { origin: string }) {
  const origin = mobileOrigin(configured === undefined ? current.origin : configured ?? '')
  if (!origin) return null
  const id = current.pathname === '/digital-employee' && new URLSearchParams(current.search).get('c')
  const url = new URL(MOBILE_LOGIN, origin)
  if (id && conversationId.test(id)) url.hash = id
  return url
}

export function mobileDestination(role: AuthRole, hash: string) {
  if (role === 'admin') return '/admin/users'
  const id = hash.slice(1)
  return conversationId.test(id) ? '/digital-employee?c=' + id : '/digital-employee'
}
