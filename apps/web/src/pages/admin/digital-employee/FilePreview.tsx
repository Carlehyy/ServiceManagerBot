import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, Download, Maximize2, Minimize2, Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { ChatMarkdown } from './chatMarkdown'

type Content = { image: string; width: number; height: number } | { text: string } | { pdf: PDFDocumentProxy }

export function FilePreview({ path, url, close }: { path: string; url: string; close: () => void }) {
  const [full, setFull] = useState(false)
  const [retry, setRetry] = useState(0)
  const [content, setContent] = useState<Content>()
  const [error, setError] = useState('')
  const [zoom, setZoom] = useState(1)
  const [page, setPage] = useState(1)
  const name = path.split('/').at(-1)!
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let image: string | undefined
    let destroy: (() => Promise<void>) | undefined
    setError('')
    setContent(undefined)
    setPage(1)
    async function load(): Promise<Content> {
      const response = await fetch(url + '&preview=1', { signal })
      if (!response.ok) throw Error((await response.json()).error || '预览失败')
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
      const [pdf, worker, data] = await Promise.all([
        import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'), response.arrayBuffer(),
      ])
      signal.throwIfAborted()
      pdf.GlobalWorkerOptions.workerSrc = worker.default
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
  }, [url, retry])

  const pdf = content && 'pdf' in content ? content.pdf : undefined
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className={full ? 'h-dvh max-h-dvh max-w-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)] sm:max-w-full' : 'h-[85dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)] sm:max-w-5xl'}>
      <DialogHeader className="min-w-0 pe-8">
        <DialogTitle className="truncate" title={name}>{name}</DialogTitle>
        <DialogDescription className="truncate" title={path}>{path}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-1">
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
        <Button variant="outline" size="sm" asChild><a href={url + '&download=1'} download={name}><Download />下载</a></Button>
      </div>
      <div key={page} className="min-w-0 overflow-auto bg-muted/30">
        {error ? <div role="alert" className="flex flex-wrap items-center gap-2">{error}<Button size="sm" variant="outline" onClick={() => setRetry(retry + 1)}>重试</Button></div>
          : !content ? <Skeleton className="h-full" />
          : 'image' in content ? <svg role="img" aria-label={name} className="mx-auto" style={{ width: zoom * 100 + '%' }} viewBox={`0 0 ${content.width} ${content.height}`}>
              <image href={content.image} width={content.width} height={content.height} />
            </svg>
          : 'pdf' in content ? <PdfPage pdf={content.pdf} page={page} zoom={zoom} fail={setError} />
          : !content.text ? '文件为空'
          : /\.md$|\.markdown$/i.test(name) ? <ChatMarkdown text={content.text} />
          : <pre className="whitespace-pre-wrap break-all text-sm">{content.text}</pre>}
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
