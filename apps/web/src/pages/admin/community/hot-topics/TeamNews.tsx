import { createElement, useEffect, useState, useRef, useLayoutEffect, useCallback, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ChevronLeft, ChevronRight, ExternalLink, Search, TrendingUp, X } from 'lucide-react'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { subscribeHashChange } from '@/hooks/use-hash-tabs'
import {
  Choice,
  Paging,
  time,
  useNews,
  type Content,
  type PreviewMedia,
  type Details,
  type NewsPage,
} from './NewsControls'
import { Flowchart } from './Flowchart'
import { NEWS_SEARCH_LIMIT } from '../../../../../../smbot/src/topics/types'
import { codeText, isFlowchart, maxDiagramLength } from '../../../../../../smbot/src/topics/flowchart'
import { HotTopicsPanel } from './HotTopicsPanel'
import {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
} from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { HotTopicsEmpty, HotTopicsError } from './HotTopicsStates'

const path = '/api/community/hot-topics'
const views = [
  ['selected', '精选'],
  ['hot', '热榜'],
  ['latest', '最新'],
] as const
const tags = new Set(
  'p br h1 h2 h3 h4 h5 h6 ul ol li pre code em i strong b s u blockquote figure figcaption sub sup hr kbd mark dl dt dd'.split(
    ' ',
  ),
)
const tables = new Map<string, React.ElementType>([
  ['table', Table],
  ['thead', TableHeader],
  ['tbody', TableBody],
  ['tfoot', TableFooter],
  ['tr', TableRow],
  ['th', TableHead],
  ['td', TableCell],
  ['caption', TableCaption],
])
const link = { target: '_blank', rel: 'noopener noreferrer' }

function Media({
  kind,
  src,
  alt,
  preview = false,
  onFailure,
}: {
  kind: string
  src: string
  alt?: string
  preview?: boolean
  onFailure?: () => void
}) {
  const [attempt, retry] = useState<'first' | 'waiting' | 'retry' | 'failed'>('first')
  useEffect(() => {
    if (attempt !== 'waiting') return
    const timer = window.setTimeout(() => retry('retry'), 600)
    return () => window.clearTimeout(timer)
  }, [attempt])
  if (attempt === 'waiting')
    return (
      <div role="status">
        <span className="sr-only">正在重新加载图片</span>
        <Skeleton className="h-36 w-full" />
      </div>
    )
  if (attempt === 'failed')
    return (
      <span role="status" className="text-sm text-muted-foreground">
        媒体加载失败{' '}
        <Button type="button" variant="outline" size="sm" onClick={() => retry('first')}>
          重试
        </Button>
      </span>
    )
  const props = {
    src: attempt === 'retry' ? src + '?retry=1' : src,
    onError: () => {
      if (kind === 'image' && attempt === 'first') return retry('waiting')
      retry('failed')
      onFailure?.()
    },
  }
  if (kind === 'image')
    return (
      <a href={src} {...link} aria-label="查看原图" className="block min-w-0">
        {createElement('img', {
          ...props,
          alt: alt || '配图',
          loading: 'lazy',
          className: preview
            ? 'mx-auto max-h-72 max-w-full rounded-md object-contain @min-[42rem]/community:h-36 @min-[42rem]/community:w-full'
            : 'mx-auto max-w-full max-h-[70vh] rounded-md object-contain',
        })}
      </a>
    )
  return kind === 'audio' ? (
    <audio {...props} className="w-full" controls preload={preview ? 'none' : 'metadata'} />
  ) : (
    <video
      {...props}
      className={preview ? 'max-h-72 w-full rounded-md @min-[42rem]/community:max-h-44' : 'max-h-[70vh] w-full'}
      controls
      playsInline
      preload={preview ? 'none' : 'metadata'}
    />
  )
}

export function Gallery({ media }: { media: PreviewMedia }) {
  const [position, move] = useState(0)
  const [failed, skip] = useState<number[]>([])
  const images = media.images.filter((i) => !failed.includes(i))
  const base = path + '/media/' + media.id + '/' + media.version + '/'
  const count = images.length + (media.diagram ? 1 : 0)
  const current = count ? position % count : 0
  const image = images[current]
  if (!count && media.video === undefined && media.audio === undefined) {
    if (!media.code) return null
    return (
      <figure className="flex min-w-0 flex-col gap-2">
        <figcaption className="text-xs text-muted-foreground">原文代码摘录</figcaption>
        <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
          <code>{media.code}</code>
        </pre>
      </figure>
    )
  }
  return (
    <div className="flex min-w-0 flex-col justify-center gap-1">
      {image === undefined && media.diagram && <Flowchart key={media.diagram} source={media.diagram} preview />}
      {image !== undefined && (
        <Media
          key={image}
          src={base + image}
          kind="image"
          alt={'配图 ' + (current + 1)}
          preview
          onFailure={() => {
            if (count > 1 || media.video !== undefined || media.audio !== undefined || media.code)
              skip((prev) => [...prev, image])
          }}
        />
      )}
      {count > 1 && (
        <div className="flex items-center justify-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="上一张"
            onClick={() => move((current + count - 1) % count)}
          >
            <ChevronLeft />
          </Button>
          <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
            {current + 1} / {count}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="下一张"
            onClick={() => move((current + 1) % count)}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
      {media.video !== undefined && <Media preview src={base + media.video} kind="video" />}
      {media.audio !== undefined && <Media preview src={base + media.audio} kind="audio" />}
    </div>
  )
}
export function renderContent(nodes: Content[], base: string): ReactNode {
  return nodes.map((n, i) => {
    if (typeof n === 'string') return n
    if (['image', 'video', 'audio'].includes(n.tag) && Number.isInteger(n.index))
      return <Media key={i} src={base + '/' + n.index} kind={n.tag} alt={n.alt} />
    if (n.tag === 'pre' && n.nodes) {
      const source = codeText(n.nodes).trim()
      if (source.length <= maxDiagramLength && isFlowchart(source))
        return <Flowchart key={i + source} source={source} />
    }
    const TableTag = tables.get(n.tag)
    const inner =
      TableTag && ['table', 'thead', 'tbody', 'tfoot', 'tr'].includes(n.tag)
        ? n.nodes?.filter((x) => typeof x !== 'string')
        : n.nodes
    const children = inner ? renderContent(inner, base) : undefined
    if (TableTag) return <TableTag key={i}>{children}</TableTag>
    if (n.tag === 'a' && n.href && /^https?:\/\//i.test(n.href))
      return (
        <a key={i} href={n.href} {...link} className="text-primary underline">
          {children}
        </a>
      )
    if (!tags.has(n.tag)) return null
    if (n.tag === 'hr' || n.tag === 'br') return createElement(n.tag, { key: i })
    return createElement(n.tag === 'h1' ? 'h3' : n.tag, { key: i }, children)
  })
}
function Loading() {
  return (
    <div role="status">
      <span className="sr-only">正在加载热点话题</span>
      <div className="flex flex-col gap-3" aria-hidden="true">
        <Skeleton className="h-8 w-48" />
        {[1, 2, 3].map((i) => (
          <Skeleton className="h-32 w-full" key={i} />
        ))}
      </div>
    </div>
  )
}
export function TeamValue({ text }: { text: string }) {
  if (!text.trim()) return null
  return (
    <p className="text-sm leading-relaxed [overflow-wrap:anywhere]">
      <span className="font-medium text-primary">团队价值</span>
      {' · '}
      {text}
    </p>
  )
}

function Story({ id }: { id: string }) {
  const { data, error, refresh } = useNews<Details>(path + '/' + encodeURIComponent(id))
  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-4">
      <Button type="button" variant="outline" size="sm" asChild>
        <a href="#hot-topics">
          <ArrowLeft />
          返回列表
        </a>
      </Button>
      {error ? (
        <HotTopicsError message={error} onRetry={refresh} />
      ) : !data ? (
        <Loading />
      ) : (
        <>
          <header className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">{data.item.title}</h2>
            <p className="text-sm leading-relaxed">{data.item.summary}</p>
            <TeamValue text={data.item.reason} />
          </header>
          <Frame className="w-full min-w-0">
            {data.reports.map((r) => (
              <FramePanel key={r.id + r.version} className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    {r.source} · {time(r.time)}
                    {r.enriched ? ' · 已补采原文' : ''}
                    {data.item.count === 1 &&
                      data.item.sources.length > 1 &&
                      ' · 同文收录于' + data.item.sources.slice(1).join('、')}
                  </span>
                  {/^https?:\/\//i.test(r.url) && (
                    <Button type="button" variant="ghost" size="sm" asChild>
                      <a href={r.url} {...link}>
                        原文
                        <ExternalLink />
                      </a>
                    </Button>
                  )}
                </div>
                <h3 className="text-sm font-semibold">{r.original}</h3>
                <article className="flex min-w-0 flex-col gap-3 whitespace-pre-line text-sm leading-7 [&_p]:whitespace-normal [&_blockquote]:border-s-2 [&_blockquote]:ps-3 [&_figcaption]:text-muted-foreground [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:whitespace-pre [&_pre]:text-xs [&_td]:whitespace-normal [&_th]:whitespace-normal [&_blockquote]:text-muted-foreground [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_ul]:list-disc [&_ul]:pl-5">
                  {renderContent(r.nodes, path + '/media/' + r.id + '/' + r.version)}
                </article>
              </FramePanel>
            ))}
          </Frame>
        </>
      )}
    </div>
  )
}
function eventId(hash: string) {
  return /^#hot-topics\/event\/([a-f0-9-]{36})$/.exec(hash)?.[1] || ''
}
export function TeamNews({ toolbarHost }: { toolbarHost: HTMLDivElement | null }) {
  const [id, open] = useState(() => (typeof window === 'undefined' ? '' : eventId(window.location.hash)))
  const [view, select] = useState('selected')
  const [source, setSource] = useState('')
  const [draft, setDraft] = useState('')
  const [keyword, setKeyword] = useState('')
  const [composing, setComposing] = useState(false)
  const [page, setPage] = useState(1)
  const offset = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const url = path + '?' + new URLSearchParams({ view, source, q: keyword, page: String(page) })
  const { data, url: resultUrl, error, refresh } = useNews<NewsPage>(url, true)
  const current = resultUrl === url
  const search = useCallback((value: string) => {
    setKeyword(value.trim())
    setPage(1)
  }, [])

  useEffect(() => {
    if (composing || draft.trim() === keyword) return
    const timer = window.setTimeout(() => search(draft), 300)
    return () => window.clearTimeout(timer)
  }, [composing, draft, keyword, search])

  function changeDraft(value: string) {
    setDraft(value)
    if (!composing && !value.trim()) search('')
  }

  useEffect(
    () =>
      subscribeHashChange((hash) => {
        const next = eventId(hash)
        if (next) offset.current = document.getElementById('admin-main')?.scrollTop || 0
        open(next)
      }),
    [],
  )
  useLayoutEffect(() => {
    document.getElementById('admin-main')?.scrollTo({ top: id ? 0 : offset.current })
    if (!id) offset.current = 0
  }, [id, page])
  if (data?.legacy) return <HotTopicsPanel />
  if (id) return <Story id={id} />
  return (
    <Tabs
      value={view}
      onValueChange={(v) => {
        select(v)
        if (!composing) search(draft)
        else setPage(1)
      }}
      className="gap-3"
    >
      {toolbarHost && createPortal(
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <TabsList variant="line" aria-label="热点排序" className="shrink-0">
              {views.map(([key, name]) => <TabsTrigger key={key} value={key}>{name}</TabsTrigger>)}
            </TabsList>
            {!!data?.updated && <p className="text-xs whitespace-nowrap tabular-nums text-muted-foreground">
              更新于 {time(data.updated)}
            </p>}
          </div>
          <div className="ms-auto flex min-w-0 flex-1 basis-full items-center gap-2 @min-[48rem]/community:max-w-84 @min-[48rem]/community:basis-72">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
              <InputGroupInput ref={input} value={draft} placeholder="搜索关键词" aria-label="搜索热点关键词"
                maxLength={NEWS_SEARCH_LIMIT} onChange={event => changeDraft(event.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !composing && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    const value = event.currentTarget.value
                    if (value.trim() === keyword && page === 1) refresh()
                    else search(value)
                  }
                }} />
              {draft && <InputGroupAddon align="inline-end">
                <InputGroupButton type="button" size="icon-xs" aria-label="清空热点搜索" onClick={() => {
                  setDraft('')
                  setComposing(false)
                  search('')
                  input.current?.focus()
                }}><X aria-hidden /></InputGroupButton>
              </InputGroupAddon>}
            </InputGroup>
            <div className="w-28 shrink-0 sm:w-32">
              <Choice label="按来源筛选" value={source} position="popper"
                options={[['', '全部来源'], ...(data?.sources ?? (source ? [source] : [])).map((x): [string, string] => [x, x])]}
                change={(value) => {
                  setSource(value)
                  if (!composing) search(draft)
                  else setPage(1)
                }} />
            </div>
          </div>
        </>,
        toolbarHost,
      )}
      <TabsContent value={view} className="flex min-w-0 flex-col gap-3">
        {current && error ? <HotTopicsError message={error} onRetry={refresh} /> : !current || !data ? <Loading /> : <>
          {!data.items.length ? (
            <HotTopicsEmpty
              title={keyword ? '没有找到匹配的话题' : view === 'hot' ? '暂无上榜事件' : view === 'selected' ? '暂无精选' : '暂无热点话题'}
              desc={
                keyword ? '试试其他关键词或来源。' : view === 'hot'
                  ? '近 48 小时内暂无符合条件的报道，可切换到「最新」查看更早的内容。'
                  : view === 'latest'
                    ? '暂无符合条件的内容'
                    : '可以切换到「最新」查看全部动态'
              }
            />
          ) : (
            <Frame spacing="sm">
              {data.items.map((item, i) => (
                <FramePanel key={item.id}>
                  <div
                    className={
                      item.media
                        ? 'grid min-w-0 items-center gap-3 @min-[42rem]/community:grid-cols-[minmax(0,1fr)_min(34%,17rem)] @min-[42rem]/community:gap-5'
                        : 'min-w-0'
                    }
                  >
                    <a
                      href={'#hot-topics/event/' + item.id}
                      className="group flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere] only:col-span-full"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {view === 'hot' && <Badge variant="outline">#{i + 1}</Badge>}
                        <span>{item.count === 1 ? item.sources.join(' · ') : item.sources[0]}</span>
                        <span>{time(item.time)}</span>
                        {view === 'hot' && <span>{item.heat > 0 ? item.participants + ' 个独立来源' : '单篇推荐'}</span>}
                        {item.rising && view === 'hot' && (
                          <Badge variant="success-light">
                            <TrendingUp />
                            上升
                          </Badge>
                        )}
                        {item.count > 1 && <span>{item.count} 篇报道</span>}
                      </div>
                      <h2 className="font-semibold tracking-tight transition-colors group-hover:text-primary">
                        {item.title}
                      </h2>
                      <p className="line-clamp-3 text-sm leading-relaxed text-muted-foreground">{item.summary}</p>
                      <TeamValue text={item.reason} />
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{item.topic}</Badge>
                        {item.selected && view !== 'selected' && <Badge variant="outline">精选</Badge>}
                      </div>
                    </a>
                    {item.media && <Gallery key={item.media.version} media={item.media} />}
                  </div>
                </FramePanel>
              ))}
            </Frame>
          )}
          <Paging page={page} size={20} total={data.total} change={setPage} />
        </>}
      </TabsContent>
    </Tabs>
  )
}
