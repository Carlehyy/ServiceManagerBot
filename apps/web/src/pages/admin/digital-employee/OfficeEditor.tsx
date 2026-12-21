import { useEffect, useRef, useState } from 'react'
import { DocumentEditor } from '@onlyoffice/document-editor-react'
import type { Config } from '@onlyoffice/doceditor-types'
import { toast } from 'sonner'
import { ApiError, api } from '@/lib/api'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'

type Session = { documentServerUrl: string; key: string; config: Config }
type Status = { done: boolean; saved?: string; conflict?: string; error?: boolean }

// ONLYOFFICE sends the final version several seconds after its iframe closes.
async function watchSave(url: string, key: string, closed: { current: boolean }) {
  let attempts = 0
  let previous = ''
  while (!closed.current || attempts++ < 30) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    try {
      const status = await api<Status>('GET', url + '&editStatus=' + key)
      const next = JSON.stringify(status)
      if (next !== previous) {
        if (status.error) toast.error('写回失败，请在编辑器中下载副本', { id: key, duration: 15000 })
        else if (status.conflict) toast.info('原件已变更，已另存为 ' + status.conflict, { id: key, duration: 15000 })
        else if (status.saved) toast.success('已保存 ' + status.saved, { id: key })
        previous = next
      }
      if (status.done) return
    } catch (error) {
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        toast.error('编辑会话已失效，无法确认写回。请下载副本保留修改', { id: key, duration: 15000 })
        return
      }
      if (!closed.current) toast.warning('无法确认保存状态，请下载副本保留修改', { id: key })
    }
  }
  toast.warning('未收到最终保存确认，请检查文件', { id: key })
}

export function OfficeEditor({ path, url, close, fallback }: {
  path: string; url: string; close: () => void; fallback: () => void
}) {
  const [session, setSession] = useState<Session>()
  const [slow, setSlow] = useState(false)
  const ready = useRef(false)
  const closed = useRef(false)
  const fail = () => {
    if (ready.current) toast.error('编辑器连接异常，请先下载副本保留修改')
    else {
      toast.info('在线编辑不可用，已切换到只读预览')
      fallback()
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    closed.current = false
    // Cold loads can spend over a minute fetching fonts and the editor SDK.
    // Offer the reader without interrupting an editor that is still loading.
    const timer = window.setTimeout(() => { if (!ready.current) setSlow(true) }, 12000)
    void api<Session>('POST', url, { edit: path, isDark: document.documentElement.classList.contains('dark') }, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setSession(value) })
      .catch(() => { if (!controller.signal.aborted) fail() })
    return () => {
      closed.current = true
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [path, url])
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="h-dvh max-h-dvh max-w-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-2 overflow-hidden sm:max-w-full">
      <div className="flex min-w-0 items-center gap-2 pe-8">
        <DialogTitle className="min-w-0 truncate">{path.split('/').at(-1)}</DialogTitle>
        {slow && <div className="ms-auto flex shrink-0 items-center gap-2">
          <Spinner aria-label="编辑器加载中" />
          <Button size="sm" variant="ghost" onClick={() => { if (!ready.current) fallback() }}>切换到只读预览</Button>
        </div>}
      </div>
      <DialogDescription className="sr-only">在线编辑，版本冲突时另存副本</DialogDescription>
      {session ? <div className="min-h-0 overflow-hidden">
        <DocumentEditor id={'office-' + session.key} documentServerUrl={session.documentServerUrl}
          config={session.config} height="100%" width="100%" onLoadComponentError={fail} events_onError={fail}
          events_onDocumentReady={() => {
            if (!ready.current) void watchSave(url, session.key, closed)
            ready.current = true
            setSlow(false)
          }} />
      </div> : <div role="status" className="flex items-center justify-center gap-2"><Spinner />正在打开编辑器…</div>}
    </DialogContent>
  </Dialog>
}
