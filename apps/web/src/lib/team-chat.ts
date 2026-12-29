import { useCallback, useEffect, useState } from 'react'
import { chatRoot, type Inbox } from '../../../smbot/src/admin/team-chat-contract'
import { api, ApiError } from './api'

export { messageLimit, chatRoot, chatFileBytes, chatFileCount } from '../../../smbot/src/admin/team-chat-contract'
export type { ChatAttachment, QuotedMessage, Contact, RecentChat, ChatMessage, MessagePage } from '../../../smbot/src/admin/team-chat-contract'

export function chatRequest<T>(action: string, viewer: string, data: object, signal?: AbortSignal) {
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
    const controller = new AbortController()
    let timer: number
    let loading = false
    async function poll() {
      if (loading || !viewer) return
      loading = true
      window.clearTimeout(timer)
      try {
        const inbox = await chatRequest<Inbox>('inbox', viewer, { details, peer }, controller.signal)
        if (controller.signal.aborted) return
        onUnread(inbox.unread)
        if (details) setResult({ peer, inbox })
        setFailed(false)
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && error.status === 403) {
          // 会话换号或权限被撤销时，关闭原账号的聊天内容。
          setResult(undefined)
          onUnread(0)
          window.dispatchEvent(new Event('smbot:unauthorized'))
          return
        }
        setFailed(true)
      } finally {
        loading = false
        if (!controller.signal.aborted) timer = window.setTimeout(poll, document.hidden ? 25_000 : details ? 2000 : 10_000)
      }
    }
    void poll()
    window.addEventListener('focus', poll)
    document.addEventListener('visibilitychange', poll)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      window.removeEventListener('focus', poll)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [viewer, onUnread, details, peer, revision])
  return { recent: result?.inbox.recent, selected: result?.peer === peer ? result?.inbox : undefined, failed, refresh }
}
