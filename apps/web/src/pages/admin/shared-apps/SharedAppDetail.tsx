import { AppOwner } from './AppOwner'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, Edit3, RefreshCw, Send, Trash2 } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { RequiredMark } from '@/components/required-mark'
import { Button } from '@/components/ui/button'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import {
  deleteSharedAppRecord, listSharedAppRecords, sharedAppsErrorMessage, submitSharedAppRecord,
  updateSharedAppRecord, type SharedApp, type SharedAppField, type SharedAppRecord,
} from './sharedAppsApi'
import { HotTopicsPanel } from '../community/hot-topics/HotTopicsPanel'
import { emptyRecordValues, isValidRecordInput, showsRecordForm } from './sharedAppsFlow'

const RECORD_PAGE_SIZE = 20

function displayTime(value: number): string {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value * 1000))
}

function RecordField({ field, value, invalid, onChange }: {
  field: SharedAppField
  value: string
  invalid: boolean
  onChange: (value: string) => void
}) {
  const id = `shared-record-${field.id}`
  const errorId = `${id}-error`
  const describedBy = invalid ? errorId : undefined
  return <Field data-invalid={invalid}>
    <FieldLabel htmlFor={id}>{field.label}{field.required && <RequiredMark />}</FieldLabel>
    {field.type === 'select'
      ? <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full" aria-invalid={invalid} aria-describedby={describedBy}><SelectValue placeholder="请选择" /></SelectTrigger>
        <SelectContent position="popper"><SelectGroup>{field.options?.map(option => <SelectItem key={option} value={option}>{option}</SelectItem>)}</SelectGroup></SelectContent>
      </Select>
      : field.type === 'text'
        ? <Textarea id={id} value={value} maxLength={300} aria-invalid={invalid} aria-describedby={describedBy} onChange={event => onChange(event.target.value)} />
        : <Input id={id} type={field.type === 'date' ? 'date' : 'number'} step={field.type === 'number' ? 'any' : undefined}
          value={value} aria-invalid={invalid} aria-describedby={describedBy} onChange={event => onChange(event.target.value)} />}
    {invalid && <FieldError id={errorId}>请填写有效内容</FieldError>}
  </Field>
}

interface SharedAppDetailProps {
  app: SharedApp
  onBack: () => void
  onEdit?: () => void
  onPublishChange: (app: SharedApp, published: boolean) => Promise<void>
  onRefreshApp: (id: string) => Promise<SharedApp | null>
}

function SharedAppFormDetail({ app, onBack, onEdit, onPublishChange, onRefreshApp }: SharedAppDetailProps) {
  const [records, setRecords] = useState<SharedAppRecord[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [values, setValues] = useState<Record<string, string>>(() => emptyRecordValues(app.fields))
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [mutationError, setMutationError] = useState('')
  const [editingRecord, setEditingRecord] = useState<SharedAppRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<SharedAppRecord | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null)

  const load = async (nextOffset = offset, refresh = false) => {
    setRefreshing(refresh)
    if (!refresh) setLoading(true)
    setLoadError('')
    try {
      const result = await listSharedAppRecords(app.id, nextOffset, RECORD_PAGE_SIZE)
      setRecords(result.records)
      setTotal(result.total)
      setOffset(nextOffset)
    } catch (error) {
      setLoadError(sharedAppsErrorMessage(error, '记录加载失败，请重试'))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  useEffect(() => {
    setValues(emptyRecordValues(app.fields))
    setSubmitted(false)
    setEditingRecord(null)
    setMutationError('')
    void load(0)
  }, [app.id, app.revision])

  const resetRecordForm = () => {
    setValues(emptyRecordValues(app.fields))
    setSubmitted(false)
    setEditingRecord(null)
    setMutationError('')
  }

  const saveRecord = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitted(true)
    if (saving || !isValidRecordInput(app.fields, values)) return
    setSaving(true)
    setMutationError('')
    try {
      if (editingRecord) await updateSharedAppRecord(app.id, editingRecord.id, values)
      else await submitSharedAppRecord(app, values)
      resetRecordForm()
      await load(offset, true)
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'revision_conflict') {
        await onRefreshApp(app.id)
        setMutationError('应用字段已更新，页面已刷新，请检查后重新提交')
      } else {
        setMutationError(sharedAppsErrorMessage(error, editingRecord ? '修改失败，请检查内容后重试' : '提交失败，请检查内容后重试'))
      }
    } finally {
      setSaving(false)
    }
  }

  const startEdit = (record: SharedAppRecord) => {
    setEditingRecord(record)
    setValues({ ...record.values })
    setSubmitted(false)
    setMutationError('')
    document.getElementById('shared-record-form')?.scrollIntoView({ block: 'nearest' })
  }

  const requestDelete = (record: SharedAppRecord, trigger: HTMLButtonElement) => {
    deleteTriggerRef.current = trigger
    setDeleteTarget(record)
    setMutationError('')
  }

  const archivedForContributor = !app.published && !app.ownedByMe
  const confirmDelete = async () => {
    const target = deleteTarget
    if (!target || deleteBusy) return
    setDeleteBusy(true)
    try {
      await deleteSharedAppRecord(app.id, target.id)
      setDeleteTarget(null)
      // Removing the last personal record also removes access to this history.
      if (archivedForContributor && total === 1) { onBack(); return }
      if (records.length === 1 && offset > 0) await load(Math.max(0, offset - RECORD_PAGE_SIZE), true)
      else await load(offset, true)
    } catch (error) {
      setMutationError(sharedAppsErrorMessage(error, '删除记录失败，请重试'))
    } finally {
      setDeleteBusy(false)
    }
  }

  const recordsTitle = archivedForContributor ? '我的历史记录' : app.published ? '团队记录' : '我的记录'
  const pageNumber = Math.floor(offset / RECORD_PAGE_SIZE) + 1
  const pageCount = Math.max(1, Math.ceil(total / RECORD_PAGE_SIZE))

  return <div className="mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-4">
    <PageHead eyebrow={<AppOwner app={app} />} title={app.name} desc={archivedForContributor ? undefined : app.description || (app.published ? '团队成员可以在这里共同提交和查看记录' : '自己使用的小工具；开启共享后团队成员可以查看和提交记录')} right={
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={onBack}><ArrowLeft data-icon="inline-start" />返回应用</Button>
        {app.ownedByMe && onEdit && <Button type="button" variant="outline" data-shared-app-edit onClick={onEdit}>编辑表单字段</Button>}
        {app.ownedByMe && onEdit && <Button type="button" variant={app.published ? 'outline' : 'default'} onClick={() => void onPublishChange(app, !app.published)}>
          {app.published ? '关闭共享' : '开启共享'}
        </Button>}
      </div>
    } />
    {!app.published && <Alert variant="warning">
      <AlertTitle>{archivedForContributor ? '应用已关闭共享' : '私人应用'}</AlertTitle>
      <AlertDescription>{archivedForContributor ? '你提交过的历史记录仍保留，其他团队成员已不能继续访问这个应用。' : '应用目前只有你自己可以使用；开启共享后，团队成员就能找到并使用这个应用。'}</AlertDescription>
    </Alert>}
    {mutationError && <Alert variant="destructive"><AlertTitle>操作失败</AlertTitle><AlertDescription>{mutationError}</AlertDescription></Alert>}

    {showsRecordForm(app.published, app.ownedByMe, Boolean(editingRecord)) && <Frame>
      <FrameHeader><FrameTitle role="heading" aria-level={2}>{editingRecord ? '修改记录' : '添加记录'}</FrameTitle>
        <FrameDescription>{editingRecord ? app.published ? '修改后，团队成员会看到最新内容。' : '修改后，只有你自己可以看到最新内容。' : app.published ? '提交后，团队成员都能查看；你可以修改或删除自己提交的记录。' : '记录只有你自己可以看到；开启共享后团队成员才能查看。'}</FrameDescription></FrameHeader>
      <FramePanel><form id="shared-record-form" onSubmit={event => void saveRecord(event)} noValidate><FieldGroup>
        {app.fields.map(field => <RecordField key={field.id} field={field} value={values[field.id] ?? ''}
          invalid={submitted && field.required && !values[field.id]?.trim()} onChange={value => setValues(current => ({ ...current, [field.id]: value }))} />)}
        <div className="flex flex-wrap justify-end gap-2">
          {editingRecord && <Button type="button" variant="ghost" disabled={saving} onClick={resetRecordForm}>取消修改</Button>}
          <Button type="submit" disabled={saving}>{saving ? <Spinner data-icon="inline-start" /> : editingRecord ? <Edit3 data-icon="inline-start" /> : <Send data-icon="inline-start" />}{editingRecord ? '保存修改' : '提交记录'}</Button>
        </div>
      </FieldGroup></form></FramePanel>
    </Frame>}

    <Frame>
      <FrameHeader className="gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2"><FrameTitle role="heading" aria-level={2}>{recordsTitle}</FrameTitle><Badge variant="outline">{total} 条</Badge></div>
          <FrameDescription>{archivedForContributor ? '这里只显示你提交过的历史记录' : app.published ? '最新提交的记录显示在前面' : '这些记录只有你自己可以看到'}</FrameDescription>
        </div>
        <Button type="button" variant="outline" disabled={refreshing} onClick={() => void load(offset, true)}>{refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}刷新</Button>
      </FrameHeader>
      {loading && <FramePanel><div className="flex flex-col gap-3" role="status" aria-live="polite"><span className="sr-only">正在加载记录</span>
        <Skeleton className="h-10 w-full" /><Skeleton className="h-24 w-full" /></div></FramePanel>}
      {!loading && loadError && <FramePanel><Alert variant="destructive"><AlertTitle>记录加载失败</AlertTitle><AlertDescription>{loadError}</AlertDescription>
        <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void load(offset)}><RefreshCw data-icon="inline-start" />重试</Button></AlertAction></Alert></FramePanel>}
      {!loading && !loadError && records.length === 0 && <FramePanel><EmptyState
        title={archivedForContributor ? '还没有历史记录' : app.published ? '还没有团队记录' : '还没有记录'}
        desc={archivedForContributor ? '没有找到你提交过的历史记录' : app.published ? '提交第一条记录，让团队从这里开始协作' : '提交第一条记录，开始使用这个应用'} /></FramePanel>}
      {!loading && !loadError && records.length > 0 && <div className="flex flex-col gap-3">
        {records.map(record => <FramePanel key={record.id} className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2"><time className="text-xs text-muted-foreground tabular-nums" dateTime={new Date(record.createdAt * 1000).toISOString()}>{displayTime(record.createdAt)}</time>
            {record.mine && <Badge variant="outline">我的记录</Badge>}
            {record.mine && <div className="ml-auto flex items-center gap-1">
              <Button type="button" variant="ghost" size="sm" data-shared-record-edit={record.id} disabled={deleteBusy || saving} onClick={() => startEdit(record)}><Edit3 data-icon="inline-start" />修改</Button>
              <Button type="button" variant="ghost" size="icon-xs" data-shared-record-delete={record.id} aria-label="删除我的记录" disabled={deleteBusy || saving}
                onClick={event => requestDelete(record, event.currentTarget)}>{deleteBusy && deleteTarget?.id === record.id ? <Spinner /> : <Trash2 aria-hidden />}</Button>
            </div>}
          </div>
          <dl className="grid min-w-0 gap-3 sm:grid-cols-2">{record.fields.map(field => <div key={field.id} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-muted-foreground">{field.label}</dt><dd className="min-w-0 break-words text-sm">{record.values[field.id] || '—'}</dd>
          </div>)}</dl>
        </FramePanel>)}
      </div>}
      {!loading && !loadError && total > RECORD_PAGE_SIZE && <FrameFooter className="flex-row flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">第 {pageNumber} / {pageCount} 页</span>
        <div className="flex gap-2"><Button type="button" variant="outline" size="sm" disabled={offset === 0 || refreshing} onClick={() => void load(Math.max(0, offset - RECORD_PAGE_SIZE), true)}>上一页</Button>
          <Button type="button" variant="outline" size="sm" disabled={offset + RECORD_PAGE_SIZE >= total || refreshing} onClick={() => void load(offset + RECORD_PAGE_SIZE, true)}>下一页</Button></div>
      </FrameFooter>}
    </Frame>

    <AlertDialog open={Boolean(deleteTarget)} onOpenChange={open => { if (!open && !deleteBusy) setDeleteTarget(null) }}>
      <AlertDialogContent size="sm" returnFocusTo={() => deleteTriggerRef.current}>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
          <AlertDialogTitle>删除这条记录？</AlertDialogTitle>
          <AlertDialogDescription>{app.published ? '删除后无法恢复，团队成员将不再看到这条记录。' : '删除后无法恢复，这条记录将被移除。'}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={deleteBusy}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={deleteBusy} onClick={event => { event.preventDefault(); void confirmDelete() }}>
            {deleteBusy ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}删除记录
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}

function SharedAppHotTopicsDetail({ app, onBack, onEdit, onPublishChange }: Omit<SharedAppDetailProps, 'onRefreshApp'>) {
  return <div className="mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-4">
    <PageHead eyebrow={<AppOwner app={app} />} title={app.name} desc={app.description || (app.published ? '团队成员可以在这里查看 AI Hot 热点资讯' : '自己使用的热点资讯页；开启共享后团队成员可以查看')} right={
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={onBack}><ArrowLeft data-icon="inline-start" />返回应用</Button>
        {app.ownedByMe && onEdit && <Button type="button" variant="outline" data-shared-app-edit onClick={onEdit}>开发应用</Button>}
        {app.ownedByMe && onEdit && <Button type="button" variant={app.published ? 'outline' : 'default'} onClick={() => void onPublishChange(app, !app.published)}>
          {app.published ? '关闭共享' : '开启共享'}
        </Button>}
      </div>
    } />
    {!app.published && <Alert variant="warning">
      <AlertTitle>私人应用</AlertTitle>
      <AlertDescription>应用目前只有你自己可以使用；开启共享后，团队成员就能在这里查看热点资讯。</AlertDescription>
    </Alert>}
    <Frame>
      <FrameHeader className="gap-1">
        <FrameTitle role="heading" aria-level={2}>AI Hot 热点资讯</FrameTitle>
        <FrameDescription>来自 AI Hot 官方开放接口，点击条目会在新标签页打开 AI Hot 详情。</FrameDescription>
      </FrameHeader>
      <FramePanel><HotTopicsPanel /></FramePanel>
    </Frame>
  </div>
}

export function SharedAppDetail(props: SharedAppDetailProps) {
  return props.app.kind === 'aihot'
    ? <SharedAppHotTopicsDetail app={props.app} onBack={props.onBack} onEdit={props.onEdit} onPublishChange={props.onPublishChange} />
    : <SharedAppFormDetail {...props} />
}
