import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, Pencil } from 'lucide-react'
import { noteRequest, noteTrace } from './noteRequest'
import { ApiError } from '@/lib/api'
import { requestId } from '@/lib/request-id'
import { PAGE_ANCHOR_EVENT, BEFORE_PAGE_CHANGE } from '@/lib/router'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/spinner'
import { cn } from '@/lib/utils'
import { Alert, AlertTitle, AlertDescription } from '@/components/reui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { type CatalogView, Catalog, Loading, Retry, TemplateDialog } from './Catalog'
import { documentSeed, noteKinds, templates, type TemplateId } from './templates'
import { NoteSave, type Note, type Saved } from './save'
import type { PostDoc } from '../community/best-practices/postDoc'

Object.assign(window, { EXCALIDRAW_ASSET_PATH: '/note-assets/' })
const NoteDocument = lazy(() => import('./NoteDocument'))
const NoteBoard = lazy(() => import('./NoteBoard'))
const labels = { clean: '', dirty: '待保存', saving: '保存中', saved: '已保存', error: '未保存', conflict: '版本冲突' }

async function openNote(hash: string, signal: AbortSignal): Promise<Note> {
  const [, value] = hash.split('/')
  if (hash.startsWith('#note/') && /^[a-f0-9-]{36}$/.test(value))
    return noteRequest<Note>(
      'detail',
      '/api/notes/' + value,
      undefined,
      signal,
      (note) =>
        note?.id === value &&
        Object.hasOwn(noteKinds, note.template) &&
        typeof note.title === 'string' &&
        !!note.content,
    )
  if (!hash.startsWith('#new/') || !Object.hasOwn(templates, value)) throw new Error()
  const template = value as TemplateId
  const content =
    noteKinds[template] === 'doc' ? documentSeed(template) : (await import('./NoteBoard')).newBoard(template)
  return {
    id: requestId(),
    revision: 0,
    template,
    title: template.startsWith('blank-') ? '' : templates[template][1],
    content,
  }
}

function Editor({ initial, username }: { initial: Note; username: string }) {
  const [editing, setEditing] = useState(initial.revision === 0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const [title, setTitle] = useState(initial.title)
  const [status, setStatus] = useState<keyof typeof labels>('clean')
  const current = useRef(location.hash)
  const active = useRef(true)
  const [save] = useState(
    () =>
      new NoteSave(
        initial,
        async (note) => {
          const { id, template, title, content, revision } = note
          const result = await noteRequest<Saved>('save', '/api/notes/' + id, {
            template,
            title,
            content,
            revision,
            username,
          })
          if (active.current && !note.revision && location.hash === current.current) {
            current.current = '#note/' + id
            history.replaceState(history.state, '', current.current)
          }
          return result
        },
        (message) => {
          setError(message || '')
          setStatus(save.status)
          if (save.status === 'saved') setTitle(save.note.title)
        },
      ),
  )

  useEffect(() => {
    active.current = true
    function unload(e: BeforeUnloadEvent) {
      if (save.dirty) e.preventDefault()
    }
    function navigate(e: Event) {
      if (!save.dirty) return
      e.preventDefault()
      const target = (e as CustomEvent<string>).detail
      void save.flush().then((ok) => {
        if (active.current && ok) {
          history.pushState({}, '', target)
          window.dispatchEvent(new PopStateEvent('popstate'))
        }
      })
    }
    function back(e: Event) {
      if (!save.dirty || location.pathname + location.hash === '/notes' + current.current) return
      e.stopImmediatePropagation()
      const target = location.href
      history.pushState({}, '', '/notes' + current.current)
      void save.flush().then((ok) => {
        if (active.current && ok && target !== location.href) history.back()
      })
    }
    window.addEventListener('beforeunload', unload)
    window.addEventListener(BEFORE_PAGE_CHANGE, navigate)
    window.addEventListener('popstate', back, true)
    return () => {
      active.current = false
      window.removeEventListener('beforeunload', unload)
      window.removeEventListener(BEFORE_PAGE_CHANGE, navigate)
      window.removeEventListener('popstate', back, true)
      if (save.dirty && save.status !== 'error') void save.flush()
    }
  }, [save])

  async function finish(leave = false) {
    if (!leave && !save.note.revision && !save.dirty) save.edit({ title })
    setPending(true)
    const ok = await save.flush()
    setPending(false)
    if (!ok || !active.current) return
    if (leave) {
      history.pushState(
        {},
        '',
        initial.archived ? '/notes#archive' : save.note.revision ? '/notes' : '/notes#templates',
      )
      window.dispatchEvent(new PopStateEvent('popstate'))
    } else {
      setTitle(save.note.title)
      setEditing(false)
    }
  }

  function rename(value: string) {
    setTitle(value)
    save.edit({ title: value })
  }

  function header(tools?: ReactNode, views?: ReactNode) {
    return (
      <div className="relative flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 sm:px-5">
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="返回"
          disabled={pending}
          onClick={() => void finish(true)}
        >
          <ArrowLeft />
        </Button>
        {Array.isArray(initial.content) ? (
          editing ? (
            <InputGroupInput
              aria-label="笔记标题"
              className="min-w-24 flex-1 basis-24 sm:max-w-60"
              value={title}
              maxLength={120}
              placeholder="未命名笔记"
              onChange={(e) => rename(e.target.value)}
            />
          ) : (
            <h1 className="min-w-24 flex-1 basis-24 truncate text-sm font-medium sm:max-w-60" title={title}>{title}</h1>
          )
        ) : (
          <span className="shrink-0 text-sm font-medium">文档</span>
        )}
        {editing && (
          <span role="status" className={labels[status] ? 'shrink-0 text-xs text-muted-foreground' : 'sr-only'}>
            {labels[status]}
          </span>
        )}
        {views}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {tools}
          {initial.archived ? (
            <Badge variant="secondary">已归档</Badge>
          ) : editing ? (
            <Button type="button" size="sm" onClick={() => void finish()} disabled={pending || status === 'conflict'}>
              {pending ? <Spinner /> : <Check />}完成
            </Button>
          ) : (
            <Button type="button" size="sm" onClick={() => setEditing(true)}>
              <Pencil />
              编辑
            </Button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-w-0 flex-col">
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error}</AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap gap-2">
              {status === 'conflict' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void save.copy(requestId())
                    setTitle(save.note.title)
                  }}
                >
                  另存副本
                </Button>
              ) : (
                <Button type="button" variant="outline" size="sm" onClick={() => void save.flush()}>
                  重试
                </Button>
              )}
              <Button type="button" variant="ghost" size="sm" onClick={() => setDiscard(true)}>
                放弃修改
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      <AlertDialog open={discard} onOpenChange={setDiscard}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的修改？</AlertDialogTitle>
            <AlertDialogDescription>放弃后无法恢复，将重新打开已保存的版本</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost">继续编辑</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                save.discard()
                if (!save.note.revision) location.hash = 'templates'
                else location.reload()
              }}
            >
              放弃修改
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Suspense fallback={<Loading />}>
        {Array.isArray(initial.content) ? (
          <NoteBoard
            header={header}
            initial={initial.content}
            editable={editing}
            change={(content) => save.edit({ content })}
          />
        ) : (
          <NoteDocument
            selectTitle={initial.revision === 0}
            header={header}
            title={title}
            rename={rename}
            initial={initial.content as PostDoc}
            editable={editing}
            change={(content) => save.edit({ content })}
          />
        )}
      </Suspense>
    </div>
  )
}

function Detail({ hash, username }: { hash: string; username: string }) {
  const [note, setNote] = useState<Note>()
  const [error, setError] = useState<{ message: string; trace?: string }>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError(undefined)
    void openNote(hash, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setNote(value)
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError({ message: e instanceof ApiError ? e.message : '无法打开笔记', trace: noteTrace(e) })
      })
    return () => controller.abort()
  }, [hash, retry])
  if (note) return <Editor initial={note} username={username} />
  return (
    <div className="flex flex-col items-start gap-4 p-4">
      <Button type="button" variant="ghost" asChild>
        <a href="/notes">
          <ArrowLeft />
          个人笔记
        </a>
      </Button>
      {error ? (
        <Retry {...error} retry={() => setRetry((r) => r + 1)} />
      ) : (
        <div className="w-full">
          <Loading message="正在打开笔记" />
        </div>
      )}
    </div>
  )
}

export default function NotesPage({ username }: { username: string }) {
  const [hash, setHash] = useState(() => location.hash)
  const preference = 'notes.catalog-view.' + username
  const [view, setView] = useState<CatalogView>(() => {
    try { return localStorage.getItem(preference) === 'cards' ? 'cards' : 'list' }
    catch { return 'list' }
  })
  function changeView(next: CatalogView) {
    setView(next)
    try { localStorage.setItem(preference, next) }
    catch { /* The current view still works without browser storage. */ }
  }
  useEffect(() => {
    const read = () => setHash(location.hash)
    window.addEventListener('hashchange', read)
    window.addEventListener('popstate', read)
    window.addEventListener(PAGE_ANCHOR_EVENT, read)
    return () => {
      window.removeEventListener('hashchange', read)
      window.removeEventListener('popstate', read)
      window.removeEventListener(PAGE_ANCHOR_EVENT, read)
    }
  }, [])
  const detail = hash.startsWith('#note/') || hash.startsWith('#new/')
  const picker = hash === '#templates'
  return (
    <div className={cn('h-full w-full min-w-0', !detail && 'mx-auto max-w-6xl')}>
      <Catalog
        key={hash === '#archive' ? 'archive' : 'active'}
        username={username}
        archived={hash === '#archive'}
        hidden={detail}
        view={view}
        setView={changeView}
      />
      <TemplateDialog open={picker} />
      {detail && <Detail key={hash} hash={hash} username={username} />}
    </div>
  )
}
