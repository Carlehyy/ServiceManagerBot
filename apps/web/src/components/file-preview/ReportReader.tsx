import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpToLine, ChevronDown, ChevronUp, ListTree } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { DocumentText } from './DocumentText'
import { ReportSources } from './ReportSources'
import type { Evidence, EvidenceAccess } from './reportEvidence'
import { matchRange, reportMatches } from './reportSearch'

export type ReadingPosition = { heading?: string; offset?: number }
type Heading = { title: string; depth: number; key: string; node: HTMLElement }

function outline(root: HTMLElement): Heading[] {
  const seen = new Map<string, number>()
  return Array.from(root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')).flatMap(node => {
    const title = node.textContent.trim()
    if (!title) return []
    const count = (seen.get(title) ?? 0) + 1
    seen.set(title, count)
    return [{ title, depth: Number(node.tagName[1]), key: count + '/' + title, node }]
  })
}

export default function ReportReader({ name, text, full, position, url, access, source, refresh }: {
  name: string; text: string; full: boolean; position: ReadingPosition; url: string
  access?: EvidenceAccess; source?: Evidence; refresh: () => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const article = useRef<HTMLElement>(null)
  const [contents, setContents] = useState<Heading[]>([])
  const [open, setOpen] = useState(false)
  const [current, setCurrent] = useState('')
  const [progress, setProgress] = useState(0)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<ReturnType<typeof reportMatches>>([])
  const [index, setIndex] = useState(0)

  useLayoutEffect(() => {
    const view = viewport.current!
    const body = article.current!
    const headings = outline(body)
    setContents(headings)
    // Use layout coordinates. Dialog scale during entry changes screen coordinates.
    const relative = (node: HTMLElement) => node.offsetTop - view.scrollTop
    const saved = headings.find(h => h.key === position.heading)
    if (saved) view.scrollTop += relative(saved.node) + (position.offset ?? 0)
    else if (!position.heading) view.scrollTop = position.offset ?? 0
    const update = () => {
      const max = view.scrollHeight - view.clientHeight
      const bottom = max > 0 && view.scrollTop >= max - 1
      setProgress(max <= 0 || bottom ? 100 : Math.round(view.scrollTop / max * 100))
      let lo = 0, hi = headings.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (bottom || relative(headings[mid].node) <= 24) lo = mid + 1
        else hi = mid
      }
      const heading = headings[Math.max(0, lo - 1)]
      setCurrent(heading?.key ?? '')
      position.heading = heading?.key
      position.offset = heading ? -relative(heading.node) : view.scrollTop
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(body)
    observer.observe(view)
    view.addEventListener('scroll', update, { passive: true })
    return () => { observer.disconnect(); view.removeEventListener('scroll', update) }
  }, [position, text])

  useEffect(() => {
    const body = article.current!
    if (!query.trim()) { setMatches([]); return }
    const find = () => {
      const found = reportMatches(body, query)
      setMatches(found)
      setIndex(i => i < found.length ? i : 0)
    }
    find()
    // Deferred code and formula renderers may replace placeholder nodes.
    const changes = new MutationObserver(records => {
      if (records.some(r => !(r.target instanceof Element && r.target.closest('svg,[data-slot=chart],button')))) find()
    })
    changes.observe(body, { childList: true, subtree: true, characterData: true })
    return () => changes.disconnect()
  }, [query, text])

  useLayoutEffect(() => {
    const match = matches[index]
    if (!match || !match.start.node.isConnected || !match.end.node.isConnected ||
      match.start.offset > match.start.node.length || match.end.offset > match.end.node.length) return
    const view = viewport.current!
    const range = matchRange(match)
    view.scrollTop += range.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientHeight / 3
    if (typeof Highlight !== 'undefined' && CSS.highlights) {
      const highlight = new Highlight(range)
      CSS.highlights.set('report-match', highlight)
      return () => { if (CSS.highlights.get('report-match') === highlight) CSS.highlights.delete('report-match') }
    }
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return () => { if (selection?.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges() }
  }, [matches, index])

  const change = (delta: number) => {
    if (matches.length) setIndex(i => (i + delta + matches.length) % matches.length)
  }
  const toc = <nav aria-label="报告目录" className="flex min-h-0 flex-col gap-1 overflow-auto p-2">
    {contents.map(h => <div key={h.key} className={h.depth === 1 ? '' : h.depth === 2 ? 'pl-3' : 'pl-6'}>
      <Button type="button" size="sm" variant={current === h.key ? 'secondary' : 'ghost'}
        aria-current={current === h.key ? 'location' : undefined} title={h.title} className="w-full justify-start"
        onClick={() => {
          const view = viewport.current!
          view.scrollTop = h.node.offsetTop - 16
          position.heading = h.key
          position.offset = view.scrollTop - h.node.offsetTop
          setOpen(false)
        }}>
        <span className="truncate">{h.title}</span>
      </Button>
    </div>)}
  </nav>
  const searching = !!query.trim()
  return <div className="flex min-h-0 min-w-0 flex-col gap-2">
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {!!contents.length && <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className={full ? 'lg:hidden' : undefined}><ListTree />目录</Button>
        </SheetTrigger>
        <SheetContent side="left">
          <SheetHeader><SheetTitle>报告目录</SheetTitle><SheetDescription className="sr-only">选择章节跳转到正文</SheetDescription></SheetHeader>
          {toc}
        </SheetContent>
      </Sheet>}
      <div className="min-w-28 flex-1">
        <Input type="search" aria-label="搜索报告正文" placeholder="搜索正文" value={query} maxLength={256}
          onChange={e => { setQuery(e.target.value); setIndex(0) }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') { e.preventDefault(); change(e.shiftKey ? -1 : 1) }
            if (e.key === 'Escape' && query) { e.preventDefault(); setQuery('') }
          }} />
      </div>
      {searching && <div className="flex items-center gap-1">
        <span role="status" className="text-xs tabular-nums">{matches.length ? (index + 1) + ' / ' + matches.length : '无匹配'}</span>
        <Button type="button" variant="ghost" size="icon-sm" disabled={!matches.length} aria-label="上一处" onClick={() => change(-1)}><ChevronUp /></Button>
        <Button type="button" variant="ghost" size="icon-sm" disabled={!matches.length} aria-label="下一处" onClick={() => change(1)}><ChevronDown /></Button>
      </div>}
      {access && <ReportSources source={source} access={access} url={url} refresh={refresh} />}
      <span className="text-xs tabular-nums text-muted-foreground">{progress}%</span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="回到顶部"
        onClick={() => { viewport.current!.scrollTop = 0 }}><ArrowUpToLine /></Button>
    </div>
    <Progress aria-label="阅读进度" value={progress} />
    <div className="flex min-h-0 flex-1 gap-3">
      {full && !!contents.length && <div className="hidden w-60 shrink-0 flex-col gap-2 lg:flex">
        <h3 className="font-medium">报告目录</h3>{toc}
      </div>}
      <div ref={viewport} role="region" aria-label="报告正文" tabIndex={0} className="relative min-w-0 flex-1 overflow-auto rounded-lg bg-muted/30 p-2">
        <article ref={article} className="mx-auto min-h-full max-w-3xl rounded-lg bg-background p-4 leading-relaxed sm:p-6">
          <DocumentText name={name} text={text} question={source?.question} />
        </article>
      </div>
    </div>
  </div>
}
