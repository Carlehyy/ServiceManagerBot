import { createContext, useEffect, useState } from 'react'

export const DEFAULT_NAME = '服务经理智能团队'
export const TeamName = createContext(DEFAULT_NAME)
export const NAME_CHANGED = 'smbot:team-name-changed'

export function useTeamName() {
  const [name, setName] = useState('')
  useEffect(() => {
    let request: AbortController | undefined
    const refresh = () => {
      request?.abort()
      request = new AbortController()
      const { signal } = request
      const timeout = window.setTimeout(() => request?.signal === signal && request.abort('timeout'), 5000)
      fetch('/api/auth/team-name', { signal, cache: 'no-store' })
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
  useEffect(() => { document.title = name ? name + ' · 服务工作台' : '服务工作台' }, [name])
  return name
}
