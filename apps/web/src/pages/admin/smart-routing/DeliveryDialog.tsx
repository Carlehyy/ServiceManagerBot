import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { root } from '../projects/model'
import { SMART_ROUTING_PATH, SMART_ROUTING_CHANGED_EVENT, smartRoutingErrorMessage } from './smartRoutingApi'

export type Delivery = {
  op: string
  snippet: string
  task: string
  project: string
  agent: string
  item: string
  title: string
  created: number
  due: number
  urgent: number
  seen: number | null
  version: number
  finished: boolean
  editable: boolean
}
type Version = { op: string; body: string; evidence?: string; adopted: boolean }
export function respond(op: string, action: 'receive' | 'later' | 'open' | 'revise' | 'shown', instruction?: string) {
  return api('POST', SMART_ROUTING_PATH + '/deliveries/' + op, { action, instruction })
}

export function DeliveryDialog({ entry, close, edit = false }: { entry: Delivery; close: () => void; edit?: boolean }) {
  const [version, setVersion] = useState<Version>()
  const [editing, setEditing] = useState(edit)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const link = '/todo#projects/' + entry.project + '/' + entry.task
  useEffect(() => {
    const c = new AbortController()
    setError('')
    void api<{ items: Version[] }>('GET', root + '/tasks/' + entry.task + '/event-results', undefined, { signal: c.signal })
      .then((r) => {
        if (c.signal.aborted) return
        const current = r.items[0]
        if (current?.op !== entry.op) {
          setError('成果已更新，请查看任务中的最新版本')
          return
        }
        setVersion(current)
        void respond(entry.op, 'open').catch(() => {})
      })
      .catch(() => {
        if (!c.signal.aborted) setError('无法查看这版成果，请检查任务归属后重试')
      })
    return () => c.abort()
  }, [attempt, entry.op, entry.task])
  async function save() {
    if (busy || !version) return
    setBusy(true)
    try {
      await respond(entry.op, editing ? 'revise' : 'receive', editing ? text.trim() : undefined)
      toast.success(editing ? '已在原任务续办，改好后提醒你' : '已收下，项目进度未改变')
      window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))
      close()
    } catch (e) {
      setError(smartRoutingErrorMessage(e, '任务有变化，请核对后重试'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{entry.title}</DialogTitle>
          <DialogDescription>
            {entry.agent} · V{entry.version} · {version?.adopted ? '已采纳' : entry.finished ? '草稿任务已完成' : '私人草稿'}
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-1 text-sm wrap-anywhere">
          {error && (
            <p role="alert">
              {error}{' '}
              <Button size="sm" variant="outline" onClick={() => retry((v) => v + 1)}>
                重试
              </Button>
            </p>
          )}
          {!version && !error && <Skeleton className="h-24" aria-label="正在读取成果" />}
          {version && (
            <>
              <p className="whitespace-pre-wrap">{version.body}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    if (await copyText(version.body)) toast.success('已复制正文')
                    else toast.error('请选中文字手动复制')
                  }}
                >
                  复制正文
                </Button>
                {entry.editable && !editing && (
                  <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                    请它修改
                  </Button>
                )}
              </div>
              {version.evidence && <p className="whitespace-pre-wrap text-muted-foreground">依据　{version.evidence}</p>}
              {editing && (
                <Field>
                  <FieldLabel htmlFor="revision-text">沿用原批准范围修改</FieldLabel>
                  <Textarea
                    id="revision-text"
                    value={text}
                    maxLength={1000}
                    disabled={busy}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="例如，精简为 50 字，保留尚未排期的说明"
                  />
                </Field>
              )}
            </>
          )}
        </div>
        <DialogFooter className="flex-wrap">
          {editing ? (
            <Button variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
              返回成果
            </Button>
          ) : (
            <Button variant="ghost" asChild>
              <a href={link} onClick={close}>
                任务与采纳
              </a>
            </Button>
          )}
          <Button onClick={() => void save()} disabled={busy || !version || (editing && !text.trim())}>
            {editing ? '提交修改' : '收下'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
