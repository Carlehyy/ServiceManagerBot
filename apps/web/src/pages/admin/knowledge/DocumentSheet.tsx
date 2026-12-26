import { lazy, Suspense, useState, type ReactNode } from 'react'
import { ChevronDown, History, Scan, Download, FileText, RefreshCw } from 'lucide-react'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { documentStatusView, formatBytes } from './memberFlow'
import { formatName, parseHint, sourceName, interrupted } from './detailFlow'
import { DocumentContent, type Article } from './DocumentContent'
import type { KnowledgeDocument } from './memberApi'

import { DocumentQuality } from './DocumentQuality'
import { ProcessingTimeline } from './ProcessingTimeline'

const FilePreview = lazy(() => import('../digital-employee/FilePreview').then(m => ({ default: m.FilePreview })))
const defaultWidth = 760
const widthKey = 'knowledge-reader-width'
function savedWidth() {
  try { return Math.min(1600, Math.max(480, Number(localStorage.getItem(widthKey)) || defaultWidth)) }
  catch { return defaultWidth }
}
export function DocumentSheet({ doc, article, path, part, anchor, error, close, actions, rebuild, download, retry, go, lost, stalled }: {
  doc: KnowledgeDocument; article?: Article; path: string; part: number; anchor?: string; error: string
  close: () => void; actions: ReactNode; rebuild?: () => void; download: () => void; retry: () => void
  go: (page: number) => void; lost: () => void; stalled: boolean
}) {
  const [overlay, setOverlay] = useState<'preview' | 'timeline'>()
  const endpoint = path + '/documents/' + doc.id
  const layout = !doc.web && !doc.manual && /\.(docx|xlsx|pptx|pdf)$/i.test(doc.name)
  const [width, resize] = useState(savedWidth)
  function setWidth(value: number, save: boolean) {
    const next = Math.max(480, Math.min(value, window.innerWidth * 0.95, 1600))
    resize(next)
    if (save) {
      try { localStorage.setItem(widthKey, String(next)) } catch { /* private browsing */ }
    }
  }
  const state = documentStatusView(doc.status)
  const hint = parseHint(doc)
  const waiting = doc.status === 'processing' || doc.status === 'pending'
  return <Sheet open onOpenChange={v => { if (!v) close() }}>
    <SheetContent className="min-w-0 gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[min(95vw,var(--reader-width))]"
      style={{ '--reader-width': width + 'px' } as React.CSSProperties}>
      <div role="separator" aria-orientation="vertical" tabIndex={0} aria-label="调整文档宽度"
        aria-valuemin={480} aria-valuemax={1600} aria-valuenow={Math.round(width)}
        className="absolute inset-y-0 start-0 z-10 hidden w-1 touch-none cursor-col-resize hover:bg-primary focus-visible:bg-primary sm:block"
        onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(window.innerWidth - e.clientX, false) }}
        onPointerUp={e => setWidth(window.innerWidth - e.clientX, true)}
        onKeyDown={e => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            setWidth(width + (e.key === 'ArrowLeft' ? 32 : -32), true)
          }
          if (e.key === 'Home') setWidth(defaultWidth, true)
        }} />
      <SheetHeader className="shrink-0 border-b">
        <div className="flex min-w-0 items-center gap-2 pe-8">
          <IconTile variant="soft" size="sm" data-swatch={formatName(doc) === 'PDF' ? 'red' : 'blue'} aria-hidden><FileText /></IconTile>
          <SheetTitle className="line-clamp-2 min-w-0 flex-1 wrap-anywhere" title={doc.name}>{doc.name}</SheetTitle>
          {!doc.web && <Button variant="ghost" size="icon-sm" aria-label="下载原文" title="下载原文" onClick={download}><Download /></Button>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={state.variant}>{state.label}</Badge>
          {layout && <Button size="sm" variant="outline" onClick={() => setOverlay('preview')}><Scan />原版预览</Button>}
          <Button size="sm" variant="ghost" onClick={() => setOverlay('timeline')}><History />处理时间线</Button>
        </div>
        <SheetDescription className="sr-only">文档信息、解析进度和正文</SheetDescription>
      </SheetHeader>
      <div key={part} className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto p-4 sm:p-6">
        <Collapsible className="group/info flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm" className="me-auto">文档信息<ChevronDown className="group-data-[state=open]/info:rotate-180" /></Button>
            </CollapsibleTrigger>
            {actions}
            {rebuild && !interrupted(doc) && <Button variant="outline" size="sm" onClick={rebuild}><RefreshCw />重建知识</Button>}
          </div>
          <CollapsibleContent className="flex flex-col gap-3">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2.5 text-sm wrap-anywhere">
              <dt className="text-muted-foreground">文档类型</dt><dd>{[sourceName(doc), formatName(doc), !doc.manual && !doc.web && formatBytes(doc.size)].filter(Boolean).join(' · ')}</dd>
              {doc.updated && <><dt className="text-muted-foreground">更新时间</dt><dd>{new Date(doc.updated).toLocaleString('zh-CN')}</dd></>}
              <dt className="text-muted-foreground">所在目录</dt><dd>{doc.folder || '根目录'}</dd>
              {!!doc.tags?.length && <><dt className="text-muted-foreground">文件标签</dt><dd className="flex flex-wrap gap-1">
                {doc.tags.map(t => <Badge key={t.id} variant="outline" className="max-w-full"><span className="truncate">{t.name}</span></Badge>)}
              </dd></>}
            </dl>
            <DocumentQuality metadata doc={doc} endpoint={endpoint} lost={lost} refresh={retry} />
          </CollapsibleContent>
        </Collapsible>
        {hint && <Alert variant={doc.status === 'failed' ? 'destructive' : interrupted(doc) || doc.issue || stalled ? 'warning' : 'info'}>
          <AlertDescription>
            <span role="status">{hint}{interrupted(doc) && !rebuild && ' 请联系知识库编辑者处理。'}{stalled && ' 自动刷新已暂停。'}</span>
            {rebuild && interrupted(doc) && <Button size="sm" onClick={rebuild}><RefreshCw />重建知识</Button>}
            {(stalled || doc.status === 'unknown') && <Button variant="outline" size="sm" onClick={retry}>刷新状态</Button>}
          </AlertDescription>
        </Alert>}
        <DocumentQuality doc={doc} endpoint={endpoint} lost={lost} refresh={retry} />
        {error ? <Alert variant="destructive">
          <AlertTitle>读取失败</AlertTitle>
          <AlertDescription>{error}<Button size="sm" variant="outline" onClick={retry}>重试</Button></AlertDescription>
        </Alert> : !article ? (!waiting && !interrupted(doc) && <Skeleton className="h-48" />)
          : <div className="flex min-w-0 flex-col gap-4 border-t pt-5">
            {article.content ? <DocumentContent article={article} doc={doc} endpoint={path + '/documents/' + doc.id + '/figure'}
              page={part} lost={lost} anchor={anchor} /> : <p>本段暂无可读内容。{!doc.web && '可下载原文查看。'}</p>}
            {(part > 1 || article.more) && <div className="flex items-center justify-center gap-3">
              <Button size="sm" variant="outline" disabled={part === 1} onClick={() => go(part - 1)}>上一段</Button>
              <span className="text-xs text-muted-foreground">第 {part} 段</span>
              <Button size="sm" variant="outline" disabled={!article.more} onClick={() => go(part + 1)}>下一段</Button>
            </div>}
          </div>}
      </div>
      {overlay === 'timeline' && <ProcessingTimeline doc={doc} endpoint={endpoint} lost={lost} close={() => setOverlay(undefined)} />}
      {overlay === 'preview' && <Suspense fallback={<p role="status">正在打开预览…</p>}>
        <FilePreview path={doc.name} edit={false} url={endpoint + '/download'} previewUrl={endpoint + '/preview'} close={() => setOverlay(undefined)} />
      </Suspense>}
    </SheetContent>
  </Sheet>
}
