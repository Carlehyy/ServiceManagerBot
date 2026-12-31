import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, pointerWithin, useSensor, useSensors, type CollisionDetection, type DndContextProps, type DragEndEvent, type UniqueIdentifier } from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ArrowDown, ArrowUp, GripVertical, MoreHorizontal, Pencil, Plus, Trash2, X, Zap } from 'lucide-react'
import { Alert, AlertTitle } from '@/components/reui/alert'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { QUICK_INPUT_CONTENT_LIMIT, QUICK_INPUT_TITLE_LIMIT, type EmployeeQuickInput, type EmployeeQuickInputDraft, type EmployeeQuickInputsSnapshot } from '../../../../../smbot/src/admin/employee-quick-input-contract'
import { EmployeeQuickInputTable } from './EmployeeQuickInputTable'
import { reorderEmployeeQuickInputs } from './employeeQuickInputOrder'

const emptyEditor = { title: '', content: '' }
const collisionDetection: CollisionDetection = args => args.pointerCoordinates ? pointerWithin(args) : closestCenter(args)

function sortingAccessibility(items: EmployeeQuickInput[]): DndContextProps['accessibility'] {
  const title = (id: UniqueIdentifier) => items.find(item => item.id === id)?.title ?? '快捷内容'
  return {
    screenReaderInstructions: { draggable: '按空格键提起或放下条目，用上下方向键移动，按 Esc 取消' },
    announcements: {
      onDragStart: ({ active }) => `已提起 ${title(active.id)}`,
      onDragOver: ({ over }) => over ? `移动到 ${title(over.id)}` : '已移出列表',
      onDragEnd: ({ active, over }) => over && over.id !== active.id ? '已放下条目' : '顺序未改变',
      onDragCancel: () => '已取消排序',
    },
  }
}

function SortableQuickInputRow({ item, position, disabled, children }: {
  item: EmployeeQuickInput
  position: number
  disabled: boolean
  children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging, transform, transition } = useSortable({
    id: item.id,
    disabled,
    attributes: { roleDescription: '可排序条目' },
  })

  return <li ref={setNodeRef}
    className={cn('relative col-span-full grid grid-cols-subgrid items-center py-2.5 motion-reduce:transition-none!', isDragging && 'z-10 bg-accent ring-1 ring-ring')}
    style={{ transform: CSS.Translate.toString(transform), transition }}>
    <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
      <Button ref={setActivatorNodeRef} type="button" variant="ghost" size="icon-sm" {...attributes} {...listeners}
        aria-label={'拖拽排序 ' + item.title} title="拖拽排序"
        className="cursor-grab touch-none active:cursor-grabbing aria-disabled:cursor-default aria-disabled:opacity-50">
        <GripVertical aria-hidden />
      </Button>
      <span aria-hidden className="min-w-6 flex-1 text-center text-xs font-medium tabular-nums">#{position}</span>
    </div>
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate text-sm font-medium">{item.title}</span>
      <span className="truncate text-xs text-muted-foreground">{item.content}</span>
    </div>
    {children}
  </li>
}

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
  const mobile = useIsMobile()
  const sorting = useRef(false)
  useEffect(() => { sorting.current = false }, [mobile, open])
  const [pendingOrder, setPendingOrder] = useState<EmployeeQuickInput[] | null>(null)
  const [error, setError] = useState('')
  const [invalid, setInvalid] = useState<'title' | 'content' | null>(null)
  const lock = useRef(false)
  const menuDelete = useRef<EmployeeQuickInput | null>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const contentInput = useRef<HTMLTextAreaElement>(null)
  const newButton = useRef<HTMLButtonElement>(null)
  const fieldId = useId()
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const items = pendingOrder ?? snapshot.items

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

  async function move(source: UniqueIdentifier, target?: UniqueIdentifier) {
    if (lock.current) return
    const next = reorderEmployeeQuickInputs(snapshot.items, source, target)
    if (!next) return
    setPendingOrder(next)
    await persist(next)
    setPendingOrder(null)
  }

  const showTable = !mobile && !editor && items.length > 0
  const dragProps = {
    accessibility: sortingAccessibility(items),
    collisionDetection,
    onDragStart: () => { sorting.current = true },
    onDragCancel: () => { sorting.current = false },
  }
  function finishDrag({ active, over }: DragEndEvent) {
    sorting.current = false
    void move(active.id, over?.id)
  }

  function actions(item: EmployeeQuickInput, index: number) {
    return <div className="flex shrink-0 items-center justify-center gap-1 text-muted-foreground">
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
          <DropdownMenuItem disabled={index === 0} onSelect={() => { void move(item.id, items[index - 1]?.id) }}><ArrowUp />上移</DropdownMenuItem>
          <DropdownMenuItem disabled={index === items.length - 1} onSelect={() => { void move(item.id, items[index + 1]?.id) }}><ArrowDown />下移</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => { menuDelete.current = item }}><Trash2 />删除</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  }

  return <>
    <Dialog open={open} onOpenChange={next => {
      if (next || lock.current) return
      setEditor(null)
      setInvalid(null)
      setError('')
      onClose()
    }}>
      <DialogContent className={cn('flex flex-col overflow-hidden', showTable ? 'sm:max-w-3xl' : 'sm:max-w-xl', !showTable && !editor && !error && 'gap-0')}
        aria-describedby={undefined} showCloseButton={false} returnFocusTo={returnFocusTo}
        onEscapeKeyDown={event => {
          if (event.isComposing || lock.current || sorting.current) event.preventDefault()
          else if (editor) { event.preventDefault(); showList() }
        }}>
        <DialogHeader className="shrink-0">
          <div className={cn('flex items-center gap-2', !showTable && !editor && 'border-b pb-3')}>
            <DialogTitle className="flex flex-1 items-center gap-1">
              <span className="flex w-7 justify-center"><Zap aria-hidden className="size-4" /></span>
              快捷内容设置
            </DialogTitle>
            {!editor && <Button ref={newButton} type="button" size="sm" disabled={saving} onClick={() => edit(emptyEditor)}>
              <Plus data-icon="inline-start" />新增
            </Button>}
            <DialogClose asChild>
              <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" disabled={saving} aria-label="关闭">
                <X aria-hidden />
              </Button>
            </DialogClose>
          </div>
        </DialogHeader>
        {!deleting && error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
        {editor ? <form className="flex min-h-0 flex-col gap-4" noValidate onSubmit={event => void submit(event)}>
          <FieldGroup className="-mx-1 min-h-0 w-auto overflow-y-auto overscroll-contain p-1">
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
          <DialogFooter className="shrink-0">
            <Button type="button" variant="ghost" disabled={saving} onClick={showList}>取消</Button>
            <Button type="submit" disabled={saving}>{saving && <Spinner data-icon="inline-start" />}保存</Button>
          </DialogFooter>
        </form> : <div className={cn('-mx-1 min-h-0 overflow-y-auto overscroll-contain p-1', showTable ? '-my-1' : '-mb-3')}>
          {items.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">还没有快捷内容</p> :
            showTable ? <EmployeeQuickInputTable items={items} saving={saving} actions={actions}
              sorting={{ ...dragProps, handleDragEnd: finishDrag }} /> :
            <DndContext id={fieldId + '-sorting'} sensors={sensors} modifiers={[restrictToVerticalAxis]}
              {...dragProps} onDragEnd={finishDrag}>
              <SortableContext items={items.map(item => item.id)} strategy={verticalListSortingStrategy}>
                <ol aria-label="快捷内容列表" aria-busy={saving} className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 divide-y divide-border" role="list">
                  {items.map((item, index) => <SortableQuickInputRow key={item.id} item={item} position={index + 1}
                    disabled={saving || items.length < 2}>
                    {actions(item, index)}
                  </SortableQuickInputRow>)}
                </ol>
              </SortableContext>
            </DndContext>}
        </div>}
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
