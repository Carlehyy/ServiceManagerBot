import { Badge } from '@/components/reui/badge'
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, Download, Maximize2, Minimize2, Minus, Plus, X } from 'lucide-react'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useDownload } from '@/components/office/useDownload'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { workspaceRead } from './workspaceRead'
import { loadRenderer, usesPdf } from './pdfRenderer'
import { sourceSummary, type Evidence, type EvidenceAccess } from './reportEvidence'
import type { ReadingPosition } from './ReportReader'

const ReportReader = lazy(() => import('./ReportReader'))
const DocumentText = lazy(() => import('./DocumentText').then(m => ({ default: m.DocumentText })))

function ReportExport({ name, text, source, loading, version }: {
  name: string; text: string; source?: Evidence; loading: boolean; version?: number
}) {
  const { busy, save } = useDownload()
  const title = name.replace(/\.(md|markdown)$/i, '')
  const evidence = { version, question: source?.question, summary: sourceSummary(source ?? {}) }
  const office = (format: 'docx' | 'xlsx') => save(title + (version ? '-第' + version + '版' : '') + '.' + format, async () =>
    (await import('@/components/office/documents')).reportOffice(format, title, text, evidence))
  return <>
    <Button type="button" size="sm" variant="outline" disabled={busy || loading}
      onClick={() => save(title + '.pdf', async () =>
        (await import('@/pages/admin/digital-employee/employeePdf')).reportPdf(title, text, evidence))}>
      导出 PDF
    </Button>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline" disabled={busy || loading}>
          <Download data-icon="inline-start" />导出 Office
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onSelect={() => void office('docx')}>Word 文档</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void office('xlsx')}>Excel 数据表</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </>
}

type Content = { image: string; width: number; height: number } | { text: string } | { pdf: PDFDocumentProxy }

export type PreviewProps = {
  path: string; url: string; previewUrl?: string; close: () => void
  evidence?: EvidenceAccess
  previousUrl?: string
  initialPage?: number
  docked?: boolean
  versions?: { id: string; version: number }[]
  selected?: string
  choose?: (id: string) => void
}

// The parent keys this shell by series. Only reading position and full screen
// are shared across versions. A new edition always gets a fresh request scope.
export function FilePreview(props: PreviewProps) {
  const [full, setFull] = useState(false)
  const [position] = useState<ReadingPosition>({})
  return <Edition key={props.selected ?? props.url} {...props} full={full} toggle={() => setFull(!full)} position={position} />
}

function Edition({ path, url, close, previewUrl, docked, versions, selected, choose, initialPage, previousUrl,
  evidence, full, toggle, position }: PreviewProps & { full: boolean; toggle: () => void; position: ReadingPosition }) {
  const [compare, setCompare] = useState(false)
  const [retry, setRetry] = useState(0)
  const [content, setContent] = useState<Content>()
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [stage, setStage] = useState('正在读取文件…')
  const [zoom, setZoom] = useState(1)
  const [page, setPage] = useState(1)
  const name = path.split('/').at(-1)!
  const report = !!selected && /\.(md|markdown)$/i.test(name)
  const [source, setSource] = useState<Evidence>()
  const [refresh, reload] = useState(0)
  const readSource = useEffectEvent((signal: AbortSignal) => evidence!.load(signal))
  const withSource = report && !!evidence
  useEffect(() => {
    if (!withSource) return
    const controller = new AbortController()
    const { signal } = controller
    const timeout = window.setTimeout(() => { controller.abort(); setSource({ unavailable: true }) }, 10000)
    void readSource(signal).then(data => {
      if (!signal.aborted) setSource(data)
    }).catch(() => {
      if (!signal.aborted) setSource({ unavailable: true })
    }).finally(() => clearTimeout(timeout))
    return () => { clearTimeout(timeout); controller.abort() }
  }, [withSource, refresh])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let image: string | undefined
    let destroy: (() => Promise<void>) | undefined
    setWaiting(false)
    setError('')
    setContent(undefined)
    setZoom(1)
    setPage(1)
    async function load(): Promise<Content> {
      setStage(usesPdf(name) && !/\.pdf$/i.test(name) ? '正在读取并转换文档…' : '正在读取文件…')
      if (usesPdf(name)) void loadRenderer().catch(() => {})
      const response = await workspaceRead(previewUrl ?? url + '&preview=1', signal, message => {
        setWaiting(true)
        setStage(message)
      })
      signal.throwIfAborted()
      setWaiting(false)
      const type = response.headers.get('content-type')
      if (type?.startsWith('text/plain')) return { text: await response.text() }
      if (type?.startsWith('image/')) {
        const blob = await response.blob()
        signal.throwIfAborted()
        image = URL.createObjectURL(blob)
        const bitmap = new Image()
        bitmap.src = image
        try { await bitmap.decode() } catch { throw Error('无法显示图片') }
        return { image, width: bitmap.naturalWidth, height: bitmap.naturalHeight }
      }
      if (type !== 'application/pdf') throw Error('无法识别文件格式')
      setStage('正在加载预览组件…')
      const [pdf, data] = await Promise.all([
        loadRenderer().catch(() => { throw Error('预览组件加载失败，请刷新页面后重试') }),
        response.arrayBuffer(),
      ])
      signal.throwIfAborted()
      setStage('正在打开文档…')
      const task = pdf.getDocument({ data, useSystemFonts: true })
      destroy = () => task.destroy()
      task.onPassword = () => {
        if (!signal.aborted) setError('加密文档请下载后查看')
        void task.destroy()
      }
      try { return { pdf: await task.promise } }
      catch { throw Error('无法打开 PDF，请检查文件是否损坏或加密') }
    }
    void load().then(result => { if (!signal.aborted) {
        if (initialPage && 'pdf' in result) setPage(Math.min(result.pdf.numPages, Math.max(1, initialPage)))
        setContent(result)
      } })
      .catch(reason => { if (!signal.aborted) setError(reason.message || '预览失败') })
    return () => {
      controller.abort()
      if (image) URL.revokeObjectURL(image)
      void destroy?.()
    }
  }, [url, previewUrl, name, retry, initialPage])

  const pdf = content && 'pdf' in content ? content.pdf : undefined
  const side = docked && !full
  const title = <><FileType aria-hidden="true" type={getFileType(name)} size="xs" /><span className="truncate">{name}</span></>
  const body = <>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {side ? <h3 className="me-auto flex min-w-0 items-center gap-2 text-sm font-medium" title={path}>{title}</h3>
          : <DialogHeader className="me-auto min-w-0">
            <DialogTitle className="flex min-w-0 items-center gap-2" title={path}>{title}</DialogTitle>
            <DialogDescription className="sr-only">{path}</DialogDescription>
          </DialogHeader>}
        {versions && versions.length > 1 && <Select value={selected} onValueChange={choose}>
          <SelectTrigger size="sm" aria-label="成果版本"><SelectValue /></SelectTrigger>
          <SelectContent>{versions.map(item => <SelectItem key={item.id} value={item.id}>第 {item.version} 版</SelectItem>)}</SelectContent>
        </Select>}
        {previousUrl && content && 'text' in content &&
          <Button type="button" size="sm" variant="outline" aria-pressed={compare} onClick={() => setCompare(!compare)}>
            {compare ? '返回正文' : '对比上一版'}
          </Button>}
        {pdf && <>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></Button>
          <span className="text-xs tabular-nums">{page} / {pdf.numPages}</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="下一页" disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}><ChevronRight /></Button>
        </>}
        {content && !('text' in content) && <>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="缩小" disabled={zoom <= 0.5} onClick={() => setZoom(zoom - 0.25)}><Minus /></Button>
          <span className="text-xs tabular-nums">{zoom * 100}%</span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="放大" disabled={zoom >= 3} onClick={() => setZoom(zoom + 0.25)}><Plus /></Button>
        </>}
        <Button type="button" variant="ghost" size="icon-sm" className="hidden sm:inline-flex" aria-label={full ? '退出全屏预览' : '全屏预览'} onClick={toggle}>{full ? <Minimize2 /> : <Maximize2 />}</Button>
        {report && content && 'text' in content && <>
          <Button type="button" size="sm" variant="outline" asChild>
            <a href={url + '&download=1'} download={name}>导出 Markdown</a>
          </Button>
          <ReportExport version={versions?.find(item => item.id === selected)?.version} name={name} text={content.text} source={source} loading={withSource && !source} />
        </>}
        {!waiting && !(report && content && 'text' in content) && <Button type="button" variant="ghost" size="icon-sm" asChild><a title="下载" aria-label="下载" href={previewUrl ? url : url + '&download=1'} download={name}><Download /></a></Button>}
        <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭预览" onClick={close}><X /></Button>
      </div>
      {report && content && 'text' in content && !compare
        ? <Suspense fallback={<Skeleton aria-label="正在排版报告" className="min-h-24" />}>
            <ReportReader name={name} text={content.text} full={full} position={position} url={url}
              source={source} access={evidence} refresh={() => { setSource(undefined); reload(i => i + 1) }} />
          </Suspense>
        : <div key={page} className="min-w-0 overflow-auto rounded-lg bg-muted/30 p-3">
        {error ? <div role="alert" className="flex flex-wrap items-center gap-2">{error}<Button size="sm" variant="outline" onClick={() => setRetry(retry + 1)}>重试</Button></div>
          : !content ? <div role="status" className="flex h-full flex-col gap-2">
              <span className="text-sm text-muted-foreground">{stage}</span>
              <Skeleton className="flex-1" />
            </div>
          : 'image' in content ? <svg role="img" aria-label={name} className="mx-auto" style={{ width: zoom * 100 + '%' }} viewBox={`0 0 ${content.width} ${content.height}`}>
              <image href={content.image} width={content.width} height={content.height} />
            </svg>
          : 'pdf' in content ? <PdfPage pdf={content.pdf} page={page} zoom={zoom} fail={setError} />
          : <div className="mx-auto min-h-full max-w-3xl rounded-lg bg-background p-5 leading-relaxed">
              <Suspense fallback={<Skeleton aria-label="正在排版文档" className="min-h-24" />}>
                {previousUrl && compare ? <VersionDiff url={previousUrl} text={content.text} />
                  : <DocumentText name={name} text={content.text} />}
              </Suspense>
            </div>}
      </div>}
  </>
  if (side) return <aside aria-label="成果预览" className="grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-3 overflow-hidden border-l pl-3">{body}</aside>
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent showCloseButton={false} className={'grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden ' +
      (full ? 'h-dvh max-h-dvh max-w-full sm:max-w-full' : 'h-dvh max-h-dvh max-w-full sm:h-[85dvh] sm:max-w-5xl')}>
      {body}
    </DialogContent>
  </Dialog>
}

function PdfPage({ pdf, page, zoom, fail }: { pdf: PDFDocumentProxy; page: number; zoom: number; fail: (message: string) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let cancelled = false
    let task: RenderTask | undefined
    void pdf.getPage(page).then(async source => {
      if (cancelled) return
      const target = canvas.current!
      const unit = source.getViewport({ scale: 1 })
      const scale = Math.min(2 * zoom, Math.sqrt(12000000 / (unit.width * unit.height)), 8192 / Math.max(unit.width, unit.height))
      const viewport = source.getViewport({ scale })
      target.width = Math.ceil(viewport.width)
      target.height = Math.ceil(viewport.height)
      task = source.render({ canvas: target, viewport })
      await task.promise
    }).catch(() => { if (!cancelled) fail('页面渲染失败') })
    return () => { cancelled = true; task?.cancel() }
  }, [pdf, page, zoom, fail])
  return <canvas ref={canvas} aria-label={'第 ' + page + ' 页'} className="mx-auto" style={{ width: zoom * 100 + '%' }} />
}

function VersionDiff({ url, text }: { url: string; text: string }) {
  const [lines, setLines] = useState<import('diff').Change[]>()
  const [error, setError] = useState('')
  const [retry, refresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    setError('')
    void Promise.all([workspaceRead(url,signal).then(r => r.text()), import('diff')])
      .then(([old,lib]) => {
        if (signal.aborted) return
        const changes = lib.diffLines(old, text, { timeout: 180, maxEditLength: 4096 })
        if (!changes) setError('差异较大，请下载两个版本后对照。')
        else setLines(changes)
      })
      .catch(() => { if (!signal.aborted) setError('上一版暂不可用，请重新打开核对。') })
    return () => controller.abort()
  },[url,text,retry])
  if (error) return <div role="alert">{error} <Button variant="outline" size="sm" onClick={() => refresh(retry+1)}>重试</Button></div>
  if (!lines) return <Skeleton className="min-h-24" aria-label="正在比对版本" />
  if (lines.every(l => !l.added && !l.removed)) return <p>两版内容相同</p>
  return <div className="flex flex-col gap-2 text-sm whitespace-pre-wrap wrap-anywhere" aria-label="版本变化">
    {lines.map((line,i) => <div key={i} className="flex items-start gap-2">
      {line.added ? <Badge variant="success-light">新增</Badge> : line.removed ? <Badge variant="destructive-light">移除</Badge> : null}
      <span className={line.removed ? 'text-muted-foreground line-through' : ''}>{line.value}</span>
    </div>)}
  </div>
}
