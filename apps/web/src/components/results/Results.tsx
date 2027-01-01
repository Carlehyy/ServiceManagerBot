import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { ChartColumn, Download, File, FileText, MessageSquareReply, MessagesSquare, Search, Table2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Input } from '@/components/ui/input'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ChartBlock } from '@/components/ai-content/AIContent'
import { TableDialog } from '@/components/ai-content/TableView'
import { serializeTable } from '@/components/ai-content/table'
import { downloadContent } from '@/components/ai-content/actions'
import type { Figure } from './blocks'

const Diagram = lazy(() => import('@/components/ai-content/Diagram').then(m => ({ default:m.Diagram })))
const icons = { 报告:FileText, 文件:File, 图表:ChartColumn, 表格:Table2 }

export type Result = {
  key: string; kind: keyof typeof icons; title: string; detail: string
  figure?: Figure; preview?: () => void; download?: string
  locate: () => void; ask?: () => void
}

export function figureEntry(f: Figure) {
  const detail = f.diagram !== undefined ? '流程图' : f.chart
    ? (f.chart.version === 2 ? f.chart.series.join('、') : '单系列') + ' · ' + f.chart.points.length + ' 个数据点'
    : (f.rows.length-1) + ' 行 · ' + f.rows[0].length + ' 列'
  return { title:f.title, kind:f.kind, detail, figure:f }
}

// Newest page first. Limit each burst of reads even when a conversation has
// hundreds of history segments. No message text or file references are persisted.
export function usePages<T>(initial: string, read: (cursor: string, signal: AbortSignal) => Promise<{ items:T[]; next?:string }>) {
  const load = useEffectEvent(read)
  const [pages, set] = useState<T[]>([])
  const [cursor, more] = useState(initial)
  const [tick, request] = useState(0)
  const [loading, wait] = useState(!!initial)
  const [failed, fail] = useState(false)
  useEffect(() => {
    if (!cursor) return
    const controller = new AbortController()
    const { signal } = controller
    async function next() {
      let key = cursor
      wait(true)
      fail(false)
      for (let i=0; key && i<5; i++) {
        const page = await load(key,signal)
        if (signal.aborted) return
        if (page.next === key) throw Error()
        set(old => [...old,...page.items])
        key = page.next ?? ''
        more(key)
      }
    }
    void next().catch(() => { if (!signal.aborted) fail(true) }).finally(() => { if (!signal.aborted) wait(false) })
    return () => controller.abort()
  },[tick])
  return { pages, loading, failed, more: cursor ? () => request(i => i+1) : undefined }
}

function Shell({ docked, close, children }: { docked?: boolean; close: () => void; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (docked) heading.current?.focus({ preventScroll:true }) },[docked])
  if (docked) return <aside aria-label="会话成果" className="flex min-h-0 min-w-0 flex-col gap-3 border-l pl-3"
    onKeyDown={e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); close() } }}>
    <div className="flex items-center justify-between">
      <h3 ref={heading} tabIndex={-1} className="font-medium">会话成果</h3>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭会话成果" onClick={close}><X /></Button>
    </div>
    {children}
  </aside>
  return <Sheet open onOpenChange={open => { if (!open) close() }}>
    <SheetContent className="min-w-0 gap-3 data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      aria-describedby={undefined} onOpenAutoFocus={e => { e.preventDefault(); heading.current?.focus() }}>
      <SheetHeader><SheetTitle ref={heading} tabIndex={-1}>会话成果</SheetTitle></SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4">{children}</div>
    </SheetContent>
  </Sheet>
}

function Entry({ item }: { item: Result }) {
  const [expanded, expand] = useState(false)
  const { title, figure, kind, detail, preview, download } = item
  const Icon = icons[kind]
  return <li className="flex min-w-0 flex-col gap-2 py-3">
    <div className="flex min-w-0 items-start gap-2">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="font-medium wrap-anywhere">{title}</span>
        <span className="text-xs text-muted-foreground wrap-anywhere">{detail}</span>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-1">
      {preview && <Button type="button" size="sm" variant="outline" onClick={preview}>预览</Button>}
      {figure?.kind === '表格' && <TableDialog rows={figure.rows} label="查看表格" />}
      {figure?.kind === '图表' && <Button type="button" size="sm" variant="outline" aria-expanded={expanded}
        onClick={() => expand(!expanded)}>{expanded ? '收起' : '查看图表'}</Button>}
      <Button type="button" size="sm" variant="ghost" onClick={item.locate}><MessagesSquare />原消息</Button>
      {item.ask && <Button type="button" size="sm" variant="ghost" onClick={item.ask}><MessageSquareReply />追问</Button>}
      {download && <Button variant="ghost" size="icon-sm" asChild>
        <a href={download} download={title} aria-label={'下载 ' + title} title="下载"><Download /></a>
      </Button>}
      {!!figure?.rows.length && <Button type="button" size="icon-sm" variant="ghost" title="下载 CSV" aria-label={'下载 CSV ' + title}
        onClick={() => downloadContent(serializeTable(figure.rows,'csv'), kind + '.csv','text/csv')}><Download /></Button>}
    </div>
    {expanded && figure && <Suspense fallback={<Skeleton className="min-h-24" aria-label="加载图表" />}>
      {figure.chart ? <ChartBlock spec={figure.chart} source={figure.source!} fallback={<p>无法显示图表，请查看原消息。</p>} /> : <Diagram source={figure.diagram!} />}
    </Suspense>}
  </li>
}

export default function Results({ items, docked, close, loading, failed, more, warning }: {
  items: Result[]; docked?: boolean; close: () => void
  loading?: boolean; failed?: boolean; more?: () => void; warning?: ReactNode
}) {
  const [term, search] = useState('')
  const [kind, select] = useState('全部')
  const [limit, show] = useState(30)
  const found = items.filter(item => (kind === '全部' || kind === item.kind)
    && item.title.toLowerCase().includes(term.trim().toLowerCase()))
  return <Shell docked={docked} close={close}>
    <div className="relative">
      <Search aria-hidden className="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input type="search" className="pl-8" aria-label="搜索成果名称" placeholder="搜索成果名称" value={term}
        onChange={e => { show(30); search(e.target.value) }} />
    </div>
    <Tabs value={kind} onValueChange={v => { show(30); select(v) }} className="min-w-0 shrink-0 overflow-x-auto">
      <TabsList className="min-w-full" aria-label="成果类型">{['全部',...Object.keys(icons)].map(k =>
        <TabsTrigger key={k} value={k}>{k}</TabsTrigger>)}</TabsList>
    </Tabs>
    <div className="flex min-h-0 flex-col gap-2 text-sm">
      {warning}
      {failed && <Alert variant="destructive"><AlertDescription>部分成果加载失败。
        <Button type="button" variant="outline" size="sm" onClick={more}>重试</Button>
      </AlertDescription></Alert>}
      <div className="min-h-0 overflow-y-auto overscroll-contain p-1">
        {!!found.length && <>
          <p role="status" className="text-xs text-muted-foreground">{more ? '已找到 ' : '共 '}{found.length} 项</p>
          <ul className="divide-y">{found.slice(0,limit).map(item => <Entry key={item.key} item={item} />)}</ul>
          {limit < found.length && <Button type="button" variant="outline" size="sm" onClick={() => show(limit+30)}>显示更多</Button>}
        </>}
        {loading && <Frame spacing="sm"><FramePanel role="status" aria-label="加载会话成果" className="flex flex-col gap-2">
          <Skeleton className="h-5 w-2/3" /><Skeleton className="h-4 w-1/3" />
        </FramePanel></Frame>}
        {!found.length && !loading && !failed && !warning && <Empty>
          <EmptyHeader><EmptyTitle>{items.length ? '没有匹配的成果' : '暂无成果'}</EmptyTitle>
            <EmptyDescription>{items.length ? '可以换个名称或类型' : '这里会显示本次会话中的报告、文件、图表和表格'}</EmptyDescription>
          </EmptyHeader>
          {items.length ? <Button type="button" variant="outline" onClick={() => { search(''); select('全部') }}>清除筛选</Button>
            : <Button type="button" variant="outline" onClick={close}>返回对话</Button>}
        </Empty>}
        {!loading && !failed && more && <Button type="button" variant="outline" onClick={more}>加载更早成果</Button>}
      </div>
    </div>
  </Shell>
}
