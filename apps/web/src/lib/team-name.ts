import { createContext, useEffect, useState } from 'react'
import { PLATFORM_NAME } from '../../../smbot/src/branding'

export const DEFAULT_NAME = PLATFORM_NAME
export const TeamName = createContext(DEFAULT_NAME)
export const NAME_CHANGED = 'smbot:team-name-changed'

type TeamRequest = { controller: AbortController; pending: Promise<Response> }

/** 仅接管一次，保留中止能力。重新聚焦和改名后不再读取首屏的旧响应。 */
export function requestTeamName(): TeamRequest {
  const scope = globalThis as typeof globalThis & { __smbotBootTeam?: TeamRequest }
  const initial = scope.__smbotBootTeam
  if (initial) {
    delete scope.__smbotBootTeam
    return initial
  }
  const controller = new AbortController()
  return { controller, pending: fetch('/api/auth/team-name', { signal: controller.signal, cache: 'no-store' }) }
}

export function useTeamName() {
  const [name, setName] = useState('')
  useEffect(() => {
    let request: AbortController | undefined
    const refresh = () => {
      request?.abort()
      const { controller, pending } = requestTeamName()
      request = controller
      const { signal } = controller
      const timeout = window.setTimeout(() => request?.signal === signal && request.abort('timeout'), 5000)
      pending
        .then(response => response.ok ? response.json() : null)
        .then(data => {
          if (!signal.aborted) setName(last => typeof data?.name === 'string' && data.name ? data.name : last || DEFAULT_NAME)
        })
        .catch(() => {
          // 读取失败不阻塞登录，不用旧请求覆盖刚保存的名称。
          if (!signal.aborted || signal.reason === 'timeout') setName(last => last || DEFAULT_NAME)
        })
        .finally(() => window.clearTimeout(timeout))
    }
    const saved = (event: Event) => {
      request?.abort()
      setName((event as CustomEvent<string>).detail)
    }
    refresh()
    window.addEventListener(NAME_CHANGED, saved)
    window.addEventListener('focus', refresh)
    const timer = window.setInterval(() => { if (!document.hidden) refresh() }, 60000)
    return () => {
      request?.abort()
      window.removeEventListener(NAME_CHANGED, saved)
      window.removeEventListener('focus', refresh)
      window.clearInterval(timer)
    }
  }, [])
  useEffect(() => {
    document.title = name && name !== PLATFORM_NAME ? `${name} · ${PLATFORM_NAME}` : PLATFORM_NAME
  }, [name])
  return name
}
