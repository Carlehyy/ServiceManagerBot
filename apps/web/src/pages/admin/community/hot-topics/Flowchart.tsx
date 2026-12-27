import { createElement, useEffect, useRef, useState } from 'react'
import { ZoomIn } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTrigger, DialogTitle } from '@/components/ui/dialog'

type Chart = { src: string; thumb?: string }

export function Flowchart({ source, preview = false }: { source: string; preview?: boolean }) {
  const holder = useRef<HTMLDivElement>(null)
  const [chart, setChart] = useState<Chart | null>()
  useEffect(() => {
    let disposed = false
    let worker: Worker | undefined
    let timer: number | undefined
    function stop() {
      window.clearTimeout(timer)
      worker?.terminate()
    }
    function finish(result: Chart | null) {
      stop()
      setChart(result)
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (disposed || !entry?.isIntersecting || worker) return
        observer.disconnect()
        try {
          worker = new Worker(new URL('./flowchart.worker.ts', import.meta.url), { type: 'module' })
          timer = window.setTimeout(() => finish(null), 6000)
          worker.onmessage = (event: MessageEvent<Chart | null>) => finish(event.data)
          worker.onerror = () => finish(null)
          worker.postMessage({ source, preview })
        } catch {
          finish(null)
        }
      },
      { rootMargin: '320px' },
    )
    observer.observe(holder.current!)
    return () => {
      disposed = true
      observer.disconnect()
      stop()
    }
  }, [source, preview])

  if (chart === undefined)
    return (
      <div ref={holder} role="status">
        <span className="sr-only">正在绘制流程图</span>
        <Skeleton className="h-36 w-full" />
      </div>
    )
  if (!chart)
    return (
      <pre className="max-w-full overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">
        <code>{preview ? source.split('\n', 6).join('\n').slice(0, 500) : source}</code>
      </pre>
    )
  const image = (className: string, src = chart.src) =>
    createElement('img', {
      src,
      className,
      alt: 'Mermaid 流程图',
      onError: () => setChart(null),
    })
  return (
    <Dialog>
      <DialogTrigger
        type="button"
        aria-label="放大流程图"
        title="查看完整流程图"
        className="relative block min-w-0 cursor-zoom-in"
      >
        {image(
          preview
            ? 'mx-auto max-h-72 w-full rounded-md @min-[42rem]/community:h-36 ' +
                (chart.thumb ? 'object-cover object-top' : 'object-contain')
            : 'mx-auto max-h-[calc(100dvh-8rem)] max-w-full rounded-md object-contain',
          chart.thumb,
        )}
        {chart.thumb ? (
          <span
            aria-hidden="true"
            className="absolute top-1 end-1 inline-flex items-center gap-1 rounded-full bg-background/95 px-2 py-1 text-xs text-foreground"
          >
            <ZoomIn className="size-3.5" />
            全图
          </span>
        ) : (
          preview && <ZoomIn aria-hidden="true" className="absolute end-1 top-1 size-4 text-muted-foreground" />
        )}
      </DialogTrigger>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-5xl" aria-describedby={undefined}>
        <DialogTitle>流程图</DialogTitle>
        <div className="min-h-0 min-w-0 overflow-auto" tabIndex={0}>
          {image('mx-auto w-full min-w-max max-w-none')}
        </div>
      </DialogContent>
    </Dialog>
  )
}
