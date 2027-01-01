import { createElement, useState } from 'react'
import { useTheme } from 'next-themes'
import { Copy, Download, Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import { useDownload } from '@/components/office/useDownload'
import { useDiagram } from '@/components/diagram/useDiagram'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTrigger, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { copyContent, downloadContent } from './actions'
import { SourceCode } from './SourceCode'

export function Diagram({ source }: { source: string }) {
  const { resolvedTheme } = useTheme()
  return <DiagramView key={resolvedTheme} source={source} />
}

function DiagramView({ source }: { source: string }) {
  const { busy, png } = useDownload()
  const { holder, chart, fail } = useDiagram(source, false, true)
  const [showSource, setShowSource] = useState(false)
  const [zoom, setZoom] = useState(100)
  if (chart === undefined) return <div ref={holder} role="status" aria-label="绘制图表"><Skeleton className="h-36 w-full" /></div>
  const code = <SourceCode source={source} language="mermaid" />
  if (!chart) return code
  // The worker returns an inert image, never insert SVG markup into chat.
  const picture = (expanded: boolean) => createElement('img', {
    src: chart.src, alt: 'Mermaid 图表', onError: fail,
    className: expanded ? 'mx-auto max-w-none' : 'mx-auto max-h-96 max-w-full object-contain',
    style: expanded ? { width: zoom + '%' } : undefined,
  })
  return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap items-center gap-1">
      <span className="mr-auto text-xs text-muted-foreground">Mermaid</span>
      <Button type="button" variant="ghost" size="xs" onClick={() => setShowSource(!showSource)}>
        {showSource ? '查看图表' : '查看源码'}
      </Button>
      {!showSource && <Button type="button" variant="ghost" size="icon-xs" title="复制源码" aria-label="复制源码"
        onClick={() => copyContent(source, '源码')}><Copy /></Button>}
      <Button type="button" variant="ghost" size="icon-xs" title="下载 SVG" aria-label="下载 SVG"
        onClick={() => downloadContent(decodeURIComponent(chart.src.slice(chart.src.indexOf(',') + 1)), 'diagram.svg', 'image/svg+xml')}><Download /></Button>
      <Button type="button" variant="ghost" size="xs" aria-label="下载流程图 PNG" disabled={busy}
        onClick={() => png('diagram', chart.src)}>PNG</Button>
      <Dialog onOpenChange={() => setZoom(100)}>
        <DialogTrigger asChild><Button type="button" variant="ghost" size="icon-xs" title="放大图表" aria-label="放大图表"><Maximize2 /></Button></DialogTrigger>
        <DialogContent aria-describedby={undefined} className="flex flex-col overflow-hidden sm:max-w-[94vw]">
          <DialogTitle>Mermaid 图表</DialogTitle>
          <div className="flex items-center gap-2">
            <Button type="button" size="icon-sm" variant="outline" aria-label="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}><ZoomOut /></Button>
            <span className="tabular-nums">{zoom}%</span>
            <Button type="button" size="icon-sm" variant="outline" aria-label="放大" disabled={zoom >= 300} onClick={() => setZoom(zoom + 25)}><ZoomIn /></Button>
          </div>
          <div tabIndex={0} className="min-h-0 min-w-0 overflow-auto">{picture(true)}</div>
        </DialogContent>
      </Dialog>
    </div>
    {showSource ? code : picture(false)}
  </div>
}
