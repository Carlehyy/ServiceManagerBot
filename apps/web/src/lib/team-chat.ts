import { useCallback, useEffect, useState } from 'react'
import { chatRoot, type Inbox } from '../../../smbot/src/admin/team-chat-contract'
import { api, ApiError } from './api'
import { isPageDeparting, watchPageDeparture } from './page-departure'

export { messageLimit, chatRoot, chatFileBytes, chatFileCount } from '../../../smbot/src/admin/team-chat-contract'
export type { ChatAttachment, QuotedMessage, Contact, RecentChat, ChatMessage, MessagePage } from '../../../smbot/src/admin/team-chat-contract'

// A debounced search or lazy thread read can become due while WebKit is already
// navigating. Keep only reads whose component and query still exist on return.
function waitForReturn(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const unwatch = watchPageDeparture(() => {}, () => {
      unwatch()
      signal.removeEventListener('abort', cancel)
      resolve()
    })
    function cancel() {
      unwatch()
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function chatRequest<T>(action: string, viewer: string, data: object, signal?: AbortSignal) {
  if (signal && isPageDeparting() && ['search', 'directory', 'messages', 'find'].includes(action)) {
    await waitForReturn(signal)
    signal.throwIfAborted()
  }
  const timeout = AbortSignal.timeout(action === 'send' ? 90_000 : 12_000)
  return api<T>('POST', chatRoot + '/' + action, { ...data, viewer }, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
}

// 普通页面只取总数。打开团队沟通时由聊天区接管心跳，同时取最近会话和当前联系人的状态。
export function useChatInbox(viewer: string | undefined, onUnread: (count: number) => void, details = false, peer?: string) {
  const [result, setResult] = useState<{ peer?: string; inbox: Inbox }>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(r => r + 1), [])
  useEffect(() => {
    if (!viewer) return
    const account = viewer
    let timer: number | undefined
    let request: AbortController | undefined
    let suspended = false
    let hidden = document.hidden

    function cancel() {
      window.clearTimeout(timer)
      request?.abort()
      request = undefined
    }
    function schedule() {
      timer = window.setTimeout(poll, hidden ? 25_000 : details ? 2000 : 10_000)
    }
    async function poll() {
      if (suspended || request || hidden !== document.hidden) return
      window.clearTimeout(timer)
      const current = new AbortController()
      request = current
      // A live background tab keeps presence without pulling conversation previews.
      const query = hidden ? { details: false } : { details, peer }
      try {
        const inbox = await chatRequest<Inbox>('inbox', account, query, current.signal)
        if (current.signal.aborted || hidden) return
        onUnread(inbox.unread)
        if (details) setResult({ peer, inbox })
        setFailed(false)
      } catch (error) {
        if (current.signal.aborted) return
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          // api already dispatches unauthorized for 401. A changed viewer returns 403.
          dispose()
          setResult(undefined)
          onUnread(0)
          if (error.status === 403) window.dispatchEvent(new Event('smbot:unauthorized'))
          return
        }
        if (!hidden) setFailed(true)
      } finally {
        // A cancelled request can settle after its replacement has started.
        if (request === current) {
          request = undefined
          schedule()
        }
      }
    }
    function sync() {
      if (suspended) return
      if (hidden !== document.hidden) {
        cancel()
        hidden = document.hidden
      }
      if (!hidden) void poll()
      else if (!request) {
        window.clearTimeout(timer)
        schedule()
      }
    }
    function suspend() {
      suspended = true
      cancel()
    }
    function resume() {
      if (!suspended) return
      suspended = false
      sync()
    }
    function dispose() {
      suspend()
      unwatch()
      window.removeEventListener('focus', sync)
      window.removeEventListener('online', sync)
      document.removeEventListener('visibilitychange', sync)
    }
    const unwatch = watchPageDeparture(suspend, resume)
    window.addEventListener('focus', sync)
    window.addEventListener('online', sync)
    document.addEventListener('visibilitychange', sync)
    sync()
    return dispose
  }, [viewer, onUnread, details, peer, revision])
  return { recent: result?.inbox.recent, selected: result?.peer === peer ? result?.inbox : undefined, failed, refresh }
}
