import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { UserPlus, X } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import type { CreateSharedLibraryInput, KnowledgeGrant, KnowledgeMember } from './adminKnowledgeApi'
import {
  ACCESS_LABELS,
  canSaveGrants,
  CREATE_LOCK_NOTES,
  createSubmitPlan,
  grantCandidates,
  grantRowLabel,
  GRANTS_NOTICES,
  ineligibleGrants,
  libraryLockText,
  LIBRARY_DESCRIPTION_MAX,
  LIBRARY_NAME_MAX,
  MAX_GRANTS,
  memberLabel,
  type CreateSession,
  type GrantChange,
  type GrantsSession,
  type LibraryFieldErrors,
} from './adminKnowledgeFlow'

/**
 * 共享知识库的两个弹窗（/admin/knowledge 专用）：新建共享库、成员授权。
 * 两个弹窗都不持有业务状态，状态在页面唯一的 reducer 里（adminKnowledgeFlow）；
 * 这里只负责本地校验、焦点与防重复提交。
 */

const GRANT_OPTIONS = ['read', 'manage'] as const

/**
 * 授权编辑：「添加成员」是可搜索的选择器（按姓名或工号过滤），每个已授权的成员一行：权限级别 + 移除。
 * 新建与授权弹窗共用。只发出改动，不保存。
 */
export function GrantEditor({ rows, members, disabled, onChange, hintId }: {
  rows: readonly KnowledgeGrant[]
  members: readonly KnowledgeMember[]
  disabled: boolean
  onChange: (change: GrantChange) => void
  /** 说明文字的 id，供「保存」按钮的 aria-describedby 引用。 */
  hintId?: string
}) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const removeAllRef = useRef<HTMLButtonElement>(null)
  /** 添加最后一个候选之后「添加成员」会禁用，焦点没处可去：记下来，关闭选择器时交给同排的「全部移除」。 */
  const handOffFocus = useRef(false)
  const candidates = grantCandidates(members, rows)
  const ineligible = ineligibleGrants(rows, members).length
  const hint = rows.length >= MAX_GRANTS
    ? `最多授权 ${MAX_GRANTS} 名成员`
    : ineligible > 0
      ? `有 ${ineligible} 名成员已不在可授权名单，保存前请先移除`
      : members.length === 0
        ? '当前没有可授权的成员'
        : candidates.length === 0
          ? '可授权的成员都已添加'
          : '新添加的成员默认「可读」，可以逐个改为「可管理」'

  return <div className="flex min-w-0 flex-col gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" disabled={disabled || candidates.length === 0}>
            <UserPlus data-icon="inline-start" aria-hidden />添加成员
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80" onCloseAutoFocus={event => {
          if (!handOffFocus.current) return
          handOffFocus.current = false
          event.preventDefault()
          removeAllRef.current?.focus()
        }}>
          <Command>
            <CommandInput placeholder="搜索姓名或工号" aria-label="搜索可授权的成员" />
            <CommandList>
              <CommandEmpty>没有匹配的成员</CommandEmpty>
              <CommandGroup heading="可授权成员">
                {candidates.map(member => <CommandItem
                  key={member.id}
                  value={[member.name?.trim(), member.username].filter(Boolean).join(' ')}
                  onSelect={() => {
                    handOffFocus.current = candidates.length === 1
                    setPickerOpen(false)
                    onChange({ kind: 'add', userId: member.id }) }}
                >{memberLabel(member)}</CommandItem>)}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {/* 清空只改草稿，保存之前随时可以取消；所以不做二次确认。 */}
      {rows.length > 0 && <Button ref={removeAllRef} type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => onChange({ kind: 'clear' })}>
        全部移除
      </Button>}
      <span className="text-xs text-muted-foreground tabular-nums">{rows.length} / {MAX_GRANTS}</span>
    </div>
    {rows.length === 0
      ? <p className="text-sm text-muted-foreground">还没有授权的成员</p>
      : <ul aria-label="已授权成员" className="flex flex-col gap-1">
        {rows.map(row => {
          const label = grantRowLabel(row.userId, members)
          const outside = !members.some(member => member.id === row.userId)
          return <li key={row.userId} data-grant-user={row.userId} className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 basis-40 truncate" title={label}>{label}</span>
            {outside && <Badge variant="warning-light">已不在名单</Badge>}
            <Select value={row.access} disabled={disabled}
              onValueChange={value => onChange({ kind: 'access', userId: row.userId, access: value === 'manage' ? 'manage' : 'read' })}>
              <SelectTrigger className="w-28" aria-label={`${label}的权限`}>
                <SelectValue>{ACCESS_LABELS[row.access]}</SelectValue>
              </SelectTrigger>
              <SelectContent position="popper"><SelectGroup>
                {GRANT_OPTIONS.map(access => <SelectItem key={access} value={access}>{ACCESS_LABELS[access]}</SelectItem>)}
              </SelectGroup></SelectContent>
            </Select>
            <Button type="button" variant="ghost" size="icon-sm" disabled={disabled}
              aria-label={`移除${label}的授权`} onClick={() => onChange({ kind: 'remove', userId: row.userId })}>
              <X aria-hidden />
            </Button>
          </li>
        })}
      </ul>}
    <p id={hintId} className="text-xs text-muted-foreground">{hint}</p>
  </div>
}

/** 新建共享库：名称、描述与可选的成员授权；默认不授权任何成员。 */
export function CreateLibraryDialog({ session, members, returnFocusTo, onOpenChange, onField, onGrants, onErrors, onSubmit }: {
  session: CreateSession
  members: readonly KnowledgeMember[]
  /** 打开弹窗的「新建共享库」按钮在列表刷新后可能从空态换到标题栏：关闭时找当前还在页面上的那一个。 */
  returnFocusTo?: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onField: (field: 'name' | 'description', value: string) => void
  onGrants: (change: GrantChange) => void
  onErrors: (errors: LibraryFieldErrors) => void
  onSubmit: (input: CreateSharedLibraryInput) => Promise<void>
}) {
  const nameRef = useRef<HTMLInputElement>(null)
  const descriptionRef = useRef<HTMLInputElement>(null)
  const submitLock = useRef(false)
  const locked = session.lock !== null
  const disabled = session.busy || locked

  useEffect(() => {
    if (!session.open) submitLock.current = false
  }, [session.open])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled || submitLock.current) return
    const plan = createSubmitPlan(session, members)
    if (plan.kind === 'invalid') {
      onErrors(plan.errors)
      ;(plan.errors.name ? nameRef : descriptionRef).current?.focus()
      return
    }
    if (plan.kind === 'blocked') return
    submitLock.current = true
    try {
      await onSubmit(plan.payload)
    } finally {
      submitLock.current = false
    }
  }

  const note = session.lock ? CREATE_LOCK_NOTES[session.lock] : null
  return <Dialog open={session.open} onOpenChange={open => { if (!open && !session.busy) onOpenChange(false) }}>
    {session.open && <DialogContent className="sm:max-w-lg" showCloseButton={!session.busy} aria-busy={session.busy} returnFocusTo={returnFocusTo}>
      <DialogHeader>
        <DialogTitle>新建共享库</DialogTitle>
        <DialogDescription>建好后可以随时在列表里调整成员授权</DialogDescription>
      </DialogHeader>
      <form onSubmit={event => void submit(event)} noValidate>
        <FieldGroup>
          <Field data-invalid={Boolean(session.errors.name)}>
            <FieldLabel htmlFor="admin-library-name">名称<RequiredMark /></FieldLabel>
            <Input ref={nameRef} id="admin-library-name" name="name" required autoFocus autoComplete="off"
              placeholder="例如：产品常见问题" value={session.name} disabled={disabled}
              aria-invalid={Boolean(session.errors.name)}
              aria-describedby={session.errors.name ? 'admin-library-name-error' : 'admin-library-name-description'}
              onChange={event => onField('name', event.target.value)} />
            {session.errors.name
              ? <FieldError id="admin-library-name-error">{session.errors.name}</FieldError>
              : <FieldDescription id="admin-library-name-description">
                {LIBRARY_NAME_MAX} 个字以内，不能与已有的共享库重名
              </FieldDescription>}
          </Field>
          <Field data-invalid={Boolean(session.errors.description)}>
            <FieldLabel htmlFor="admin-library-description">描述</FieldLabel>
            <Input ref={descriptionRef} id="admin-library-description" name="description" autoComplete="off"
              placeholder="选填，一句话说明用途" value={session.description} disabled={disabled}
              aria-invalid={Boolean(session.errors.description)}
              aria-describedby={session.errors.description ? 'admin-library-description-error' : 'admin-library-description-description'}
              onChange={event => onField('description', event.target.value)} />
            {session.errors.description
              ? <FieldError id="admin-library-description-error">{session.errors.description}</FieldError>
              : <FieldDescription id="admin-library-description-description">{LIBRARY_DESCRIPTION_MAX} 个字以内，写成一段话</FieldDescription>}
          </Field>
          <FieldSet data-invalid={Boolean(session.errors.grants)} aria-describedby={session.errors.grants ? 'admin-library-grants-error' : 'admin-library-grants-description'}>
            <FieldLegend variant="label">成员授权</FieldLegend>
            <GrantEditor rows={session.rows} members={members} disabled={disabled} onChange={onGrants} hintId="admin-library-grants-hint" />
            {session.errors.grants
              ? <FieldError id="admin-library-grants-error">{session.errors.grants}</FieldError>
              : <FieldDescription id="admin-library-grants-description">
                默认不授权任何成员；之后可以在列表里点「成员授权」再调整
              </FieldDescription>}
          </FieldSet>
          {note && <Alert variant="warning">
            <AlertTitle>{note.title}</AlertTitle>
            <AlertDescription>{note.description}</AlertDescription>
          </Alert>}
          {session.failure && !note && <Alert variant="destructive">
            <AlertTitle>新建共享库失败</AlertTitle>
            <AlertDescription>{session.failure.message}</AlertDescription>
          </Alert>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={session.busy} onClick={() => onOpenChange(false)}>
              {locked ? '关闭' : '取消'}
            </Button>
            <Button type="submit" disabled={disabled}>
              {session.busy && <Spinner data-icon="inline-start" />}{session.busy ? '正在新建…' : '新建'}
            </Button>
          </DialogFooter>
        </FieldGroup>
      </form>
    </DialogContent>}
  </Dialog>
}

/** 成员授权弹窗：先重新读取列表拿到最新授权，再编辑；标题与页脚固定，授权列表自己滚动。 */
export function GrantsDialog({ session, members, returnFocusTo, onOpenChange, onReload, onChange, onSubmit }: {
  session: GrantsSession | null
  members: readonly KnowledgeMember[]
  /** 打开弹窗的那一行「成员授权」按钮在列表刷新后可能已被替换：关闭时按当前列表找同一个库的按钮。 */
  returnFocusTo?: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onReload: () => void
  onChange: (change: GrantChange) => void
  onSubmit: () => Promise<void>
}) {
  const saveLock = useRef(false)
  const hintId = useId()
  const saving = session?.phase === 'editing' && session.busy
  const editable = session?.phase === 'editing' && session.lock === null
  const savable = canSaveGrants(session, members)

  useEffect(() => {
    if (!session) saveLock.current = false
  }, [session])

  const save = async () => {
    if (!savable || saveLock.current) return
    saveLock.current = true
    try {
      await onSubmit()
    } finally {
      saveLock.current = false
    }
  }

  return <Dialog open={session !== null} onOpenChange={open => { if (!open && !saving) onOpenChange(false) }}>
    {session && <DialogContent
      className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden sm:max-w-lg"
      showCloseButton={!saving} aria-busy={saving} returnFocusTo={returnFocusTo}
    >
      <DialogHeader className="shrink-0">
        <DialogTitle>成员授权</DialogTitle>
        <DialogDescription className="wrap-anywhere">{session.libraryName}</DialogDescription>
      </DialogHeader>
      <div className="-mx-1 flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
        {session.phase === 'loading' && <div role="status" aria-live="polite" className="flex flex-col gap-3">
          <span className="sr-only">正在读取最新授权…</span>
          {[0, 1, 2].map(row => <Skeleton key={row} className="h-8 w-full max-w-sm" />)}
        </div>}
        {session.phase === 'failed' && <Alert variant="destructive">
          <AlertTitle>授权读取失败</AlertTitle>
          <AlertDescription>{session.message}</AlertDescription>
          {session.retryable && <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={onReload}>重试</Button>
          </AlertAction>}
        </Alert>}
        {session.phase === 'editing' && <>
          {session.lock && <Alert variant="warning">
            <AlertTitle>暂不能修改授权</AlertTitle>
            <AlertDescription>{libraryLockText(session.lock)}</AlertDescription>
          </Alert>}
          {session.notice && <Alert variant="warning">
            <AlertTitle>{GRANTS_NOTICES[session.notice].title}</AlertTitle>
            <AlertDescription>{GRANTS_NOTICES[session.notice].description}</AlertDescription>
          </Alert>}
          {session.failure && <Alert variant="destructive">
            <AlertTitle>授权保存失败</AlertTitle>
            <AlertDescription>{session.failure.message}</AlertDescription>
          </Alert>}
          <GrantEditor rows={session.rows} members={members} disabled={!editable || saving} onChange={onChange} hintId={hintId} />
        </>}
      </div>
      <DialogFooter className="shrink-0">
        {session.phase === 'failed'
          ? <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>关闭</Button>
          : session.phase === 'editing' && session.lock !== null
            ? <>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>关闭</Button>
              <Button type="button" variant="outline" onClick={onReload}>重新加载</Button>
            </>
            : <>
              <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>取消</Button>
              <Button type="button" disabled={!savable} aria-describedby={editable && !savable ? hintId : undefined} onClick={() => void save()}>
                {saving && <Spinner data-icon="inline-start" />}{saving ? '正在保存…' : '保存'}
              </Button>
            </>}
      </DialogFooter>
    </DialogContent>}
  </Dialog>
}
