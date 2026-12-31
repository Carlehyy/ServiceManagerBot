import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '@/lib/api'

type Cursor = { offset: number; page?: number }
export type ConversationRow = { id: string; title: string; preview: string; pending?: boolean; page?: number; match?: number }
type Page = { items: ConversationRow[]; next?: Cursor; total: number }
type Results = Page & { key: string; error?: string; stale?: boolean }
export type HistorySource = { recent?: Page; username: string; revision: number; total: number; visible: boolean; refresh: () => void }

export function useConversationHistory(source: HistorySource | undefined, term: string) {
  const { username, revision, visible } = source ?? {}
  const key = JSON.stringify([username, revision, term])
  // 只复用打开时同一用户、同一版本的未筛选列表。搜索和版本改变仍走原分页接口。
  const [result, setResult] = useState<Results | undefined>(() =>
    source?.recent && !term ? { ...source.recent, key } : undefined)
  const [request, setRequest] = useState<{ key: string; cursor?: Cursor }>()
  const loaded = useRef<{ key: string; cursor?: Cursor } | undefined>(undefined)
  const more = useRef<HTMLButtonElement>(null)
  const cursor = request?.key === key ? request.cursor : undefined
  const current = result?.key === key ? result : undefined
  const ready = !cursor && !!current && !current.error
  const loading = !!source && (!current || (!!cursor && cursor === current.next && !current.error))

  useEffect(() => {
    if (!visible || ready || (loaded.current?.key === key && loaded.current.cursor === cursor)) return
    if (request && request.key !== key) {
      setRequest(undefined)
      return
    }
    loaded.current = undefined
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const page = await api<Page>('POST', '/api/personal-assistant',
          { action: 'conversations', username, revision, query: term, cursor }, { signal })
        if (signal.aborted) return
        loaded.current = { key, cursor }
        setResult(old => ({
          ...page, key, items: [...(cursor && old?.key === key ? old.items : []), ...page.items],
        }))
      } catch (e) {
        if (signal.aborted) return
        const stale = e instanceof ApiError && e.status === 409
        setResult(old => ({
          items: cursor && old?.key === key ? old.items : [], key, next: cursor, total: 0, stale,
          error: stale ? '对话已更新，请刷新' : '无法加载对话',
        }))
      }
    }, term && !cursor ? 250 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [key, username, revision, visible, term, cursor, request, ready])

  const next = current?.next
  useEffect(() => {
    const node = more.current
    if (!node || !visible || !next || loading || current?.error || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setRequest({ key, cursor: next })
    }, { root: node.parentElement, rootMargin: '0px 0px 80px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [key, visible, next, loading, current?.error])

  function load() {
    if (current?.stale) return source?.refresh()
    if (current?.error) setResult(next ? { ...current, error: undefined } : undefined)
    setRequest({ key, cursor: next })
  }
  return { items: visible ? current?.items ?? [] : [], loading, more, next, load, error: current?.error }
}
