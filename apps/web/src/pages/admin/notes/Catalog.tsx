import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Archive,
  ArrowLeft,
  CalendarDays,
  Goal,
  LayoutGrid,
  Lightbulb,
  List,
  NotebookPen,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Waypoints,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Empty, EmptyHeader, EmptyTitle, EmptyMedia, EmptyDescription } from '@/components/ui/empty'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Dialog, DialogClose, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { categories, templates, noteKinds, type TemplateId, type NoteRow } from './templates'
import { catalogErrorMessage, readCatalogPage } from './catalogRead'
import { noteTrace } from './noteRequest'
import { NoteActions } from './NoteActions'
import { Preview } from './Preview'

const icons = [LayoutGrid, Lightbulb, CalendarDays, RefreshCw, Search, Goal, Waypoints]
const choices = Object.keys(templates) as TemplateId[]

export function Loading({ message }: { message?: string }) {
  return (
    <div role="status" aria-label={message ?? '正在加载笔记'} className="flex flex-col gap-3">
      {message && <p className="text-sm text-muted-foreground">{message}</p>}
      {[1, 2, 3].map((i) => (
        <Skeleton className="h-24" key={i} />
      ))}
    </div>
  )
}

export function Retry({ retry, message, trace }: { retry: () => void; message: string; trace?: string }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{message}</AlertTitle>
      <AlertDescription>
        {trace && <p>排查编号 {trace}</p>}
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          重试
        </Button>
      </AlertDescription>
    </Alert>
  )
}

function SearchBox({ value, change, label }: { value: string; change: (value: string) => void; label: string }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <InputGroup className="min-w-0 max-w-72 flex-1">
      <InputGroupInput
        ref={input}
        aria-label={label}
        placeholder={label}
        maxLength={120}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
      <InputGroupAddon>
        <Search aria-hidden />
      </InputGroupAddon>
      {value && <InputGroupAddon align="inline-end">
        <InputGroupButton type="button" size="icon-xs" aria-label="清空搜索" onClick={() => {
          change('')
          input.current?.focus()
        }}><X aria-hidden /></InputGroupButton>
      </InputGroupAddon>}
    </InputGroup>
  )
}

const Entry = memo(function Entry({
  note,
  manage,
  search,
  card,
}: {
  note: NoteRow
  manage: (note: NoteRow) => void
  search: string
  card: boolean
}) {
  const id = note.template
  const showExcerpt =
    search && note.excerpt.toLowerCase().includes(search) && !note.description.toLowerCase().includes(search)
  const doc = noteKinds[id] === 'doc'
  const title = note.title
  const updated = new Date(note.updated)
  const time = updated.toLocaleString('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  return (
    <Card
      size="sm"
      className="relative min-w-0 transition-colors hover:bg-muted/40 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
    >
      <CardContent className={card ? 'flex min-w-0 flex-col gap-3' : 'flex min-w-0 items-center gap-3'}>
        <Preview id={id} doc={doc} preview={note.preview} excerpt={note.excerpt} large={card} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardTitle className="line-clamp-2 min-w-0 wrap-anywhere">
            <a href={'#note/' + note.id} className="after:absolute after:inset-0" title={title}>
              {title}
            </a>
          </CardTitle>
          <p className="truncate text-sm text-muted-foreground">
            {showExcerpt ? note.excerpt : note.description || note.excerpt || templates[id][1]}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{doc ? '文档' : '白板'}</Badge>
            <time className="text-xs text-muted-foreground tabular-nums" title={time}>
              <span className="hidden sm:inline">{time}</span>
              <span className="sm:hidden">{updated.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })}</span>
            </time>
            <Button type="button" variant="ghost" size="sm" aria-haspopup="dialog"
              aria-label={`更多操作：${title}`} className="relative ml-auto" onClick={() => manage(note)}>
              更多操作
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  )
})

function NoMatch({ reset }: { reset: () => void }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>没有找到匹配的内容</EmptyTitle>
      </EmptyHeader>
      <Button type="button" variant="outline" onClick={reset}>
        清除筛选
      </Button>
    </Empty>
  )
}

function TemplateCard({ id }: { id: TemplateId }) {
  const [, title, hint] = templates[id]
  const doc = noteKinds[id] === 'doc'
  return (
    <a href={'#new/' + id} className="group flex min-w-0 rounded-xl focus-visible:ring-2 focus-visible:ring-ring">
      <Card size="sm" className="min-w-0 flex-1 transition-colors group-hover:bg-muted/40">
        <CardContent className="flex min-w-0 flex-col gap-2">
          <Preview id={id} doc={doc} large />
          <div className="flex flex-wrap items-center justify-between gap-1">
            <CardTitle>{title}</CardTitle>
            <Badge variant={doc ? 'outline' : 'secondary'}>{doc ? '文档' : '白板'}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </CardContent>
      </Card>
    </a>
  )
}

export function TemplateDialog({ open }: { open: boolean }) {
  const [keyword, setKeyword] = useState('')
  const [category, setCategory] = useState(0)
  const search = keyword.trim().toLowerCase()
  const matches = choices.filter((id) => {
    const [index, title, hint] = templates[id]
    return (
      (!category || category === index) &&
      [title, hint, categories[index][0], noteKinds[id] === 'doc' ? '文档' : '白板'].some((t) => t.includes(search))
    )
  })
  function choose(index: number) {
    setCategory(index)
    setKeyword('')
  }
  function close() {
    if (location.hash !== '#templates') return
    choose(0)
    history.replaceState(history.state, '', '/notes')
    window.dispatchEvent(new PopStateEvent('popstate'))
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(show) => {
        if (!show) close()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="top-[max(7.5dvh,calc(50dvh-26rem))] flex max-h-[min(85dvh,52rem)] translate-y-0 min-w-0 flex-col overflow-hidden sm:max-w-[min(64rem,94vw)]"
        returnFocusTo={() => document.getElementById('new-note')}
        onOpenAutoFocus={(event) => {
          const active =
            event.currentTarget instanceof HTMLElement &&
            event.currentTarget.querySelector<HTMLElement>('[role=tab][aria-selected=true]')
          if (active) {
            event.preventDefault()
            active.focus()
          }
        }}
      >
        <div className="flex shrink-0 items-center gap-3">
          <DialogTitle className="shrink-0">新建笔记</DialogTitle>
          <DialogDescription className="sr-only">选择一个模板开始编辑文档或白板</DialogDescription>
          <div className="ml-auto flex min-w-0 max-w-60 flex-1">
            <SearchBox value={keyword} change={setKeyword} label="搜索模板、类型或分类" />
          </div>
          <DialogClose asChild>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭">
              <X />
            </Button>
          </DialogClose>
        </div>
        <Tabs value={String(category)} onValueChange={(v) => choose(Number(v))} className="min-h-0 gap-3">
          <div className="shrink-0 overflow-x-auto no-scrollbar!">
            <TabsList aria-label="模板分类" className="min-w-full">
              {categories.map(([name], i) => {
                const Icon = icons[i]
                return (
                  <TabsTrigger
                    value={String(i)}
                    key={name}
                    onFocus={(e) => e.currentTarget.scrollIntoView({ inline: 'nearest', block: 'nearest' })}
                  >
                    <Icon aria-hidden />
                    {name}
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </div>
          {categories.map(([name], i) => (
            <TabsContent key={name} value={String(i)} className="min-h-0 overflow-y-auto no-scrollbar!">
              {matches.length ? (
                <div key={search} className="grid grid-cols-2 gap-3 p-1 md:grid-cols-3 lg:grid-cols-4">
                  {matches.map((id) => (
                    <TemplateCard key={id} id={id} />
                  ))}
                </div>
              ) : (
                <NoMatch reset={() => choose(0)} />
              )}
            </TabsContent>
          ))}
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}

export type CatalogView = 'list' | 'cards'

export function Catalog({ hidden, username, archived, view, setView }: {
  hidden: boolean
  username: string
  archived: boolean
  view: CatalogView
  setView: (view: CatalogView) => void
}) {
  const [selected, setSelected] = useState<NoteRow>()
  const [keyword, setKeyword] = useState('')
  const [kind, setKind] = useState('all')
  const [notes, setNotes] = useState<NoteRow[]>([])
  const [offset, setOffset] = useState(0)
  const [retry, setRetry] = useState(0)
  const [state, setState] = useState<'loading' | 'more' | 'end' | { error: string; trace?: string }>('loading')
  const list = useRef<HTMLDivElement>(null)
  const scroll = useRef(0)
  const refresh = useRef(true)
  const search = keyword.trim().toLowerCase()
  function filter(value: string, type = kind) {
    setKeyword(value)
    setKind(type)
    setOffset(0)
    scroll.current = 0
    if (list.current) list.current.scrollTop = 0
  }
  useEffect(() => {
    if (hidden) {
      setSelected(undefined)
      refresh.current = true
      return
    }
    const controller = new AbortController()
    const signal = controller.signal
    const params = new URLSearchParams({ q: search, kind, archived: String(archived) })
    setState('loading')
    const timer = setTimeout(
      async () => {
        try {
          // 返回目录时已编辑的条目会上移，需要一起刷新前面的页，避免重复或遗漏。
          const start = refresh.current ? 0 : offset
          const rows: NoteRow[] = []
          let more = true
          while (more && start + rows.length <= offset) {
            params.set('offset', String(start + rows.length))
            const result = await readCatalogPage(params, signal)
            if (signal.aborted) return
            rows.push(...result.notes)
            more = result.more && result.notes.length > 0
          }
          refresh.current = false
          setNotes((prev) => (start ? [...prev.slice(0, start), ...rows] : rows))
          setState(more ? 'more' : 'end')
        } catch (error) {
          if (!signal.aborted) setState({ error: catalogErrorMessage(error), trace: noteTrace(error) })
        }
      },
      search ? 180 : 0,
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [hidden, search, kind, offset, retry, archived])
  useEffect(() => {
    if (!hidden && list.current && (state === 'end' || state === 'more')) list.current.scrollTop = scroll.current
  }, [hidden, state])
  if (hidden) return null
  const empty = !notes.length && !keyword && kind === 'all' && state === 'end'
  function reload() {
    setSelected(undefined)
    refresh.current = true
    setRetry((v) => v + 1)
  }
  let content: ReactNode
  if (empty)
    content = (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">{archived ? <Archive /> : <NotebookPen />}</EmptyMedia>
          <EmptyTitle>{archived ? '归档库为空' : '还没有笔记'}</EmptyTitle>
          <EmptyDescription>{archived ? '归档的笔记会显示在这里' : '写一篇文档，或在白板上整理想法'}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  else
    content = (
      <>
        {notes.length > 0 && (offset > 0 || state === 'end' || state === 'more') && (
          <div className={view === 'cards' ? 'grid min-w-0 grid-cols-1 gap-3 @min-[32rem]:grid-cols-2 @min-[50rem]:grid-cols-3' : 'flex min-w-0 flex-col gap-2'}>
            {notes.map((note) => <Entry key={note.id} note={note} manage={setSelected} search={search} card={view === 'cards'} />)}
          </div>
        )}
        {state === 'loading' ? (
          <Loading />
        ) : typeof state === 'object' ? (
          <Retry message={state.error} trace={state.trace} retry={() => setRetry((v) => v + 1)} />
        ) : !notes.length ? (
          <NoMatch reset={() => filter('', 'all')} />
        ) : (
          state === 'more' && (
            <Button type="button" variant="outline" onClick={() => setOffset(notes.length)}>
              加载更多
            </Button>
          )
        )}
      </>
    )
  return (
    <div className="flex h-full min-w-0 flex-col">
      <section
        aria-label={archived ? '归档库' : '全部笔记'}
        className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-4 px-4 py-6 sm:px-6 lg:px-8 lg:py-7"
      >
        <div className="flex flex-wrap items-center gap-2 px-0.5">
          {archived && (
            <div className="flex items-center gap-2 sm:mr-auto">
              <Button variant="ghost" size="icon" asChild>
                <a id="notes-library" href="/notes" aria-label="返回个人笔记">
                  <ArrowLeft />
                </a>
              </Button>
              <h2 className="text-base font-medium">归档库</h2>
            </div>
          )}
          <div className="flex min-w-0 flex-1 basis-full items-center gap-2 @min-[38rem]:basis-auto">
            <SearchBox value={keyword} change={(v) => filter(v)} label="搜索标题和内容" />

            <Select value={kind} onValueChange={(v) => filter(keyword, v)}>
              <SelectTrigger aria-label="笔记类型" className="shrink-0">
                {kind === 'all' && <SlidersHorizontal aria-hidden className="sm:hidden" />}
                <span className={kind === 'all' ? 'max-sm:sr-only' : undefined}>
                  <SelectValue />
                </span>
              </SelectTrigger>
              <SelectContent position="popper" align="end">
                <SelectItem value="all">全部类型</SelectItem>
                <SelectItem value="doc">文档</SelectItem>
                <SelectItem value="board">白板</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
            <ToggleGroup type="single" value={view} variant="outline" spacing={0} aria-label="笔记显示方式"
              onValueChange={(value) => {
                if (value === 'list' || value === 'cards') setView(value)
              }}>
              <ToggleGroupItem type="button" value="list" aria-label="列表展示" title="列表展示"><List aria-hidden /></ToggleGroupItem>
              <ToggleGroupItem type="button" value="cards" aria-label="卡片展示" title="卡片展示"><LayoutGrid aria-hidden /></ToggleGroupItem>
            </ToggleGroup>
            {!archived && <>
              <Button variant="outline" asChild>
                <a id="notes-library" href="#archive">
                  <Archive />
                  归档库
                </a>
              </Button>
              <Button asChild>
                <a id="new-note" href="#templates">
                  <Plus />
                  新建笔记
                </a>
              </Button>
            </>}
          </div>
        </div>
        {selected && (
          <NoteActions
            note={selected}
            username={username}
            archived={archived}
            close={() => setSelected(undefined)}
            refresh={reload}
          />
        )}
        <div
          ref={list}
          onScroll={(e) => {
            if (!hidden && state !== 'loading') scroll.current = e.currentTarget.scrollTop
          }}
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-0.5 [&>*]:shrink-0"
        >
          {content}
        </div>
      </section>
    </div>
  )
}
