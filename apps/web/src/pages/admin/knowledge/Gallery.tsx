import { useEffect, useRef, useState } from 'react'
import { copyText } from '@/lib/clipboard'
import { toast } from 'sonner'
import { saveKnowledgeDownload } from './memberFiles'
import { Download, Copy, ChevronLeft, ChevronRight, FileText, Images, Maximize, Minus, Plus } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Dialog, DialogTitle, DialogDescription, DialogHeader } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { EmptyState } from '@/components/layout'
import { NameSearch, SortMenu } from './KnowledgeControls'
import { knowledgeRequest, galleryImage, type KnowledgeDocument } from './memberApi'
import { isAccessLostError, knowledgeErrorMessage } from './memberFlow'

type Asset = { id: string; figure?: string; document: string; source: string; caption: string; ocr: string; page?: number; enabled: boolean }
type Page = { total: number; images: Asset[] }

export function Gallery({ path, docs, version, open, lost, back }: {
  path: string; docs: KnowledgeDocument[]; version: number; open: (id: string, page?: number, anchor?: string) => void; lost: () => void; back: () => void
}) {
  const [keyword, search] = useState('')
  const [source, filter] = useState('all')
  const [order, sort] = useState('pageAsc')
  const [enabled, status] = useState('all')
  const more = useRef<HTMLDivElement>(null)
  const fetchMore = useRef<(advance?: boolean) => void>(() => {})
  const [loading, setLoading] = useState(false)
  const [remaining, setRemaining] = useState(false)
  const [data, show] = useState<Page>()
  const originals = useRef(new Map<string, Blob>())
  const [photos, setPhotos] = useState<Record<string, string>>({})
  const [error, fail] = useState('')
  const [retry, refresh] = useState(0)
  const [index, view] = useState(-1)
  const [scale, resize] = useState(1)
  const current = data?.images[index]
  const active = keyword || source !== 'all' || enabled !== 'all'
  const clear = () => { search(''); filter('all'); status('all') }
  const next = (i: number) => { view(i); resize(1) }
  // Refresh on actual parse transitions, not every four-second document poll.
  const parseState = docs.filter(d => source === 'all' || d.id === source)
    .map(d => d.id + ':' + d.status).sort().join('|')
  useEffect(() => {
    const c = new AbortController()
    const urls: string[] = []
    show(undefined)
    setPhotos({})
    view(-1)
    fail('')
    const query = { keyword: keyword.trim(), sort: order.startsWith('page') ? 'page' : 'created',
      order: order === 'asc' || order === 'pageAsc' ? 'asc' : 'desc', document: source === 'all' ? undefined : source,
      enabled: enabled === 'all' ? undefined : enabled === 'yes' }
    const endpoint = path + '/gallery'
    let page = 1
    let loading = false
    let completed = false
    setRemaining(false)
    setLoading(true)
    const rows = new Map<string, Asset>()
    const queue: { row: Asset; page: number }[] = []
    let workers = 0
    async function worker() {
      workers++
      try {
        while (!c.signal.aborted && queue.length) {
          const { row, page } = queue.shift()!
          try {
            const blob = await galleryImage(endpoint, { ...query, page, image: row.id }, c.signal)
            if (c.signal.aborted) return
            const url = URL.createObjectURL(blob)
            urls.push(url)
            const image = new Image()
            image.src = url
            await image.decode()
            if (c.signal.aborted) return
            originals.current.set(row.id, blob)
            setPhotos(old => ({ ...old, [row.id]: url }))
          } catch (e) {
            if (c.signal.aborted) return
            if (isAccessLostError(e)) { c.abort(); lost(); return }
            setPhotos(old => ({ ...old, [row.id]: '' }))
          }
        }
      } finally { workers-- }
    }
    // Keep each image tied to its original authorised page. Changing a filter
    // aborts the whole generation, including all outstanding thumbnail requests.
    async function load(advance = false) {
      if (loading || completed || c.signal.aborted) return
      loading = true
      setLoading(true)
      fail('')
      try {
        const result = await knowledgeRequest<Page>(endpoint, 'POST', { ...query, page }, c.signal)
        if (c.signal.aborted) return
        const before = rows.size
        for (const row of result.images) {
          if (rows.has(row.id)) continue
          rows.set(row.id, row)
          queue.push({ row, page })
        }
        completed = result.images.length === 0 || page * 24 >= result.total
        page++
        setRemaining(!completed)
        show({ total: result.total, images: [...rows.values()] })
        if (advance && rows.size > before) {
          view(i => i === before - 1 ? before : i)
          resize(1)
        }
        while (workers < 3 && queue.length) void worker()
      } catch (e) {
        if (c.signal.aborted) return
        if (isAccessLostError(e)) lost()
        else fail(knowledgeErrorMessage(e, '画廊加载失败'))
      } finally {
        loading = false
        if (!c.signal.aborted) setLoading(false)
      }
    }
    fetchMore.current = load
    const timer = setTimeout(() => void load(), keyword ? 300 : 0)
    return () => { clearTimeout(timer); c.abort(); originals.current.clear(); urls.forEach(url => URL.revokeObjectURL(url)) }
  }, [path, order, source, enabled, keyword, retry, version, parseState, lost])
  useEffect(() => {
    if (loading || error || current || !remaining || !more.current || !window.IntersectionObserver) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) fetchMore.current()
    }, { rootMargin: '300px' })
    observer.observe(more.current)
    return () => observer.disconnect()
  }, [loading, error, current, remaining, data])
  const forward = () => {
    if (data && index + 1 < data.images.length) next(index + 1)
    else if (remaining) fetchMore.current(true)
  }

  const sourceButton = (asset: Asset, explicit = false) => <Button variant="ghost" size="sm" className="min-w-0 max-w-full justify-start"
    title={asset.source} disabled={!docs.some(d => d.id === asset.document && d.status !== 'deleting')}
    onClick={() => { view(-1); open(asset.document, 1, asset.figure) }}><FileText /><span className="truncate">{explicit ? asset.figure ? '定位原图' : '查看原文' : asset.source}</span>
    {asset.page ? <span className="sr-only">第 {asset.page} 页</span> : null}</Button>
  const picture = (asset: Asset, large = false) => photos[asset.id] === undefined
    ? <Skeleton className="aspect-video w-full" />
    : !photos[asset.id] ? <div className="flex aspect-video items-center justify-center">
      <Button variant="outline" size="sm" onClick={() => refresh(n => n + 1)}>图片加载失败，重试</Button>
    </div> : <svg role="img" aria-label={asset.caption || asset.source} viewBox="0 0 480 270"
      className={large ? 'max-w-none' : 'aspect-video w-full bg-muted/30'}
      style={large ? { width: scale * 100 + '%' } : undefined}>
      <image href={photos[asset.id]} width={480} height={270} preserveAspectRatio="xMidYMid meet" />
    </svg>
  return <section className="flex min-w-0 flex-col gap-4" aria-label="文档画廊">
    <div className="flex flex-wrap items-center gap-2 border-b pb-3">
      <div className="me-auto flex items-center gap-2">
        <h2 className="text-sm font-medium">全部图片</h2>
        {data && <span className="text-xs text-muted-foreground tabular-nums">共 {data.total} 张</span>}
      </div>
      <div className="w-full sm:w-60"><NameSearch label="搜索图片描述或文字" value={keyword}
        change={q => { search(q.slice(0, 160)) }} /></div>
      <Select value={source} onValueChange={v => { filter(v) }}>
        <SelectTrigger className="min-w-0 max-w-52" aria-label="图片来源"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">全部来源</SelectItem>
          {docs.filter(d => d.status !== 'deleting').map(d => <SelectItem value={d.id} key={d.id}>{d.name}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={enabled} onValueChange={v => { status(v) }}>
        <SelectTrigger aria-label="图片状态"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">全部状态</SelectItem>
          <SelectItem value="yes">已启用</SelectItem>
          <SelectItem value="no">已停用</SelectItem>
        </SelectContent>
      </Select>
      <SortMenu label="图片排序" value={order} change={v => { sort(v) }} options={{ pageAsc: '文档页码升序', pageDesc: '文档页码降序', desc: '最新优先', asc: '最早优先' }} />
    </div>
    {error && !data ? <EmptyState title={error} action={<Button variant="outline" onClick={() => refresh(n => n + 1)}>重试</Button>} />
      : !data ? <div className="grid gap-4 sm:grid-cols-3">{[1, 2, 3].map(i => <Skeleton key={i} className="aspect-video" />)}</div>
      : !data.images.length ? <EmptyState icon={<Images />} title={active ? '没有匹配的图片' : '暂无图片'}
        desc={active ? '试试其他筛选条件。' : '图片解析完成后会显示在这里。若始终为空，请联系管理员检查知识库的视觉模型。'}
        action={<Button variant="outline" onClick={active ? clear : back}>{active ? '清空筛选' : '查看文档'}</Button>} />
      : <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-3">
        {data.images.map((asset, i) => <Card key={asset.id} size="sm" className="relative min-w-0">
          <div className="relative">
            {picture(asset)}
            {!!asset.page && <div className="pointer-events-none absolute bottom-2 start-2">
              <Badge variant="invert">第 {asset.page} 页</Badge>
            </div>}
          </div>
          <CardContent className="flex min-w-0 flex-col gap-1">
            <p className="line-clamp-2 wrap-anywhere">{asset.caption || asset.ocr || '未生成描述'}</p>
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="relative z-10 min-w-0">{sourceButton(asset)}</div>{photos[asset.id] && <Button size="icon-sm" variant="outline" aria-haspopup="dialog" className="after:absolute after:inset-0"
              aria-label={'预览图片 ' + (i + 1)} onClick={() => next(i)}><Maximize /></Button>}</div>
          </CardContent>
        </Card>)}
      </div>}
    {remaining && <div ref={more} className="flex items-center justify-center gap-2">
      {error && <span role="alert">{error}</span>}
      <Button variant="ghost" size="sm" disabled={loading} onClick={() => fetchMore.current()}>
        {loading ? '加载中…' : error ? '重试' : '加载更多'}
      </Button>
    </div>}
    {current && data && <Dialog open onOpenChange={o => { if (!o) view(-1) }}>
      <DialogContent className="sm:max-w-4xl" onKeyDown={e => {
        if (e.key === 'ArrowLeft' && index > 0) next(index - 1)
        if (e.key === 'ArrowRight') forward()
      }}>
        <DialogHeader>
          <DialogTitle>图片预览 · {index + 1} / {data.total}</DialogTitle>
          <DialogDescription className="truncate">{current.source}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[52dvh] min-w-0 overflow-auto">{picture(current, true)}</div>
        <dl key={current.id} className="grid max-h-36 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 overflow-auto text-sm">
          <dt className="font-medium">图片描述</dt>
          <dd className="whitespace-pre-wrap wrap-anywhere">{current.caption || '暂无描述'}</dd>
          <dt className="font-medium">文字识别</dt>
          <dd className="select-text whitespace-pre-wrap wrap-anywhere">{current.ocr || '暂无识别结果'}</dd>
        </dl>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="outline" size="icon" aria-label="上一张" disabled={!index} onClick={() => next(index - 1)}><ChevronLeft /></Button>
          <Button variant="outline" size="icon" aria-label="缩小图片" disabled={scale <= 0.5} onClick={() => resize(scale - 0.25)}><Minus /></Button>
          <Button variant="ghost" size="sm" onClick={() => resize(1)}>{Math.round(scale * 100)}%</Button>
          <Button variant="outline" size="icon" aria-label="放大图片" disabled={scale >= 3} onClick={() => resize(scale + 0.25)}><Plus /></Button>
          <Button variant="outline" size="icon" aria-label="下一张" disabled={index + 1 === data.images.length && (!remaining || loading)} onClick={forward}><ChevronRight /></Button>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          {sourceButton(current, true)}
          <Button size="sm" variant="outline" disabled={!photos[current.id]} onClick={() => {
            const blob = originals.current.get(current.id)
            if (!blob) return
            const name = current.source.replace(/\.[^.]+$/, '').slice(0, 60)
            saveKnowledgeDownload(blob, name + '-' + current.id.slice(0, 8) + '.' + blob.type.slice(6))
          }}><Download />保存图片</Button>
          {current.ocr && <Button size="sm" variant="outline" onClick={async () => {
            if (await copyText(current.ocr)) toast.success('已复制识别文字')
            else toast.error('复制失败，请选中文字手动复制')
          }}><Copy />复制文字</Button>}
        </div>
      </DialogContent>
    </Dialog>}
  </section>
}
