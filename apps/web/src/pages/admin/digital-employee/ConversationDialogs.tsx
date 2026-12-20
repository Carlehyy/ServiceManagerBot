import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Trash2 } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { normalizeConversationTitle } from './digitalEmployeeFlow'

const TITLE_ID = 'employee-conversation-title'
const TITLE_ERROR_ID = `${TITLE_ID}-error`

/** 重命名会话：受控对话框，target 为空时关闭。失败原因由页面给出，成功时由页面关闭。 */
export function RenameConversationDialog({ target, busy, error, onOpenChange, onSubmit }: {
  target: { id: string; title: string } | null
  busy: boolean
  error: string | null
  onOpenChange: (open: boolean) => void
  /** 返回给用户看的原因；成功时返回 null。 */
  onSubmit: (title: string) => Promise<string | null>
}) {
  const [title, setTitle] = useState('')
  const [invalid, setInvalid] = useState<string | null>(null)
  const lock = useRef(false)

  useEffect(() => {
    if (!target) return
    // 默认标题不是用户起的：打开时留空，让用户直接输入。
    setTitle(target.title === '新会话' ? '' : target.title)
    setInvalid(null)
    lock.current = false
  }, [target])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || lock.current || !target) return
    const result = normalizeConversationTitle(title)
    if (!result.ok) { setInvalid(result.error); return }
    lock.current = true
    try {
      if ((await onSubmit(result.title)) === null) onOpenChange(false)
    } finally {
      lock.current = false
    }
  }

  return <Dialog open={Boolean(target)} onOpenChange={open => { if (!open && busy) return; onOpenChange(open) }}>
    <DialogContent className="sm:max-w-sm" showCloseButton={!busy} aria-busy={busy}>
      <DialogHeader>
        <DialogTitle>重命名会话</DialogTitle>
        <DialogDescription>标题只用于在名册里区分会话，不影响对话内容。</DialogDescription>
      </DialogHeader>
      <form onSubmit={event => void submit(event)} noValidate>
        <FieldGroup>
          <Field data-invalid={Boolean(invalid)}>
            <FieldLabel htmlFor={TITLE_ID}>会话标题</FieldLabel>
            <Input id={TITLE_ID} autoFocus autoComplete="off" maxLength={240} placeholder="例如 季度复盘" value={title} disabled={busy}
              aria-invalid={Boolean(invalid)} aria-describedby={invalid ? TITLE_ERROR_ID : undefined}
              onChange={event => { setTitle(event.target.value); setInvalid(null) }} />
            {invalid ? <FieldError id={TITLE_ERROR_ID}>{invalid}</FieldError> : <FieldDescription>最多 120 个字符。</FieldDescription>}
          </Field>
          {error && <Alert variant="destructive"><AlertTitle>重命名失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit" disabled={busy}>{busy && <Spinner data-icon="inline-start" />}{busy ? '正在保存…' : '保存'}</Button>
          </DialogFooter>
        </FieldGroup>
      </form>
    </DialogContent>
  </Dialog>
}

/** 删除会话：不可恢复，走危险确认。进行中不可关闭，失败时留在对话框里给出原因。 */
export function DeleteConversationDialog({ target, busy, error, onOpenChange, onConfirm }: {
  target: { id: string; title: string } | null
  busy: boolean
  error: string | null
  onOpenChange: (open: boolean) => void
  /** 返回给用户看的原因；成功时返回 null，由页面关闭对话框。 */
  onConfirm: () => Promise<string | null>
}) {
  return <AlertDialog open={Boolean(target)} onOpenChange={open => { if (!open && busy) return; onOpenChange(open) }}>
    <AlertDialogContent size="sm" aria-busy={busy}>
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
        <AlertDialogTitle>删除这个会话？</AlertDialogTitle>
        <AlertDialogDescription>
          「{target?.title || '新会话'}」的聊天记录会一并删除，无法恢复；正在进行的回复会立即停止。
        </AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertTitle>删除失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={event => { event.preventDefault(); void onConfirm() }}>
          {busy && <Spinner data-icon="inline-start" />}删除
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}
