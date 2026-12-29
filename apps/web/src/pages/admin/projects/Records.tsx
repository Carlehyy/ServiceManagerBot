import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { groupEvents, searchFiles } from './coordination'
import { ActionHint } from './ActionHint'
import { AccountAvatar } from '@/components/account-avatar'
import { projectRequest } from './request'
import { Textarea } from '@/components/ui/textarea'
import { useId, useEffect, useRef, useState } from 'react'
import { ChevronDown, Download, Ellipsis, Paperclip, Link2 } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { api, ApiError } from '@/lib/api'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Field, FieldLabel } from '@/components/ui/field'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { editable, root, type Project, type ProjectFile, type ProjectEvent, type Row } from './model'

type Scope = { project: Project; task?: Row; openTask?: (id: string, title: string) => React.ReactNode }
const when = (at: number) =>
  new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
export function ProgressNote({ draft, busy, save, parent }: {
  draft: ReturnType<typeof import('./drafts').useDraft>
  busy: boolean
  save: () => Promise<void>
  parent?: boolean
}) {
  const { note, setNote, conflict } = draft
  const id = useId()
  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => {
      e.preventDefault()
      if (!busy && !conflict && note.trim()) void save()
    }}>
      <Field>
        <FieldLabel htmlFor={id}>记录进展</FieldLabel>
        <Textarea id={id} disabled={busy} value={note} maxLength={2000}
          placeholder={parent ? '记录父任务进展，完成度由子任务自动汇总' : '记录项目进展、决定或需要协调的事'}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {note && <>
          <span className="me-auto text-xs text-muted-foreground">未提交 · 仅本机可见</span>
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={draft.clear}>放弃草稿</Button>
        </>}
        {conflict && <Button type="button" size="sm" variant="outline" onClick={draft.acknowledge}>内容已更新，核对后继续</Button>}
        <Button type="submit" size="sm" disabled={busy || conflict || !note.trim()}>保存进展</Button>
      </div>
    </form>
  )
}

export function History({ project, task, openTask, change = 0 }: Scope & { change?: number }) {
  useEffect(() => setBefore(0), [project.activity, change])
  const [audit, setAudit] = useState(false)
  const [retry, setRetry] = useState(0)
  const [before, setBefore] = useState(0)
  const [more, setMore] = useState(false)
  const [items, setItems] = useState<ProjectEvent[]>([])
  const [state, setState] = useState('loading')
  useEffect(() => {
    const c = new AbortController()
    setState('loading')
    const query = new URLSearchParams()
    if (audit) query.set('audit', '1')
    if (task) query.set('task', task.id)
    if (before) query.set('before', String(before))
    void api<ProjectEvent[]>('GET', root + '/' + project.id + '/history?' + query, undefined, { signal: c.signal }).then(
      (events) => {
        if (c.signal.aborted) return
        setItems((old) => (before ? [...old.filter((e) => e.id >= before), ...events] : events))
        setMore(events.length === 40)
        setState('ok')
      },
      () => {
        if (!c.signal.aborted) setState('error')
      },
    )
    return () => c.abort()
  }, [project.id, project.activity, project.revision, task?.id, task?.revision, before, audit, change, retry])
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{audit ? '操作记录' : task ? '任务动态' : '项目动态'}</h3>
        <div className="flex items-center gap-1">
          {project.owned && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setAudit(!audit)
                setBefore(0)
                setItems([])
              }}
            >
              {audit ? '返回动态' : '操作记录'}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => {
              setRetry(retry + 1)
              setBefore(0)
            }}
          >
            刷新
          </Button>
        </div>
      </div>
      {groupEvents(items, audit || !!task).map(({ event: e, children }) => (
        <div key={e.id} className="flex flex-col gap-1 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <AccountAvatar name={e.actor} avatarRef={e.avatarRef} size="sm" />
            <span className="wrap-anywhere font-medium">{e.actor}</span>
            {e.action === '项目说明' ? '记录进展' : e.action}
            <span className={cn('text-xs text-muted-foreground', task && 'ms-auto')}>
              {audit ? new Date(e.at).toLocaleString() : when(e.at)} · {e.source}
            </span>
          </div>
          {!task && e.title && (e.task && openTask ? openTask(e.task, e.title) : <span className="wrap-anywhere">{e.title}</span>)}
          {!!e.attachments?.length && <span className="text-xs wrap-anywhere">附件 · {e.attachments.join('、')}</span>}
          {children.length ? (
            <Collapsible>
              <CollapsibleTrigger asChild>
                <Button type="button" size="xs" variant="ghost" className="group">
                  {children.length} 项子任务
                  <ChevronDown className="group-data-[state=open]:rotate-180" />
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="flex min-w-0 flex-col gap-1 border-s ps-2">
                {children.map((child) => (
                  <div key={child.id} className="min-w-0">
                    {child.task && openTask ? openTask(child.task, child.title) : child.title}
                  </div>
                ))}
              </CollapsibleContent>
            </Collapsible>
          ) : e.detail && (
            <div className={cn('whitespace-pre-wrap wrap-anywhere text-muted-foreground', task && 'ps-8')}>
              {e.detail}
            </div>
          )}
        </div>
      ))}
      {state === 'loading' ? (
        <Skeleton className="h-10" />
      ) : state === 'error' ? (
        <Button type="button" variant="outline" onClick={() => setRetry(retry + 1)}>
          加载失败，重试
        </Button>
      ) : !items.length ? (
        <p className="text-sm text-muted-foreground">暂无动态</p>
      ) : (
        more && (
          <Button type="button" size="sm" variant="outline" onClick={() => setBefore(items[items.length - 1].id)}>
            更早记录
          </Button>
        )
      )}
    </section>
  )
}

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reject
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(file)
  })
}

export type FileRef = Pick<ProjectFile, 'id' | 'version'>
type FileAction =
  | { action: 'upload'; name: string; data?: string; url?: string; previous?: FileRef; event?: number }
  | ({ action: 'link' | 'adopt' | 'remove'; event?: number } & FileRef)
type FileProps = Scope & {
  change?: number
  changed: () => void
  event?: number
  saving?: boolean
  composing?: boolean
  onBusy?: (value: boolean) => void
  onFile?: (file: FileRef, removed: boolean) => void
}
export function Files({ change, project, task, openTask, changed, event: recent, saving, composing, onBusy, onFile }: FileProps) {
  const [items, setItems] = useState<ProjectFile[]>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [mode, setMode] = useState('')
  const [url, setUrl] = useState('')
  const [working, setBusy] = useState(false)
  const busy = !!saving || working
  const [remove, setRemove] = useState<ProjectFile>()
  const [detached, setDetached] = useState<number>()
  const event = recent === detached ? undefined : recent
  const input = useRef<HTMLInputElement>(null)
  const previous = useRef<ProjectFile | undefined>(undefined)
  const path = root + '/' + project.id
  const scope = task?.id ?? ''
  const writable = editable(project) && (project.owned || task?.mine)
  useEffect(() => {
    const c = new AbortController()
    setError(false)
    void api<ProjectFile[]>('GET', path + '/files', undefined, { signal: c.signal }).then(
      (files) => {
        if (!c.signal.aborted) setItems(files)
      },
      () => {
        if (!c.signal.aborted) setError(true)
      },
    )
    return () => c.abort()
  }, [path, retry, change, project.activity, project.revision, task?.revision])
  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    onBusy?.(true)
    try {
      await action()
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : '操作失败，请重试')
    } finally {
      setRetry((n) => n + 1)
      changed()
      setBusy(false)
      onBusy?.(false)
    }
  }
  async function send(data: FileAction) {
    const result = await projectRequest<FileRef>('POST', path + '/files', { task: scope, ...data })
    if (data.action === 'remove') onFile?.({ id: data.id, version: data.version }, true)
    if (composing && data.action === 'upload') onFile?.(result, false)
    if (composing && data.action === 'link') onFile?.({ id: data.id, version: data.version }, false)
    setMode('')
    setUrl('')
    setRemove(undefined)
    toast.success('资料已更新')
  }
  function upload(files: FileList, old?: ProjectFile) {
    if (!writable || !files.length) return
    const batch = Array.from(files)
    if (old && batch.length !== 1) {
      toast.error('换版时请选择一个文件')
      return
    }
    if (batch.some((f) => !f.size || f.size > 8 * 1024 * 1024)) {
      toast.error('请选择非空且不超过 8 MB 的文件')
      return
    }
    void run(async () => {
      for (const f of batch)
        await send({
          action: 'upload',
          name: f.name,
          data: await encode(f),
          event,
          previous: old ? { id: old.id, version: old.version } : undefined,
        })
    })
  }
  async function open(f: ProjectFile, preview: boolean) {
    const query = new URLSearchParams({
      task: f.task,
      id: f.id,
      version: String(f.version),
      mode: preview ? 'preview' : 'download',
    })
    const result = await api<{ data: string }>('GET', path + '/content?' + query)
    const bytes = Uint8Array.from(atob(result.data), (c) => c.charCodeAt(0))
    const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
    const types: Record<string, string> = {
      txt: 'text/plain;charset=utf-8',
      md: 'text/plain;charset=utf-8',
      csv: 'text/plain;charset=utf-8',
      json: 'text/plain;charset=utf-8',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      gif: 'image/gif',
      pdf: 'application/pdf',
    }
    const href = URL.createObjectURL(new Blob([bytes], { type: preview ? types[ext] : 'application/octet-stream' }))
    const a = document.createElement('a')
    a.href = href
    if (!preview) a.download = f.name
    else {
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
    }
    a.click()
    setTimeout(() => URL.revokeObjectURL(href), 60000)
  }
  const [query, setQuery] = useState('')
  const visible = task ? items?.filter((f) => f.task === scope) ?? [] : searchFiles(items ?? [], project, query)
  const references =
    items?.filter(
      (f, i, all) =>
        all.findIndex((a) => a.id === f.id && a.version === f.version) === i &&
        !all.some((a) => a.task === scope && a.id === f.id && a.version === f.version),
    ) ?? []
  return (
    <section
      className="flex min-w-0 flex-col gap-2"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        upload(e.dataTransfer.files)
      }}
      onPaste={(e) => {
        if (e.clipboardData.files.length) {
          e.preventDefault()
          upload(e.clipboardData.files)
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1">
        <h3 className="grow font-medium">{task ? '附件' : '资料与交付物'}</h3>
        {writable && (
          <>
            <Input
              type="file"
              aria-label="选择附件"
              className="hidden"
              multiple
              onChange={(e) => {
                if (e.target.files) upload(e.target.files, previous.current)
                e.target.value = ''
              }}
              ref={input}
            />
            <Button
              type="button"
              disabled={busy}
              size="sm"
              variant="outline"
              onClick={() => {
                previous.current = undefined
                input.current?.click()
              }}
            >
              <Paperclip />
              添加附件
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setMode(mode === 'url' ? '' : 'url')}>
              <Link2 />
              链接
            </Button>
            {!!references.length && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setMode(mode === 'link' ? '' : 'link')}>
                引用
              </Button>
            )}
          </>
        )}
      </div>
      {writable && <p className="text-xs text-muted-foreground">项目成员可见 · 可拖入或粘贴，单个文件限 8 MB</p>}
      {!task && (!!items?.length || query) && (
        <Input type="search" aria-label="搜索资料" value={query} placeholder="搜索文件名、任务或上传人"
          onChange={(e) => setQuery(e.target.value)} />
      )}
      {writable && event && (
        <Button type="button" variant="ghost" size="xs" className="self-start" onClick={() => setDetached(event)}>
          将关联刚提交的进展 · 取消关联
        </Button>
      )}
      {mode === 'url' && (
        <Field>
          <FieldLabel htmlFor="resource-link">网页地址</FieldLabel>
          <div className="flex gap-2">
            <Input id="resource-link" value={url} placeholder="https://" onChange={(e) => setUrl(e.target.value)} />
            <Button
              type="button"
              disabled={busy || !url}
              onClick={() =>
                run(() =>
                  send({
                    action: 'upload',
                    url,
                    name: url
                      .trim()
                      .split(/[?#]/)[0]
                      .replace(/^https?:\/\//i, '')
                      .replaceAll('/', ' · ')
                      .slice(0, 150),
                    event,
                  }),
                )
              }
            >
              添加
            </Button>
          </div>
        </Field>
      )}
      {mode === 'link' &&
        references.map((f) => (
          <Button
            type="button"
            key={f.id + f.version}
            variant="outline"
            disabled={busy}
            onClick={() => run(() => send({ action: 'link', id: f.id, version: f.version, event }))}
          >
            <span className="truncate">
              {f.name} · v{f.version}
            </span>
          </Button>
        ))}
      {error ? (
        <Button type="button" variant="outline" onClick={() => setRetry(retry + 1)}>
          加载失败，重试
        </Button>
      ) : !items ? (
        <Skeleton className="h-8" />
      ) : !task && !visible.length ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {query.trim() ? <>
            没有匹配的资料
            <Button type="button" size="xs" variant="ghost" onClick={() => setQuery('')}>清除筛选</Button>
          </> : writable ? '还没有资料，可添加项目附件或在任务中上传文件。'
            : editable(project) ? '还没有资料。可在你负责的任务中添加附件，项目资料将汇总在这里。' : '本项目暂无资料。'}
        </div>
      ) : (
        visible.map((f) => {
          const ref = { id: f.id, version: f.version }
          const canReplace = f.scope === scope && !f.url && !items.some((i) => i.id === f.id && i.version > f.version)
          const preview = /\.(txt|md|csv|json|png|jpe?g|webp|gif|pdf)$/i.test(f.name)
          return (
            <div key={f.task + f.id + f.version} className="flex min-w-0 flex-wrap items-center gap-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                {f.url ? (
                  <Button type="button" asChild size="xs" variant="link" className="max-w-full justify-start">
                    <a href={f.url} rel="noopener noreferrer" target="_blank">
                      <span className="truncate">{f.name}</span>
                    </a>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    className="max-w-full justify-start"
                    size="xs"
                    variant="link"
                    disabled={busy}
                    onClick={() => run(() => open(f, preview))}
                  >
                    <span className="truncate">{f.name}</span>
                  </Button>
                )}
                <span className="truncate text-xs text-muted-foreground">
                  v{f.version} · {f.author} · {when(f.at)}
                </span>
                {!task && f.task && openTask?.(f.task, project.tasks.find((t) => t.id === f.task)?.title ?? '原任务')}
              </div>
              {f.adopted && <Badge variant="success-light">已采纳交付物</Badge>}
              {!f.url && (
                <ActionHint label="下载附件">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={'下载 ' + f.name}
                    disabled={busy}
                    onClick={() => run(() => open(f, false))}
                  >
                    <Download aria-hidden />
                  </Button>
                </ActionHint>
              )}
              {writable && f.task === scope && (!f.adopted || canReplace) && (
                <DropdownMenu>
                  <ActionHint label="更多操作">
                    <DropdownMenuTrigger asChild>
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={f.name + ' 操作'} disabled={busy}>
                        <Ellipsis aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                  </ActionHint>
                  <DropdownMenuContent align="end">
                    {task?.mine && !f.adopted && (
                      <DropdownMenuItem onSelect={() => run(() => send({ action: 'adopt', ...ref }))}>
                        采纳为交付物
                      </DropdownMenuItem>
                    )}
                    {canReplace && (
                      <DropdownMenuItem
                        onSelect={() => {
                          previous.current = f
                          input.current?.click()
                        }}
                      >
                        上传新版
                      </DropdownMenuItem>
                    )}
                    {!f.adopted && <DropdownMenuItem variant="destructive" onSelect={() => setRemove(f)}>移除引用</DropdownMenuItem>}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          )
        })
      )}
      <AlertDialog
        open={!!remove}
        onOpenChange={(open) => {
          if (!open && !busy) setRemove(undefined)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>移除引用？</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              {remove?.name} · v{remove?.version}。其他引用会保留，最后一个引用移除后将删除该版本内容。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              variant="destructive"
              onClick={(e) => {
                e.preventDefault()
                if (remove) void run(() => send({ action: 'remove', id: remove.id, version: remove.version }))
              }}
            >
              移除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {working && <span role="status">正在处理…</span>}
    </section>
  )
}
