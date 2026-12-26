import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/reui/badge'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { knowledgeRequest, type KnowledgeDocument } from './memberApi'
import { knowledgeErrorMessage, isAccessLostError } from './memberFlow'

interface Stage {
  title: string; state: string; start?: string; end?: string; duration?: number
  detail: string[]; problem?: string; children: Stage[]
}
type Timeline = { attempt: number; latest: number; trace: Stage; issue?: string; stall?: string; lastActivity?: string }
const labels = new Map(Object.entries({ done: '已完成', pending: '等待中', running: '进行中', failed: '失败', skipped: '已跳过', cancelled: '已取消' }))
const clock = (date: string) => new Date(date).toLocaleString('zh-CN', { hour12: false })
function elapsed(ms: number) {
  if (ms < 1000) return ms + ' 毫秒'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒'
  return Math.floor(ms / 60000) + ' 分 ' + Math.floor(ms % 60000 / 1000) + ' 秒'
}
function hasFailure(stage: Stage): boolean {
  return stage.state === 'failed' || stage.children.some(hasFailure)
}
function StageRow({ node, level = 0 }: { node: Stage; level?: number }) {
  const [open, toggle] = useState(false)
  const { state, start, end, duration, children } = node
  const partial = state === 'done' && children.some(hasFailure)
  return <li className="flex min-w-0 flex-col gap-1.5">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium">{node.title}</span>
      <Badge variant={partial ? 'warning-light' : state === 'failed' ? 'destructive-light' : state === 'done' ? 'success-light' : state === 'running' ? 'info-light' : 'outline'}>{partial ? '部分任务失败' : labels.get(state) ?? '未知'}</Badge>
      {duration !== undefined && <span className="ms-auto text-xs text-muted-foreground tabular-nums">{elapsed(duration)}</span>}
    </div>
    {(start || end) && <p className="text-xs text-muted-foreground tabular-nums">{start && clock(start)}{end && ' 至 ' + clock(end)}</p>}
    {!!node.detail.length && <p className="text-xs text-muted-foreground">{node.detail.join(' · ')}</p>}
    {node.problem && level > 0 && <p className="text-sm text-destructive">{node.problem}</p>}
    {!!children.length && <>
      {level > 0 && <div><Button variant="ghost" size="sm" aria-expanded={open} onClick={() => toggle(!open)}>
        {open ? <ChevronDown /> : <ChevronRight />}{children.length} 个子任务
      </Button></div>}
      {(!level || open) && <ol className={'flex flex-col gap-5 border-s py-2 ' + (level < 3 ? 'ps-4' : 'ps-1')}>
        {children.map((child, i) => <StageRow key={i} node={child} level={level + 1} />)}
      </ol>}
    </>}
  </li>
}
export function ProcessingTimeline({ doc, endpoint, close, lost }: {
  doc: KnowledgeDocument; endpoint: string; close: () => void; lost: () => void
}) {
  const [attempt, setAttempt] = useState<number>()
  const [retry, refresh] = useState(0)
  const [timeline, show] = useState<Timeline>()
  const [error, fail] = useState('')
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      setLoading(true)
      fail('')
      try {
        const result = await knowledgeRequest<Timeline>(endpoint + '/timeline' + (attempt ? '?attempt=' + attempt : ''), 'GET', undefined, signal)
        if (signal.aborted) return
        show(result)
        if (!attempt && (['pending', 'processing', 'finalizing'].includes(doc.status) || doc.summaryBusy || result.trace.state === 'running'))
          timer = setTimeout(read, 5000)
      } catch (e) {
        if (!signal.aborted) {
          if (isAccessLostError(e)) lost()
          else fail(knowledgeErrorMessage(e, '时间线读取失败，请刷新重试。'))
        }
      } finally { if (!signal.aborted) setLoading(false) }
    }
    void read()
    return () => { clearTimeout(timer); controller.abort() }
  }, [attempt, doc.status, doc.summaryBusy, endpoint, lost, retry])
  const change = (next: number) => {
    show(undefined)
    setAttempt(next === timeline?.latest ? undefined : next)
  }
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="grid-cols-[minmax(0,1fr)] gap-4 sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>处理时间线</DialogTitle>
        <DialogDescription className="truncate">{doc.name}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-2">
        {timeline && timeline.latest > 0 && <>
          <span className="me-auto text-sm">第 {timeline.attempt} / {timeline.latest} 次</span>
          {timeline.latest > 1 && <>
            <Button size="sm" variant="outline" disabled={timeline.attempt <= 1} onClick={() => change(timeline.attempt - 1)}>上一次</Button>
            <Button size="sm" variant="outline" disabled={timeline.attempt >= timeline.latest} onClick={() => change(timeline.attempt + 1)}>下一次</Button>
          </>}
        </>}
        {attempt && <Button size="sm" variant="ghost" onClick={() => { show(undefined); setAttempt(undefined) }}>最新</Button>}
        <Button size="icon-sm" variant="ghost" aria-label="刷新时间线" disabled={loading} onClick={() => refresh(n => n + 1)}><RefreshCw /></Button>
      </div>
      {error && <Alert variant="warning"><AlertDescription>{error}{timeline && ' 当前显示上次读取结果。'}</AlertDescription></Alert>}
      {!timeline && !error && <Skeleton className="h-40" />}
      {timeline && <div className="flex max-h-[60dvh] min-w-0 flex-col gap-4 overflow-auto pe-2">
        {!attempt && timeline.stall && <Alert variant="warning"><AlertDescription>
          {timeline.stall === 'queued' ? '等待处理资源，请稍后再查看。' : '处理长时间没有进展，编辑者可返回文档取消解析后重建。'}
          {timeline.lastActivity && ' 上次活动 ' + clock(timeline.lastActivity)}
        </AlertDescription></Alert>}
        {timeline.trace.children.some(s => s.children.length) && <p className="text-xs text-muted-foreground">
          各阶段按自身耗时统计，后台子任务可能稍后结束。
        </p>}
        {timeline.issue && <Alert variant="warning"><AlertDescription>{timeline.issue}</AlertDescription></Alert>}
        {timeline.attempt === 0 ? <p>暂无处理记录。</p> : <ol key={timeline.attempt} className="text-sm"><StageRow node={timeline.trace} /></ol>}
      </div>}
    </DialogContent>
  </Dialog>
}
