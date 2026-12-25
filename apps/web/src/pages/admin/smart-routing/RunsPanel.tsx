import { useEffect, useRef, useState } from 'react'
import { Bot, History, RefreshCw } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { getSmartRoutingRun, listSmartRoutingRuns, routingMessage, smartRoutingErrorMessage, type SmartRoutingPage, type SmartRoutingRun } from './smartRoutingApi'
import { formatRoutingTime, runStatusView } from './smartRoutingFlow'

const EMPTY: SmartRoutingPage<SmartRoutingRun> = { items: [], total: 0, page: 1, pageSize: 20 }

/** 执行记录：每条都说得清「哪条事件、命中了哪条规则、交给了谁、结果如何」。正文只在详情里给。 */
export function RunsPanel() {
  const [page, setPage] = useState(1)
  const [data, setData] = useState(EMPTY)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [detail, setDetail] = useState<SmartRoutingRun | null>(null)
  const [detailState, setDetailState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [detailError, setDetailError] = useState('')
  const trigger = useRef<HTMLElement | null>(null)
  const sequence = useRef(0)
  const detailRequest = useRef<AbortController | null>(null)

  useEffect(() => () => detailRequest.current?.abort(), [])

  useEffect(() => {
    const request = ++sequence.current
    const controller = new AbortController()
    setState('loading')
    listSmartRoutingRuns(page, controller.signal)
      .then(result => {
        if (request !== sequence.current) return
        setData(result)
        setState('ready')
      })
      .catch(caught => {
        if (request !== sequence.current || controller.signal.aborted) return
        setError(smartRoutingErrorMessage(caught, '执行记录加载失败，请稍后重试'))
        setState('error')
      })
    return () => { controller.abort() }
  }, [page, reload])

  const closeDetail = () => {
    detailRequest.current?.abort()
    setDetail(null)
  }

  const openDetail = async (run: SmartRoutingRun, element: HTMLElement) => {
    detailRequest.current?.abort()
    const controller = new AbortController()
    detailRequest.current = controller
    trigger.current = element
    setDetail(run)
    setDetailState('loading')
    setDetailError('')
    try {
      const result = await getSmartRoutingRun(run.id, controller.signal)
      if (!result) return
      setDetail(result.run)
      setDetailState('idle')
    } catch (caught) {
      setDetailError(smartRoutingErrorMessage(caught, '执行详情加载失败，请稍后重试'))
      setDetailState('error')
    }
  }

  const pages = Math.max(1, Math.ceil(data.total / Math.max(1, data.pageSize)))

  return <>
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <IconTile variant="frame" size="sm" aria-hidden><History /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-h-8 items-center"><FrameTitle role="heading" aria-level={2}>执行记录</FrameTitle></div>
            <FrameDescription>查看最近一周每轮执行的结果与未匹配原因。</FrameDescription>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>
          <RefreshCw data-icon="inline-start" aria-hidden />刷新
        </Button>
      </FrameHeader>
      <FramePanel className="p-0">
        {state === 'error'
          ? <div className="p-4"><Alert variant="destructive">
            <AlertTitle>执行记录加载失败</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
            <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>重试</Button></AlertAction>
          </Alert></div>
          : state === 'loading'
            ? <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite" aria-label="正在加载执行记录">
              <span className="sr-only">正在加载执行记录</span>
              {[0, 1, 2, 3].map(item => <Skeleton key={item} className="h-12 w-full" />)}
            </div>
            : data.items.length === 0
              ? <EmptyState icon={<History />} title="还没有执行记录" desc="外部系统发来事件并命中规则后，这里会出现它的处理结果。" />
              : <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>收到时间</TableHead>
                      <TableHead>事件</TableHead>
                      <TableHead>规则</TableHead>
                      <TableHead>助手</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.items.map(run => {
                      const status = runStatusView(run.status)
                      return <TableRow key={run.id}>
                        <TableCell className="whitespace-normal tabular-nums">{formatRoutingTime(run.receivedAt)}</TableCell>
                        <TableCell className="min-w-60 whitespace-normal">
                          <div className="flex min-w-0 flex-col gap-1.5">
                            <span className="font-medium break-words">{run.title}</span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline">{run.source}</Badge>
                              <Badge variant="outline">{run.eventType}</Badge>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-normal">{run.rule?.name ?? run.ruleName ?? '（没有规则命中）'}</TableCell>
                        <TableCell className="whitespace-normal">
                          {run.agentName
                            ? <div className="flex min-w-0 items-center gap-2">
                              <IconTile variant="outline" size="xs" aria-hidden><Bot /></IconTile>
                              <span className="text-sm break-words">{run.agentName}</span>
                            </div>
                            : '—'}
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          <div className="flex min-w-0 flex-col items-start gap-0.5">
                            <Badge variant={status.variant}>{status.label}</Badge>
                            {run.reason && <span className="text-xs text-muted-foreground break-words">{routingMessage(run.reason)}</span>}
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button type="button" variant="ghost" size="sm" onClick={event => void openDetail(run, event.currentTarget)}>详情</Button>
                        </TableCell>
                      </TableRow>
                    })}
                  </TableBody>
                </Table>
              </div>}
      </FramePanel>
      {data.total > 0 && <FrameFooter className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground tabular-nums">第 {data.page} / {pages} 页，共 {data.total} 条</span>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>上一页</Button>
          <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(value => value + 1)}>下一页</Button>
        </div>
      </FrameFooter>}
    </Frame>
    <Dialog open={detail !== null} onOpenChange={open => { if (!open) closeDetail() }}>
      <DialogContent returnFocusTo={() => trigger.current} className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{detail?.title ?? '执行详情'}</DialogTitle>
          <DialogDescription>{detail ? `${detail.source} · ${detail.eventType} · ${formatRoutingTime(detail.receivedAt)}` : ''}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
          {detailState === 'loading' && <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status"><Spinner />正在读取详情</p>}
          {detailState === 'error' && <Alert variant="destructive"><AlertTitle>执行详情加载失败</AlertTitle><AlertDescription>{detailError}</AlertDescription></Alert>}
          {detail && <>
            <dl className="flex flex-col gap-3">
              <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">命中规则</dt>
                <dd className="text-sm break-words">{detail.rule?.name ?? detail.ruleName ?? '（没有规则命中）'}{detail.ruleRevision ? ` · 规则版本 ${detail.ruleRevision.slice(0, 8)}` : ''}</dd></div>
              <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">助手</dt><dd className="text-sm break-words">{detail.agentName ?? '—'}</dd></div>
              <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">状态</dt>
                <dd className="flex flex-wrap items-center gap-2"><Badge variant={runStatusView(detail.status).variant}>{runStatusView(detail.status).label}</Badge>
                  </dd></div>
              {detail.reason && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">处理依据</dt>
                <dd className="text-sm break-all">{routingMessage(detail.reason)}</dd></div>}
              {detail.result && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">处理结果</dt>
                <dd className="text-sm whitespace-pre-wrap break-words">{detail.result}</dd></div>}
              {detail.summary && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">事件摘要</dt>
                <dd className="text-sm whitespace-pre-wrap break-words">{detail.summary}</dd></div>}
              {detail.body && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">事件正文（外部内容，仅供参考）</dt>
                <dd className="text-sm whitespace-pre-wrap break-words">{detail.body}</dd></div>}
              {detail.url && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">原始链接</dt>
                <dd className="text-sm break-all"><a href={detail.url} target="_blank" rel="noopener noreferrer" className="underline">{detail.url}</a></dd></div>}
              <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">事件编号</dt><dd className="font-mono text-xs break-all">{detail.eventId}</dd></div>
            </dl>
          </>}
        </div>
        <DialogFooter className="shrink-0">
          <Button type="button" onClick={closeDetail}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
