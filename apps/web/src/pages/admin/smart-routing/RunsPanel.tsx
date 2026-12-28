import { useHubState } from './navigation'
import { useEffect, useMemo, useState } from 'react'
import { History, RefreshCw, Search } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Timeline } from './Workbench'
import { ItemStatus } from './RoutingItems'
import { QueryState, useLiveQuery } from './LiveList'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { getSmartRoutingRun, listSmartRoutingRuns, routingMessage, type SmartRoutingPage, type SmartRoutingRun } from './smartRoutingApi'
import { describeConditions, formatRoutingTime, RUN_STATUS_VIEW, runStatusView } from './smartRoutingFlow'

function Status({ run }: { run: SmartRoutingRun }) {
  const { label, variant } = runStatusView(run.status)
  const round = run.merged ? '已合并' : run.status === 'ignored' && run.result ? '仅记录'
    : run.status === 'completed' && run.itemStatus && run.itemStatus !== 'completed' ? '本轮完成' : label
  return <span className="inline-flex shrink-0 flex-wrap items-center gap-1">
    <Badge variant={variant}>{round}</Badge>
    {run.itemStatus && run.itemStatus !== run.status && run.itemStatus !== 'completed' &&
      <ItemStatus item={{ status: run.itemStatus }} />}
  </span>
}

function RunGrid({ data, open, go }: {
  data: SmartRoutingPage<SmartRoutingRun>; open: (run: SmartRoutingRun, anchor?: HTMLElement) => void; go: (n: number) => void
}) {
  const { items, total, page, pageSize } = data
  const columns = useMemo<ColumnDef<DataGridFeatures, SmartRoutingRun>[]>(() => [
    { id: 'event', header: '事件', size: 250, cell: ({ row: { original: run } }) =>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="truncate font-medium" title={run.title}>{run.title}</span>
        <span className="truncate text-xs text-muted-foreground">{run.source} · {run.threadId || run.eventId}</span>
      </div> },
    { id: 'time', header: '收到时间', size: 145, cell: ({ row }) =>
      <span className="tabular-nums">{formatRoutingTime(row.original.receivedAt).slice(5)}</span> },
    { id: 'route', header: '分派去向', size: 175, cell: ({ row: { original: run } }) =>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="truncate">{run.ruleName || '未分派'}</span>
        {run.agentName && run.agentName !== run.ruleName && <span className="truncate text-xs text-muted-foreground">{run.agentName}</span>}
      </div> },
    { id: 'status', header: '执行状态', size: 205, cell: ({ row: { original: run } }) =>
      <div className="flex min-w-0 flex-col items-start gap-1">
        <Status run={run} />
        <span className="w-full truncate text-xs text-muted-foreground">{run.reason ? routingMessage(run.reason) : run.result}</span>
      </div> },
    { id: 'actions', header: '操作', size: 75, meta: { headerClassName: 'text-right', cellClassName: 'text-right' },
      cell: ({ row }) => <Button type="button" variant="ghost" size="sm" onClick={event => {
        event.stopPropagation()
        open(row.original, event.currentTarget)
      }}>详情</Button> },
  ], [open])
  const pagination = { pageIndex: page - 1, pageSize }
  const table = useTable({
    features: dataGridFeatures, data: items, columns, getRowId: item => item.id,
    manualPagination: true, enableSorting: false, autoResetPageIndex: false, rowCount: total,
    state: { pagination }, onPaginationChange: update => {
      const next = typeof update === 'function' ? update(pagination) : update
      if (next.pageIndex !== page - 1) go(next.pageIndex + 1)
    },
  })
  return <DataGrid table={table} recordCount={total} onRowClick={item => open(item)}
    tableLayout={{ width: 'fixed' }} tableClassNames={{ base: 'min-w-[850px]' }}
    i18n={{ labels: { rowsPerPage: '每页', nextPage: '下一页', previousPage: '上一页', goToPage: n => '第 ' + n + ' 页' } }}>
    <div className="hidden lg:block">
      <DataGridScrollArea orientation="horizontal" role="region" aria-label="执行记录"><DataGridTable /></DataGridScrollArea>
    </div>
    <ul className="divide-y lg:hidden" aria-label="执行记录">
      {items.map(run => <li key={run.id} className="flex min-w-0 flex-col gap-2 p-4">
        <div className="flex flex-wrap items-center gap-2"><Status run={run} /><span className="min-w-24 flex-1 truncate font-medium">{run.title}</span></div>
        <p className="truncate text-xs text-muted-foreground">{Array.from(new Set([run.source, run.ruleName || '未分派', run.agentName].filter(Boolean))).join(' · ')}</p>
        {run.reason && <p className="line-clamp-2 break-all">{routingMessage(run.reason)}</p>}
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">{formatRoutingTime(run.receivedAt)}</span>
          <Button type="button" size="sm" variant="outline" onClick={event => open(run, event.currentTarget)}>详情</Button>
        </div>
      </li>)}
    </ul>
    {total > pageSize && <div className="border-t p-3"><DataGridPagination sizes={[pageSize]} info="{from}–{to} / {count}" /></div>}
  </DataGrid>
}

const loadRuns = ({ page, search, status }: { page: number; search: string; status: string }, signal: AbortSignal) =>
  listSmartRoutingRuns(page, signal, search, status === 'all' ? '' : status)

export function RunsPanel({ onCount }: { onCount?: (total: number) => void }) {
  const [page,setPage]=useHubState<number>('runPage',1)
  const [text,setText]=useHubState<string>('runText','')
  const [search,setSearch]=useHubState<string>('runSearch','')
  const [status,setStatus]=useHubState<string>('runStatus','all')
  const [itemId,setItemId]=useHubState<string>('runItem','')
  const query = useMemo(() => ({ page, status, search }), [page, status, search])
  const { data, error, retry } = useLiveQuery(loadRuns, query, 0)
  useEffect(() => {
    if (data) onCount?.(data.pendingCount)
  }, [data, onCount])
  useEffect(() => {
    if (text.trim() === search) return
    const timer = setTimeout(() => { setSearch(text.trim()); setPage(1) }, 250)
    return () => clearTimeout(timer)
  }, [text, search])
  useEffect(() => {
    if (data && !data.items.length && page > 1) setPage(Math.max(1, Math.ceil(data.total / data.pageSize)))
  }, [data, page])
  const [selected, setSelected] = useState<{ id: string; anchor?: HTMLElement }>()
  const openDetail = (run: SmartRoutingRun, anchor?: HTMLElement) => setSelected({ id: run.id, anchor })

  return <>
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <IconTile variant="frame" size="sm" aria-hidden><History /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-h-8 items-center"><FrameTitle role="heading" aria-level={2}>执行记录</FrameTitle></div>
            <FrameDescription>同一事项可能有多轮执行，可在详情中查看完整进展。</FrameDescription>
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <InputGroup className="w-full sm:w-60">
            <InputGroupInput aria-label="搜索执行记录" placeholder="标题、编号、来源等" value={text} maxLength={100} onChange={e => setText(e.target.value)} />
            <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          </InputGroup>
          <Select value={status} onValueChange={value => { setStatus(value); setPage(1) }}>
            <SelectTrigger aria-label="执行状态"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部状态</SelectItem>
              {Object.entries(RUN_STATUS_VIEW).map(([key, view]) => <SelectItem key={key} value={key}>{key === 'ignored' ? '未执行或合并' : view.label}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button type="button" variant="outline" onClick={retry}><RefreshCw data-icon="inline-start" aria-hidden />刷新</Button>
        </div>
      </FrameHeader>
      <FramePanel className="p-0">
        {error || !data ? <div className="p-4"><QueryState label="执行记录" error={error} retry={retry} /></div>
          : data.items.length ? <RunGrid data={data} go={setPage} open={openDetail} />
          : search || status !== 'all' ? <EmptyState icon={<History />} title="没有匹配的记录"
            action={<Button type="button" variant="outline" onClick={() => { setStatus('all'); setText(''); setSearch(''); setPage(1) }}>清空筛选</Button>} />
          : <EmptyState icon={<History />} title="还没有执行记录" desc="通道收到消息后，即使没有命中规则，也能在这里查到原因。" />}
      </FramePanel>
    </Frame>
    {itemId && <Timeline id={itemId} close={() => setItemId('')} refresh={retry} />}
    {selected && <RunDetail id={selected.id} anchor={selected.anchor} closeDetail={() => setSelected(undefined)} setItemId={setItemId} />}
  </>
}

function RunDetail({ id, anchor, closeDetail, setItemId }: {
  id: string; anchor?: HTMLElement; closeDetail: () => void; setItemId: (id: string) => void
}) {
  const { data, error, retry } = useLiveQuery(getSmartRoutingRun, id, 0)
  const detail = data?.run
  const linked = detail?.itemId
  return <Dialog open onOpenChange={open => { if (!open) closeDetail() }}>
    <DialogContent returnFocusTo={() => anchor ?? null} className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader className="shrink-0">
        <DialogTitle className="line-clamp-2 break-all">{detail?.title ?? '执行详情'}</DialogTitle>
        <DialogDescription className="break-all">{detail ? `${detail.source} · ${detail.eventType} · ${formatRoutingTime(detail.receivedAt)}` : ''}</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        {(error || !detail) && <QueryState label="执行详情" error={error} retry={retry} />}
        {!error && detail && <>
          <dl className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">分派方式</dt>
              <dd className="text-sm break-words">{detail.rule?.name ?? detail.ruleName ?? '（没有规则命中）'}{detail.rule && <span className="block break-all">{describeConditions(detail.rule)}</span>}{detail.ruleRevision && detail.rule ? ` · 规则版本 ${detail.ruleRevision.slice(0, 8)}` : ''}</dd></div>
            <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">助手</dt><dd className="text-sm break-words">{detail.agentName ?? '—'}</dd></div>
            <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">本轮执行与当前事项</dt>
              <dd className="flex flex-wrap items-center gap-2"><Status run={detail} />
                </dd></div>
            {detail.threadId && <div><dt className="text-xs text-muted-foreground">关联编号</dt>
              <dd className="break-all">{detail.threadId}</dd></div>}
            {detail.startedAt && <div><dt className="text-xs text-muted-foreground">执行时间</dt>
              <dd className="text-sm">{formatRoutingTime(detail.startedAt)}{detail.finishedAt ? ` 至 ${formatRoutingTime(detail.finishedAt)}` : ' 开始'}</dd></div>}
            {detail.reason && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">处理依据</dt>
              <dd className="text-sm break-all">{routingMessage(detail.reason)}</dd></div>}
            {detail.result && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">处理结果</dt>
              <dd className="text-sm whitespace-pre-wrap break-all">{detail.result}</dd></div>}
            {detail.summary && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">事件摘要</dt>
              <dd className="text-sm whitespace-pre-wrap break-all">{detail.summary}</dd></div>}
            {detail.body && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">事件正文（外部内容，仅供参考）</dt>
              <dd className="text-sm whitespace-pre-wrap break-all">{detail.body}</dd></div>}
            {detail.url && <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">原始链接</dt>
              <dd className="text-sm break-all"><a href={detail.url} target="_blank" rel="noopener noreferrer" className="underline">{detail.url}</a></dd></div>}
            <div className="flex flex-col gap-0.5"><dt className="text-xs text-muted-foreground">事件编号</dt><dd className="font-mono text-xs break-all">{detail.eventId}</dd></div>
          </dl>
        </>}
      </div>
      <DialogFooter className="shrink-0">
        {!error && linked && <Button type="button" variant="outline" onClick={() => { closeDetail(); setItemId(linked) }}>事项进展</Button>}
        <Button type="button" onClick={closeDetail}>关闭</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
