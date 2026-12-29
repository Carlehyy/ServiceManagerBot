import { useState } from 'react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { chatAddress } from '@/pages/admin/projects/team-chat/conversation'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Alert, AlertDescription } from '@/components/reui/alert'

export type ChatNotice = {
  username: string
  name: string
  last: number
  count: number
  summary: string
  draft?: string
  original?: string
}

export function ChatNotices({ notices, username, revision, busy, readOnly, enabled, refresh, close }: {
  notices?: ChatNotice[]
  username: string
  revision: number
  busy: boolean
  readOnly: boolean
  enabled: boolean
  refresh: () => void
  close: () => void
}) {
  const [selected, setSelected] = useState<ChatNotice>()
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const stale = !enabled || !selected || !notices?.some(n => n.last === selected?.last && n.draft === selected.draft &&
    n.username === selected.username && n.name === selected.name)
  const locked = saving || busy || readOnly || stale

  async function decide(send: boolean) {
    if (!selected || locked) return
    setSaving(true)
    setError('')
    try {
      await api('POST', '/api/personal-assistant', {
        action: send ? 'confirm-chat-reply' : 'dismiss-chat-reply', username, revision,
        last: selected.last, peer: selected.username, name: selected.name, text: send ? text.trim() : undefined,
      }, { signal: AbortSignal.timeout(15000) })
      setSelected(undefined)
      toast.success(send ? '已回复' + selected.name : '已丢弃回复草稿')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '暂时无法核实结果，请查看原会话后再试。')
    } finally {
      setSaving(false)
      refresh()
    }
  }

  return <>
    {!!notices?.length && <section aria-label="新私聊摘要" aria-live="polite"
      className="flex min-h-14 max-h-fit min-w-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
      {notices.map(n => <div key={n.last} className="flex min-w-0 flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 basis-40 text-sm wrap-anywhere">
          <p className="font-medium">{n.name} · {n.count ? n.count + ' 条新私聊' : '待回复'}</p>
          <p className={n.count ? undefined : 'line-clamp-3'}>{n.summary || n.original || '暂时无法概括，请查看原消息。'}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" asChild>
            <a href={'/todo' + chatAddress(n.username)} onClick={close}>查看原文</a>
          </Button>
          {enabled && n.draft && <Button type="button" size="sm" onClick={() => {
            setSelected(n)
            setText(n.draft ?? '')
            setError('')
          }}>查看草稿</Button>}
        </div>
      </div>)}
    </section>}
    <Dialog open={!!selected} onOpenChange={open => { if (!open && !saving) setSelected(undefined) }}>
      {selected && <DialogContent className="sm:max-w-md" showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>回复私聊</DialogTitle>
          <DialogDescription className="wrap-anywhere">发给 {selected.name}（{selected.username}）</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium">对方的最新消息</p>
          <p className="max-h-32 overflow-auto text-sm whitespace-pre-wrap wrap-anywhere">{selected.original}</p>
        </div>
        <Field>
          <FieldLabel htmlFor="private-reply">回复草稿</FieldLabel>
          <Textarea id="private-reply" value={text} onChange={e => setText(e.target.value)}
            maxLength={4000} className="max-h-48 overflow-auto" readOnly={locked} />
        </Field>
        {(stale || readOnly || error) && <Alert variant={error ? 'destructive' : 'info'} role="alert">
          <AlertDescription>{stale ? '草稿已失效，请查看最新消息。' : readOnly ? '当前为临时只读。' : error}</AlertDescription>
        </Alert>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={locked} onClick={() => void decide(false)}>丢弃草稿</Button>
          <Button type="button" variant="outline" disabled={saving} onClick={() => setSelected(undefined)}>取消</Button>
          <Button type="button" disabled={locked || !text.trim()} onClick={() => void decide(true)}>确认发送</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </>
}
