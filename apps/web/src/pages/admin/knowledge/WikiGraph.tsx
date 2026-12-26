import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { FileText, BookOpen, CircleDot, Expand, Focus, MoveRight, Shrink, Maximize, Minus, Network, Plus, X } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { EmptyState } from '@/components/layout'
import { knowledgeRequest, type KnowledgeDocument } from './memberApi'
import { knowledgeErrorMessage, isAccessLostError } from './memberFlow'
import { NameSearch } from './KnowledgeControls'
import { linkPath, edgeEnd, graphLayout, outline, labelPositions, placeNodes, wikiType, type GraphData } from './graphFlow'

const home = { zoom: 1, x: 0, y: 0 }

function Evidence({ path, slug, docs, open, lost }: {
  path: string; slug: string; docs: KnowledgeDocument[]; open: (id: string) => void; lost: () => void
}) {
  const [sources, show] = useState<string[]>()
  const [error, fail] = useState(false)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    fail(false)
    const timer = setTimeout(() => {
      void knowledgeRequest<{ pages: { sources: string[] }[] }>(path + '/wiki', 'POST', { page: 1, slug }, c.signal)
        .then(result => { if (!c.signal.aborted) show(result.pages[0]?.sources ?? []) })
        .catch(e => {
          if (c.signal.aborted) return
          if (isAccessLostError(e)) lost()
          else fail(true)
        })
    }, 250)
    return () => { clearTimeout(timer); c.abort() }
  }, [path, slug, lost, retry])
  if (error) return <Button size="sm" variant="outline" onClick={() => refresh(n => n + 1)}>来源加载失败，重试</Button>
  if (!sources) return <Skeleton className="h-8" />
  const files = docs.filter(d => d.status !== 'deleting' && sources.includes(d.id))
  return <div className="flex min-w-0 flex-col gap-1 border-y py-3">
    <h3 className="font-medium">来源文档 · {files.length}</h3>
    {!files.length && <p className="text-xs text-muted-foreground">该页面暂无可查看的原文</p>}
    <div className="flex max-h-36 flex-col overflow-auto">
      {files.map(d => <Button key={d.id} size="sm" variant="ghost" className="shrink-0 justify-start" title={d.name}
        onClick={async () => {
          if (document.fullscreenElement) await document.exitFullscreen()
          open(d.id)
        }}><FileText /><span className="truncate">{d.name}</span></Button>)}
    </div>
  </div>
}

export function WikiGraph({ path, version, lost, read, initial, back, docs, open }: {
  docs: KnowledgeDocument[]; open: (id: string) => void
  path: string; version: number; lost: () => void; read: (slug: string) => void; initial: string; back: () => void
}) {
  const [center, focus] = useState(initial)
  const [depth, layers] = useState(1)
  const [data, load] = useState<GraphData>()
  const [selected, select] = useState(initial)
  const [origin, startAt] = useState('')
  const [query, search] = useState('')
  const [type, filter] = useState('')
  const [view, setView] = useState(home)
  const [error, fail] = useState('')
  const [retry, refresh] = useState(0)
  const [viewport, measure] = useState({ width: 800, height: 540 })
  const arrow = useId()
  const [pending, queued] = useState(0)
  const [detail, reveal] = useState(3)
  const [hideLoose, hide] = useState(false)
  const [moved, position] = useState(new Map<string, { x: number; y: number }>())
  const moving = useRef<{ slug: string; x: number; y: number; cx: number; cy: number } | null>(null)
  const dragged = useRef(false)
  const [directed, setDirected] = useState(true)
  const [wide, setWide] = useState(false)
  const [canExpand, allowExpand] = useState(false)
  const graph = useRef<HTMLElement>(null)
  useEffect(() => {
    allowExpand(document.fullscreenEnabled)
    const sync = () => setWide(!!graph.current && document.fullscreenElement === graph.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  const canvas = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const svg = canvas.current
    if (!svg) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width && entry.contentRect.height) measure(entry.contentRect)
    })
    observer.observe(svg)
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) return
      event.preventDefault()
      const matrix = svg.getScreenCTM()
      if (!matrix) return
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
      const box = svg.viewBox.baseVal
      const dx = point.x - box.x - box.width / 2
      const dy = point.y - box.y - box.height / 2
      setView(old => {
        const zoom = Math.min(12, Math.max(0.5, old.zoom * (event.deltaY < 0 ? 1.12 : 0.89)))
        return { zoom, x: old.x + dx * (1 - old.zoom / zoom), y: old.y + dy * (1 - old.zoom / zoom) }
      })
    }
    svg.addEventListener('wheel', wheel, { passive: false })
    return () => { observer.disconnect(); svg.removeEventListener('wheel', wheel) }
  }, [data])
  const drag = useRef<{ x: number; y: number; start: typeof home } | null>(null)
  useEffect(() => {
    const c = new AbortController()
    fail('')
    position(new Map())
    load(undefined)
    setView(home)
    filter('')
    search('')
    select(center)
    void knowledgeRequest<{ pending: number }>(path + '/wiki/manage', 'POST', { action: 'stats' }, c.signal)
      .then(r => { if (!c.signal.aborted) queued(r.pending) })
      .catch(e => { if (!c.signal.aborted && isAccessLostError(e)) lost() })
    void knowledgeRequest<GraphData>(path + '/graph', 'POST', { center, depth }, c.signal)
      .then(result => { if (!c.signal.aborted) load(result) })
      .catch(e => {
        if (c.signal.aborted) return
        if (isAccessLostError(e)) lost()
        else fail(knowledgeErrorMessage(e, '图谱加载失败'))
      })
    return () => c.abort()
  }, [path, version, retry, center, depth, lost])
  useEffect(() => {
    if (!pending || error || !data) return
    const timer = setInterval(() => {
      if (!document.hidden && !drag.current && !moving.current && !selected && !query && !type && view === home)
        refresh(n => n + 1)
    }, 25000)
    return () => clearInterval(timer)
  }, [pending, data, error, selected, query, type, view])
  const portrait = viewport.width < viewport.height
  const base = useMemo(() => data && graphLayout(data, type, center, portrait, query ? 3 : detail, !query && hideLoose),
    [data, type, center, portrait, detail, hideLoose, !!query])
  const layout = useMemo(() => base && placeNodes(base, moved), [base, moved])
  useEffect(() => { position(new Map()) }, [base])
  const reset = () => { startAt(''); reveal(3); hide(false); position(new Map()); filter(''); search(''); setView(home); select(''); focus('') }
  if (error) return <EmptyState title={error} action={<Button variant="outline" onClick={() => refresh(n => n + 1)}>重试</Button>} />
  if (!data || !layout) return <Skeleton className="h-96 w-full" />
  if (!data.nodes.length) return <EmptyState icon={<Network />} title={center ? '暂无关联页面' : '暂无 Wiki 图谱'}
    desc="Wiki 发布页面后，这里会显示页面和链接。" action={<Button variant="outline" onClick={center ? reset : back}>{center ? '返回全图' : '查看文档'}</Button>} />
  const current = layout.nodes.find(n => n.slug === selected)
  const from = layout.nodes.find(n => n.slug === origin)
  const tracing = from && current && from !== current && !query
  const route = tracing ? linkPath(layout.edges, from.slug, current.slug) : []
  const steps = new Map(route.map((slug, i) => [slug, i]))
  const neighbors = new Set(layout.edges.flatMap(({ a, b }) => a === current ? [b] : b === current ? [a] : []))
  const matches = layout.nodes.filter(n => n.title.toLowerCase().includes(query.trim().toLowerCase()))
  const unit = Math.max(layout.width / viewport.width, layout.height / viewport.height) / view.zoom
  const width = viewport.width * unit, height = viewport.height * unit
  const labelScale = Math.min(2.4, unit)
  const labelLength = Math.min(14, Math.max(4, Math.floor(11 / labelScale)))
  const priority = new Set(query ? matches.map(n => n.slug) : [selected, ...route])
  const labels = labelPositions(layout.nodes.filter(n => priority.has(n.slug) || neighbors.has(n)
    || layout.nodes.length <= 12 || unit < 2.25 || n.count > 6), labelScale, labelLength, priority)
  const zoom = (factor: number) => setView(old => ({ ...old, zoom: Math.min(12, Math.max(0.5, old.zoom * factor)) }))
  const jump = (node: typeof layout.nodes[number]) => {
    reveal(3)
    hide(false)
    select(node.slug)
    setView({ zoom: Math.max(view.zoom, layout.width / 640), x: node.x - layout.x, y: node.y - layout.y })
  }
  return <section ref={graph} className="@container/graph flex min-w-0 flex-col gap-3 fullscreen:overflow-auto fullscreen:bg-background fullscreen:p-4" aria-label="Wiki 关系图谱">
    <div className="grid min-w-0 items-start gap-3 @4xl/graph:grid-cols-[minmax(0,1fr)_15rem]">
      <div className="w-full sm:w-64"><NameSearch label="搜索图谱节点" value={query} change={search} /></div>
      <Card size="sm" className="min-w-0 @4xl/graph:row-span-2">
        <CardContent className="flex flex-wrap items-center gap-1 @4xl/graph:flex-col @4xl/graph:items-stretch">
          {center && <div className="flex flex-wrap gap-1">
            <Button variant={!center && !type ? 'secondary' : 'ghost'} size="sm" onClick={reset}>全图</Button>
            {center && [1, 2, 3].map(i => <Button key={i} variant={depth === i ? 'secondary' : 'ghost'} size="sm" onClick={() => layers(i)}>{i} 层</Button>)}
          </div>}
          {[...new Set(data.nodes.map(n => n.type))].map(t => <Button key={t} size="sm" className="justify-start" aria-pressed={type === t}
            variant={type === t ? 'secondary' : 'ghost'} onClick={() => { filter(t === type ? '' : t); setView(home); select('') }}>
            <span data-swatch={wikiType(t)[1]} className="size-2 rounded-full bg-current" />{wikiType(t)[0]}
          </Button>)}
          <div className="my-1 hidden border-t @4xl/graph:block" />
          <Button size="sm" className="justify-start" variant="ghost" aria-pressed={directed} onClick={() => setDirected(value => !value)}>
            <MoveRight />{directed ? '隐藏箭头' : '显示箭头'}
          </Button>
          <Button variant="ghost" size="sm" className="justify-start" aria-pressed={hideLoose}
            onClick={() => { hide(!hideLoose); setView(home) }}><CircleDot />{hideLoose ? '显示孤立节点' : '隐藏孤立节点'}</Button>
          <Button variant="ghost" size="sm" className="justify-start" onClick={() => { position(new Map()); setView(home) }}><Maximize />适应屏幕</Button>
          {canExpand && (
            <Button variant="ghost" size="sm" className="justify-start" onClick={() => {
              const action = wide ? document.exitFullscreen() : graph.current?.requestFullscreen()
              void action?.catch(() => setWide(false))
            }}>{wide ? <Shrink /> : <Expand />}{wide ? '退出全屏' : '全屏预览'}</Button>
          )}
          <div className="my-1 hidden border-t @4xl/graph:block" />
          {!center && <span className="hidden text-xs font-medium @4xl/graph:block">展开范围</span>}
          {!center && <div className="flex flex-wrap gap-1" role="group" aria-label="图谱细节">
            {['概览', '1 层', '2 层', '全部'].map((name, i) => <Button key={name} size="sm"
              aria-pressed={detail === i} variant={detail === i ? 'secondary' : 'ghost'}
              onClick={() => { reveal(i); select(''); search(''); setView(home) }}>{name}</Button>)}
          </div>}
          <span className="text-xs text-muted-foreground tabular-nums">{layout.nodes.length}{data.truncated && ' / ' + data.total} 个节点 · {layout.edges.length} 条关系</span>
          {!!pending && <span className="text-xs text-muted-foreground">Wiki 队列中 {pending} 个任务</span>}
        </CardContent>
      </Card>
      <div className="flex min-w-0 flex-col md:flex-row">
        <div className="relative min-w-0 flex-1 overflow-hidden">
          {!layout.nodes.length && <div className="absolute inset-0 flex items-center justify-center">
            <Button variant="outline" size="sm" onClick={reset}>显示全部节点</Button>
          </div>}
          <svg ref={canvas} role="group" aria-label="页面链接" className={wide ? 'block h-[82dvh] w-full touch-none select-none' : 'block h-[50dvh] min-h-72 w-full touch-none select-none md:h-[68dvh]'}
            viewBox={[layout.x + view.x - width / 2, layout.y + view.y - height / 2, width, height].join(' ')}
            onPointerDown={e => {
              if (e.target !== e.currentTarget) return
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = { x: e.clientX, y: e.clientY, start: view }
            }}
            onPointerMove={e => {
              const node = moving.current
              if (node) {
                const dx = e.clientX - node.cx, dy = e.clientY - node.cy
                if (Math.hypot(dx, dy) < 4 && !dragged.current) return
                dragged.current = true
                const scale = e.currentTarget.getScreenCTM()?.a || 1
                position(old => new Map(old).set(node.slug, { x: node.x + dx / scale, y: node.y + dy / scale }))
                return
              }
              const d = drag.current
              if (!d) return
              const scale = e.currentTarget.getScreenCTM()?.a || 1
              setView({ zoom: d.start.zoom, x: d.start.x + (d.x - e.clientX) / scale, y: d.start.y + (d.y - e.clientY) / scale })
            }}
            onLostPointerCapture={() => { drag.current = null; moving.current = null }}>
            <defs>
              <marker id={arrow} markerWidth={8 * labelScale} markerHeight={8 * labelScale} markerUnits="userSpaceOnUse"
                viewBox="0 0 8 8" refX={8} refY={4} orient="auto">
                <path d="M0 0L8 4L0 8Z" className="fill-muted-foreground" />
              </marker>
            </defs>
            <g pointerEvents="none">
              {layout.clusters.map((group, i) => <polygon key={i} points={outline(group)}
                strokeWidth={72 * labelScale} strokeLinejoin="round" strokeLinecap="round"
                className="fill-muted stroke-muted" opacity={0.55} />)}
              {layout.edges.map(({ a, b }, i) => {
                const linked = steps.has(a.slug) && steps.has(b.slug) && Math.abs(steps.get(a.slug)! - steps.get(b.slug)!) === 1
                const highlight = route.length ? linked : a === current || b === current
                const end = directed ? edgeEnd(a, b, labelScale) : b
                return <line key={i} x1={a.x} y1={a.y} x2={end.x} y2={end.y}
                  markerEnd={directed ? 'url(#' + arrow + ')' : undefined}
                  className={highlight ? 'stroke-primary' : 'stroke-muted-foreground/40'}
                  strokeWidth={highlight ? 2 : 1} vectorEffect="non-scaling-stroke" />
              })}
            </g>
            {layout.nodes.map(n => {
              const title = unit > 1.3 ? n.title.replace(/\.(md|txt|pdf|docx)$/i, '') : n.title
              const active = steps.has(n.slug) || n === current || (query && matches.includes(n))
              return <g key={n.slug} tabIndex={0} role="button" aria-label={n.title} aria-pressed={n === current}
                className="cursor-pointer" transform={`translate(${n.x} ${n.y}) scale(${labelScale})`} onPointerDown={e => {
                  e.currentTarget.setPointerCapture(e.pointerId)
                  dragged.current = false
                  moving.current = { slug: n.slug, x: n.x, y: n.y, cx: e.clientX, cy: e.clientY }
                }}
                onClick={() => { if (!dragged.current) { search(''); select(n.slug) } }}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); search(''); select(n.slug) } }}>
                <title>{n.title}</title>
                <rect x={-38} y={-22} width={76} height={65} fill="transparent" />
                {active && <circle r={n.r + 6} className="fill-accent stroke-primary" />}
                <circle r={n.r} data-swatch={wikiType(n.type)[1]} className="fill-current" opacity={active || neighbors.has(n) || (!current && !query) ? 1 : 0.35} />
                {labels.has(n.slug) && <text textAnchor="middle" y={labels.get(n.slug)}
                  className="fill-foreground stroke-background text-sm" paintOrder="stroke" strokeWidth={4}>{title.length > labelLength ? title.slice(0, labelLength - 1) + '…' : title}</text>}
              </g>
            })}
          </svg>
          <div className="flex items-center justify-end gap-1 p-2 md:absolute md:end-3 md:bottom-3 md:p-0">
            <Button variant="outline" size="icon" aria-label="缩小图谱" onClick={() => zoom(0.8)}><Minus /></Button>
            <Button variant="outline" size="icon" aria-label="放大图谱" onClick={() => zoom(1.25)}><Plus /></Button>
            <Button variant="outline" size="icon" aria-label="适应画布" onClick={() => { position(new Map()); setView(home) }}><Maximize /></Button>
          </div>
        </div>
        {(query || current) && <aside className="flex min-w-0 flex-col gap-3 pt-3 md:w-60 md:border-s md:ps-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium wrap-anywhere">{query ? '搜索结果 · ' + matches.length : current?.title}</h3>
            <Button variant="ghost" size="icon-sm" aria-label="关闭节点详情" onClick={() => { startAt(''); search(''); select('') }}><X /></Button>
          </div>
          {from && <div className="flex flex-col gap-1 border-b pb-3">
            <div className="flex items-center justify-between gap-1">
              <span className="truncate text-sm" title={from.title}>起点 · {from.title}</span>
              <Button size="xs" variant="ghost" onClick={() => startAt('')}>结束查找</Button>
            </div>
            <p role="status" className="text-xs text-muted-foreground">{!tracing ? '搜索或选择另一个节点，查找两页之间的链接。'
              : route.length ? '最短路径 · ' + (route.length - 1) + ' 条链接（含反向引用）' : '当前视图没有连接路径，试试全图。'}</p>
            {route.length > 0 && <ol className="max-h-40 overflow-auto">
              {route.map((slug, i) => <li key={slug}><Button size="sm" variant="ghost" className="w-full justify-start"
                onClick={() => read(slug)}>{i + 1}. <span className="truncate">{layout.nodes.find(n => n.slug === slug)?.title}</span></Button></li>)}
            </ol>}
          </div>}
          {current && !query && <>
            {!from && <Button size="sm" variant="outline" onClick={() => startAt(current.slug)}><Network />查找关联路径</Button>}
            <span className="text-xs text-muted-foreground">{wikiType(current.type)[0]} · {current.count} 条链接</span>
            <Button size="sm" onClick={() => read(current.slug)}><BookOpen />打开 Wiki 页面</Button>
            <Button size="sm" variant="outline" onClick={() => focus(current.slug)}><Focus />以此为中心</Button>
            <Evidence key={current.slug + version} path={path} docs={docs} slug={current.slug} open={open} lost={lost} />
            <h3 className="font-medium">关联页面 · {neighbors.size}</h3>
          </>}
          <div className="flex max-h-64 flex-col gap-1 overflow-auto">
            {(query ? matches : [...neighbors]).map(n => <Button key={n.slug} size="sm" variant="ghost" className="justify-start"
              onClick={() => { search(''); jump(n) }}><span className="truncate">{n.title}</span></Button>)}
          </div>
        </aside>}
      </div>
    </div>
  </section>
}
