import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, Download, Maximize2, Minimize2, Minus, Plus } from 'lucide-react'
import { FileType, getFileType } from '@/components/reui/file-type'
import { OfficeEditor } from './OfficeEditor'
import { Button } from '@/components/ui/button'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { workspaceRead } from './workspaceRead'
import { loadRenderer, usesPdf } from './pdfRenderer'
import { ChatMarkdown } from './chatMarkdown'

type Content = { image: string; width: number; height: number } | { text: string } | { pdf: PDFDocumentProxy }

export function FilePreview({ path, url, close, edit, previewUrl }: { previewUrl?: string; edit: boolean; path: string; url: string; close: () => void }) {
  const [editing, setEditing] = useState(edit)
  const [full, setFull] = useState(false)
  const [retry, setRetry] = useState(0)
  const [content, setContent] = useState<Content>()
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [stage, setStage] = useState('正在读取文件…')
  const [zoom, setZoom] = useState(1)
  const [page, setPage] = useState(1)
  const name = path.split('/').at(-1)!
  useEffect(() => {
    if (editing) return
    const controller = new AbortController()
    const { signal } = controller
    let image: string | undefined
    let destroy: (() => Promise<void>) | undefined
    setWaiting(false)
    setError('')
    setContent(undefined)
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
    void load().then(result => { if (!signal.aborted) setContent(result) })
      .catch(reason => { if (!signal.aborted) setError(reason.message || '预览失败') })
    return () => {
      controller.abort()
      if (image) URL.revokeObjectURL(image)
      void destroy?.()
    }
  }, [url, previewUrl, name, retry, editing])

  if (editing) return <OfficeEditor path={path} url={url} close={close} fallback={() => setEditing(false)} />
  const pdf = content && 'pdf' in content ? content.pdf : undefined
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className={full ? 'h-dvh max-h-dvh max-w-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-full' : 'h-[85dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-5xl'}>
      <div className="flex flex-wrap items-center gap-1 pe-8">
        <DialogHeader className="me-auto min-w-0">
          <DialogTitle className="flex min-w-0 items-center gap-2" title={path}>
            <FileType type={getFileType(name)} size="xs" /><span className="truncate">{name}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">{path}</DialogDescription>
        </DialogHeader>
        {pdf && <>
          <Button variant="ghost" size="icon-sm" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></Button>
          <span className="text-xs tabular-nums">{page} / {pdf.numPages}</span>
          <Button variant="ghost" size="icon-sm" aria-label="下一页" disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}><ChevronRight /></Button>
        </>}
        {content && !('text' in content) && <>
          <Button variant="ghost" size="icon-sm" aria-label="缩小" disabled={zoom <= 0.5} onClick={() => setZoom(zoom - 0.25)}><Minus /></Button>
          <span className="text-xs tabular-nums">{zoom * 100}%</span>
          <Button variant="ghost" size="icon-sm" aria-label="放大" disabled={zoom >= 3} onClick={() => setZoom(zoom + 0.25)}><Plus /></Button>
        </>}
        <Button variant="ghost" size="icon-sm" aria-label={full ? '退出全屏' : '全屏'} onClick={() => setFull(!full)}>{full ? <Minimize2 /> : <Maximize2 />}</Button>
        {!waiting && <Button variant="ghost" size="icon-sm" asChild><a title="下载" aria-label="下载" href={previewUrl ? url : url + '&download=1'} download={name}><Download /></a></Button>}
      </div>
      <div key={page} className="min-w-0 overflow-auto rounded-lg bg-muted/30 p-3">
        {error ? <div role="alert" className="flex flex-wrap items-center gap-2">{error}<Button size="sm" variant="outline" onClick={() => setRetry(retry + 1)}>重试</Button></div>
          : !content ? <div role="status" className="flex h-full flex-col gap-2">
              <span className="text-sm text-muted-foreground">{stage}</span>
              <Skeleton className="flex-1" />
            </div>
          : 'image' in content ? <svg role="img" aria-label={name} className="mx-auto" style={{ width: zoom * 100 + '%' }} viewBox={`0 0 ${content.width} ${content.height}`}>
              <image href={content.image} width={content.width} height={content.height} />
            </svg>
          : 'pdf' in content ? <PdfPage pdf={content.pdf} page={page} zoom={zoom} fail={setError} />
          : !content.text ? '文件为空'
          : <div className="mx-auto min-h-full max-w-3xl rounded-lg bg-background p-5 leading-relaxed">
              {/\.md$|\.markdown$/i.test(name) ? <ChatMarkdown text={content.text} />
                : <pre className="whitespace-pre-wrap break-all text-sm">{content.text}</pre>}
            </div>}
      </div>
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
