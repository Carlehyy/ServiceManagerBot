import { useContext, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { AssistantSession } from '@/components/assistant-session'
import type { Space } from '@/components/personal-assistant'
import { settingsDraft } from './settings'

export const url = '/api/personal-assistant'
type Draft = ReturnType<typeof settingsDraft>
type Failure = { kind: 'load' | 'refresh' | 'conflict' | 'save'; message: string }
const conflict: Failure = { kind: 'conflict', message: '个人空间或模型配置已变化。请先复制需要保留的内容，再重新加载。' }

export function useSettingsSpace(username: string, saving: boolean) {
  const { chat, chatRevision, readOnly } = useContext(AssistantSession)!
  const [space, setSpace] = useState<Space>()
  const [draft, setDraft] = useState<Draft>()
  const [error, setError] = useState<Failure>()
  const [refreshing, setRefreshing] = useState(false)
  const configuring = useRef(false)

  function reset() {
    setError(undefined)
    setDraft(undefined)
    setSpace(undefined)
    configuring.current = false
    setRefreshing(false)
  }

  function fail(e: unknown, kind: 'load' | 'refresh' | 'save') {
    if (e instanceof ApiError && ([401, 403].includes(e.status) || (kind === 'load' && e.status === 404))) {
      reset()
      if (e.status === 403) window.dispatchEvent(new Event('smbot:unauthorized'))
      setError({ kind: 'load', message: '当前账号无法使用超级助理。' })
    } else if (kind !== 'load' && e instanceof ApiError && e.status === 409) {
      setError(conflict)
    } else {
      const fallback = kind === 'save' ? '保存失败，请重试。' : '无法读取超级助理设置，请重试。'
      setError({ kind, message: e instanceof ApiError ? e.message : fallback })
    }
  }

  useEffect(() => {
    function onReturn() {
      if (!configuring.current || document.hidden) return
      configuring.current = false
      setRefreshing(true)
    }
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return () => {
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  }, [])

  // 配置页返回时重新读取两个版本。个人空间已更新时绝不把旧草稿套在新版本上。
  useEffect(() => {
    if (saving || error?.kind === 'conflict') return
    if (!refreshing) {
      if (error || (draft && !space?.run)) return
      const pending = space?.training || space?.run || space?.indexStatus === 'syncing'
      if (space && !pending && chatRevision <= space.revision) return
    }
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const next = await api<Space | { requiresPhrase: true }>('POST', url,
          { action: 'open', username, focus: chat.current?.room ?? null },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
        if (signal.aborted) return
        if ('requiresPhrase' in next) {
          reset()
          setError({ kind: 'load', message: '请先打开超级助理对话，验证原空间口令后重试。' })
          return
        }
        if (draft && space) {
          if (next.revision !== space.revision) {
            setError(conflict)
            return
          }
          if (next.modelRevision !== space.modelRevision) {
            setDraft(settingsDraft(next, {
              ...draft, model: next.model, fallback: next.fallback, readOnly: draft.readOnly ?? readOnly,
            }, readOnly))
          }
        }
        setSpace(next)
        if (error?.kind === 'refresh') setError(undefined)
      } catch (e) {
        if (!signal.aborted) fail(e, space ? 'refresh' : 'load')
      } finally {
        if (!signal.aborted) setRefreshing(false)
      }
    }, space && !refreshing ? 1500 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [username, chat, chatRevision, space, draft, saving, error, refreshing, readOnly])

  return {
    space, setSpace, draft, setDraft, error, setError, fail, reset, refreshing,
    onConfigure: () => { if (error?.kind !== 'conflict') configuring.current = true },
    refresh: () => setRefreshing(true),
  }
}
