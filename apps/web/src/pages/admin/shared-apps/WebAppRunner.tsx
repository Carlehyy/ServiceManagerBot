import { useEffect, useLayoutEffect, useState } from 'react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { checkSharedApp, webAppPage, sharedAppsErrorMessage } from './sharedAppsApi'
import { WebAppFrame } from './WebAppFrame'

export function WebAppRunner({ id, draft, onTitle, onBack }: {
  id: string; draft: string | null; onTitle?: (title: string) => void; onBack: () => void
}) {
  const [page, setPage] = useState<Awaited<ReturnType<typeof webAppPage>> | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [changed, setChanged] = useState(false)

  useLayoutEffect(() => {
    onTitle?.(page ? (draft ? '私人预览 · ' : '') + page.name : '网页应用')
    return () => onTitle?.('')
  }, [page, draft, onTitle])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    let checking = false
    let loaded = ''
    const fail = (cause: unknown) => {
      if (signal.aborted) return
      setPage(null)
      setError(cause instanceof DOMException ? '连接超时，请稍后重试'
        : sharedAppsErrorMessage(cause, '无法确认访问权限，请稍后重试'))
      controller.abort()
      window.clearInterval(timer)
    }
    const check = async () => {
      if (!loaded || checking || signal.aborted) return
      checking = true
      try {
        const { web } = await checkSharedApp(id, AbortSignal.any([signal, AbortSignal.timeout(10000)]))
        if (signal.aborted) return
        if (!web || (draft && draft !== web.draftId)) return fail(new Error('预览版本已变更，请返回目录'))
        setChanged(!draft && web.id !== loaded)
      } catch (cause) { fail(cause) }
      finally { checking = false }
    }
    setPage(null)
    setChanged(false)
    setError('')
    void webAppPage(id, draft, AbortSignal.any([signal, AbortSignal.timeout(15000)])).then(result => {
      if (signal.aborted) return
      loaded = result.id
      setPage(result)
      timer = window.setInterval(check, 15000)
    }).catch(fail)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [id, draft, reload])

  if (error) return <Alert variant="destructive"><AlertTitle>无法打开应用</AlertTitle><AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" size="sm" variant="outline" onClick={onBack}>返回目录</Button>
      <Button type="button" size="sm" variant="outline" onClick={() => setReload(v => v + 1)}>重试</Button></AlertAction></Alert>
  if (!page) return <Skeleton className="h-full w-full" role="status" aria-label="正在加载网页应用" />
  return <div className="flex h-full min-h-0 flex-col">
    {changed && <Alert variant="info"><AlertTitle>应用已更新，重新加载将清空当前输入</AlertTitle>
      <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => setReload(v => v + 1)}>重新加载</Button></AlertAction></Alert>}
    <div className="min-h-0 flex-1"><WebAppFrame html={page.html} name={page.name} /></div>
  </div>
}
