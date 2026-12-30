import { useId, useRef, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react'
import { Alert, AlertTitle } from '@/components/reui/alert'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { QUICK_INPUT_CONTENT_LIMIT, QUICK_INPUT_TITLE_LIMIT, type EmployeeQuickInput, type EmployeeQuickInputDraft, type EmployeeQuickInputsSnapshot } from '../../../../../smbot/src/admin/employee-quick-input-contract'

const emptyEditor = { title: '', content: '' }

export function EmployeeQuickInputSettings({ open, onClose, snapshot, onSave, returnFocusTo }: {
  open: boolean
  onClose: () => void
  snapshot: EmployeeQuickInputsSnapshot
  onSave: (revision: number, items: EmployeeQuickInputDraft[]) => Promise<void>
  returnFocusTo: () => HTMLElement | null
}) {
  const [editor, setEditor] = useState<EmployeeQuickInputDraft | null>(null)
  const [deleting, setDeleting] = useState<EmployeeQuickInput | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [invalid, setInvalid] = useState<'title' | 'content' | null>(null)
  const lock = useRef(false)
  const menuDelete = useRef<EmployeeQuickInput | null>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const contentInput = useRef<HTMLTextAreaElement>(null)
  const newButton = useRef<HTMLButtonElement>(null)
  const fieldId = useId()

  function edit(item: EmployeeQuickInputDraft) {
    setError('')
    setInvalid(null)
    setEditor(item)
  }

  function showList() {
    setEditor(null)
    setInvalid(null)
    setError('')
    requestAnimationFrame(() => newButton.current?.focus())
  }

  async function persist(items: EmployeeQuickInputDraft[]) {
    if (lock.current) return false
    lock.current = true
    setSaving(true)
    setError('')
    try {
      await onSave(snapshot.revision, items)
      return true
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '快捷内容保存失败')
      return false
    } finally {
      lock.current = false
      setSaving(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // 设置弹窗通过 Portal 挂在聊天输入区下，保存事件不能冒泡成发送。
    event.stopPropagation()
    if (!editor) return
    const title = editor.title.trim()
    const content = editor.content.trim()
    if (!title || !content) {
      setInvalid(title ? 'content' : 'title')
      if (title) contentInput.current?.focus()
      else titleInput.current?.focus()
      return
    }
    const next = { ...editor, title, content }
    const items = editor.id
      ? snapshot.items.map(item => item.id === editor.id ? next : item)
      : [...snapshot.items, next]
    if (await persist(items)) showList()
  }

  function move(from: number, to: number) {
    const items = [...snapshot.items]
    const item = items[from]
    const neighbor = items[to]
    if (!item || !neighbor) return
    items[from] = neighbor
    items[to] = item
    void persist(items)
  }

  return <>
    <Dialog open={open} onOpenChange={next => {
      if (next || lock.current) return
      setEditor(null)
      setInvalid(null)
      setError('')
      onClose()
    }}>
      <DialogContent className="grid-cols-1 sm:max-w-lg" aria-describedby={undefined} showCloseButton={!saving} returnFocusTo={returnFocusTo}
        onEscapeKeyDown={event => {
          if (event.isComposing || lock.current) event.preventDefault()
          else if (editor) { event.preventDefault(); showList() }
        }}>
        <DialogHeader><DialogTitle>快捷内容设置</DialogTitle></DialogHeader>
        {!deleting && error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
        {editor ? <form className="flex flex-col gap-4" noValidate onSubmit={event => void submit(event)}>
          <FieldGroup>
            <Field data-invalid={invalid === 'title'}>
              <FieldLabel htmlFor={fieldId + '-title'}>标题<RequiredMark /></FieldLabel>
              <Input id={fieldId + '-title'} ref={titleInput} autoFocus required maxLength={QUICK_INPUT_TITLE_LIMIT}
                aria-invalid={invalid === 'title'} aria-describedby={invalid === 'title' ? fieldId + '-error' : undefined}
                value={editor.title} disabled={saving} onChange={event => setEditor({ ...editor, title: event.target.value })} />
              {invalid === 'title' && <FieldError id={fieldId + '-error'}>请输入标题</FieldError>}
            </Field>
            <Field data-invalid={invalid === 'content'}>
              <FieldLabel htmlFor={fieldId + '-content'}>正文<RequiredMark /></FieldLabel>
              <Textarea id={fieldId + '-content'} ref={contentInput} required rows={5} maxLength={QUICK_INPUT_CONTENT_LIMIT}
                aria-invalid={invalid === 'content'} aria-describedby={invalid === 'content' ? fieldId + '-error' : undefined}
                value={editor.content} disabled={saving} onChange={event => setEditor({ ...editor, content: event.target.value })} />
              {invalid === 'content' && <FieldError id={fieldId + '-error'}>请输入正文</FieldError>}
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={showList}>取消</Button>
            <Button type="submit" disabled={saving}>{saving && <Spinner data-icon="inline-start" />}保存</Button>
          </DialogFooter>
        </form> : <>
          <div className="flex justify-end">
            <Button ref={newButton} type="button" size="sm" disabled={saving} onClick={() => edit(emptyEditor)}>
              <Plus data-icon="inline-start" />新增
            </Button>
          </div>
          {snapshot.items.length === 0 ? <p className="text-sm text-muted-foreground">还没有快捷内容</p> :
            <ul aria-label="快捷内容列表" aria-busy={saving} className="flex flex-col divide-y divide-border">
              {snapshot.items.map((item, index) => <li key={item.id} className="flex items-center gap-2 py-2">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{item.title}</span>
                  <span className="truncate text-xs text-muted-foreground">{item.content}</span>
                </div>
                <Button type="button" variant="ghost" size="icon-sm" disabled={saving}
                  aria-label={'编辑 ' + item.title} title="编辑" onClick={() => edit(item)}><Pencil /></Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="ghost" size="icon-sm" disabled={saving}
                      aria-label={item.title + ' 的更多操作'} title="更多操作"><MoreHorizontal /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" onCloseAutoFocus={event => {
                    const target = menuDelete.current
                    if (!target) return
                    menuDelete.current = null
                    event.preventDefault()
                    setError('')
                    setDeleting(target)
                  }}>
                    <DropdownMenuItem disabled={index === 0} onSelect={() => move(index, index - 1)}><ArrowUp />上移</DropdownMenuItem>
                    <DropdownMenuItem disabled={index === snapshot.items.length - 1} onSelect={() => move(index, index + 1)}><ArrowDown />下移</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => { menuDelete.current = item }}><Trash2 />删除</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>)}
            </ul>}
        </>}
      </DialogContent>
    </Dialog>
    <AlertDialog open={deleting !== null} onOpenChange={next => {
      if (!next && !lock.current) { setDeleting(null); setError('') }
    }}>
      <AlertDialogContent size="sm" returnFocusTo={() => newButton.current}>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>删除快捷内容？</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">「{deleting?.title}」删除后无法恢复。</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={saving}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={saving} onClick={event => {
            event.preventDefault()
            if (deleting) void persist(snapshot.items.filter(item => item.id !== deleting.id))
              .then(saved => { if (saved) setDeleting(null) })
          }}>{saving ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}删除</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
