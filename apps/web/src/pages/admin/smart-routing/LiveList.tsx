import { useEffect, useState } from 'react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { FrameFooter } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ApiError } from '@/lib/api'
import { smartRoutingErrorMessage } from './smartRoutingApi'

const retryDelays = [2000, 5000]

function transientReadFailure(error: unknown) {
  return error instanceof TypeError ||
    (error instanceof ApiError && [408, 500, 502, 503, 504].includes(error.status))
}

/** 只在页面可见时刷新。轮询保留上次内容，切换页码或详情时清空。 */
export function useLiveQuery<K, T>(load: (key: K, signal: AbortSignal) => Promise<T>, key: K, epoch: number) {
  const [result, setResult] = useState<{ key: K; data: T }>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    let failures = 0
    let loaded = false
    setError('')
    async function refresh() {
      if (!document.hidden) {
        try {
          const data = await load(key, signal)
          if (signal.aborted) return
          failures = 0
          loaded = true
          setResult({ key, data })
          setError('')
        } catch (caught) {
          if (signal.aborted) return
          const message = smartRoutingErrorMessage(caught, '暂时无法读取，请稍后重试')
          if (transientReadFailure(caught) && failures < retryDelays.length) {
            // 只有本轮查询已成功过，才允许在短暂断线时保留当前内容。
            if (!loaded) setError(message)
            timer = window.setTimeout(refresh, retryDelays[failures++])
            return
          }
          setResult(undefined)
          setError(message)
          return
        }
      }
      timer = window.setTimeout(refresh, 8000)
    }
    void refresh()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [load, key, epoch, reload])
  return { latest: result?.data, data: result?.key === key ? result.data : undefined, error, retry: () => { setError(''); setReload(n => n + 1) } }
}

export function QueryState({ error, retry, label }: { error: string; retry: () => void; label: string }) {
  return error ? <Alert variant="destructive">
    <AlertTitle>{label}加载失败</AlertTitle><AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button></AlertAction>
  </Alert> : <div className="flex flex-col gap-3" role="status" aria-label={`正在加载${label}`}>
    <Skeleton className="h-5 w-1/3" /><Skeleton className="h-4 w-2/3" />
  </div>
}

export function Pages({ page, total, pageSize, go }: { page: number; total: number; pageSize: number; go: (n: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  useEffect(() => { if (page > pages) go(pages) }, [page, pages, go])
  return pages > 1 ? <FrameFooter className="flex-row flex-wrap items-center justify-between gap-2">
    <span className="text-xs text-muted-foreground tabular-nums">第 {page} / {pages} 页，共 {total} 条</span>
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => go(page - 1)}>上一页</Button>
      <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => go(page + 1)}>下一页</Button>
    </div>
  </FrameFooter> : null
}
