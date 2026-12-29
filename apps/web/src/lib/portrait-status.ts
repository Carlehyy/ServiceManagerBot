import { useEffect, useState } from 'react'
import { api } from '@/lib/api'

type Notice = { username: string; unread: boolean; revision: number }
export const portraitChanged = 'smbot:portrait-changed'

// Only fetch the badge, never conversation text or a model response, in the shell.
export function usePortraitStatus(username?: string) {
  const [value, setValue] = useState<Notice>()
  useEffect(() => {
    setValue(undefined)
    if (!username) return
    let controller: AbortController | undefined
    const refresh = () => {
      controller?.abort()
      if (document.hidden) return
      const current = new AbortController()
      controller = current
      api<Notice>('GET', '/api/user-portrait/status', undefined, { signal: current.signal }).then(next => {
        if (!current.signal.aborted) setValue(old => {
          if (next.username !== username) return undefined
          return old?.revision === next.revision && old.unread === next.unread ? old : next
        })
      }).catch(() => {})
    }
    refresh()
    const timer = window.setInterval(refresh, 30000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener(portraitChanged, refresh)
    return () => {
      controller?.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener(portraitChanged, refresh)
    }
  }, [username])
  return value?.username === username ? value : undefined
}
