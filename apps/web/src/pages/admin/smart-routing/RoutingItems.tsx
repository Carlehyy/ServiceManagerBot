import { useMemo, useId } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Bot, CheckCheck, Clock3, CircleAlert, MessagesSquare, MessageCircleQuestion, Inbox, Workflow } from 'lucide-react'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FrameDescription, FramePanel, FrameFooter, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/spinner'
import { formatRoutingTime } from './smartRoutingFlow'
import type { ItemOverview, RoutingItem, SmartRoutingPage } from './smartRoutingApi'

const stages = {
  queued: '排队中', running: '处理中', decision: '待决策', waiting: '等待复查',
  completed: '本轮已处理', blocked: '受阻', closed: '已关闭',
}
type Recent = ItemOverview['recent'][number]

export function ItemStatus({ item, processing }: { processing?: boolean; item: Pick<RoutingItem, 'status'> }) {
  const variant = item.status === 'blocked' ? 'destructive-light' : item.status === 'decision' ? 'warning-light' : 'outline'
  return <Badge variant={variant}>{processing && item.status === 'completed' ? '已处理' : stages[item.status]}</Badge>
}

function ItemIcon({ status }: Pick<RoutingItem, 'status'>) {
  const Icon = { completed: CheckCheck, blocked: CircleAlert, decision: MessageCircleQuestion, waiting: Clock3,
    queued: Inbox, running: Bot, closed: Workflow }[status]
  return <IconTile size="sm" variant={status === 'decision' || status === 'blocked' ? 'soft' : 'outline'} aria-hidden><Icon /></IconTile>
}

function RecentRow({ item, open }: { item: Recent; open: (id: string) => void }) {
  const id = useId()
  return <li className="relative flex min-w-0 items-center gap-2 px-4 py-3 hover:bg-muted/50 focus-within:bg-muted">
    <ItemIcon status={item.status} />
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <Label htmlFor={id} className="cursor-pointer after:absolute after:inset-0 after:z-10">
        <span className="relative z-20 truncate" title={item.title}>{item.title}</span>
      </Label>
      <span className="truncate text-xs text-muted-foreground">{item.source} · {formatRoutingTime(item.updatedAt).slice(5)}</span>
    </div>
    <ItemStatus item={item} />
    <Button type="button" id={id} className="sr-only" aria-label={`查看进展：${item.title}`} onClick={() => open(item.id)}>查看进展</Button>
  </li>
}

export function RecentItems({ overview, open, showAll }: { overview: ItemOverview; open: (id: string) => void; showAll: () => void }) {
  return <Frame dense className={overview.recent.length >= 6 ? 'min-w-0 flex-1' : 'min-w-0'}>
    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <div><FrameTitle role="heading" aria-level={2}>近期事项</FrameTitle><FrameDescription>按更新时间排序</FrameDescription></div>
      <Button type="button" variant="outline" onClick={showAll}>查看全部</Button>
    </FrameHeader>
    <FramePanel className="p-0">
      {overview.recent.length ? <ul aria-label="近期事项" className="divide-y">{overview.recent.map(item => <RecentRow key={item.id} item={item} open={open} />)}</ul>
        : <p className="p-4 text-sm text-muted-foreground">暂无事项</p>}
    </FramePanel>
    <FrameFooter className="flex-row flex-wrap justify-between">
      <span className="text-xs text-muted-foreground">显示 {overview.recent.length} / {overview.all} 件</span>
      {overview.recent.length > 0 && <span className="text-xs text-muted-foreground">点击查看进展</span>}
    </FrameFooter>
  </Frame>
}

function taskProgress(task: NonNullable<RoutingItem['task']>, title: string) {
  const progress = task.cancelled ? '已取消' : (task.blocked ? '受阻 · ' : task.submitted ? '助手已交稿 · 项目进度 ' : '') + task.progress + '%'
  return task.title === title ? `关联任务 · ${progress}` : `${task.title} · ${progress}`
}

function ItemAction({ item, loading, open, process }: {
  item: RoutingItem; loading: boolean; open: (id: string) => void; process: (id: string) => void
}) {
  // Older services omit the flag. The item's detail confirms whether the action is still available.
  const actionable = item.hasAttention ?? (item.status === 'decision' || item.status === 'blocked')
  const label = actionable ? '处理' : '进展'
  return <Button type="button" size="sm" variant={actionable ? 'outline' : 'ghost'} aria-haspopup="dialog" data-item-action={item.id}
    aria-label={`${label}：${item.title}`} aria-busy={loading || undefined} onClick={event => {
      event.stopPropagation()
      if (!loading) (actionable ? process : open)(item.id)
    }}>
    {loading && <Spinner data-icon="inline-start" />}{label}
  </Button>
}

export function ItemGrid({ data, open, process, opening, go }: {
  data: SmartRoutingPage<RoutingItem>; open: (id: string) => void; process: (id: string) => void; opening: string; go: (page: number) => void
}) {
  const { items, total, page, pageSize } = data
  const columns = useMemo<ColumnDef<DataGridFeatures, RoutingItem>[]>(() => [
    { id: 'title', header: '事项', size: 300, cell: ({ row: { original: item } }) =>
      <div className="flex min-w-0 items-center gap-3">
        <ItemIcon status={item.status} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-medium" title={item.title}>{item.title}</span>
          <span className="truncate text-xs text-muted-foreground" title={item.task ? taskProgress(item.task, item.title) : item.summary ?? item.ruleName}>
            {item.task ? taskProgress(item.task, item.title) : item.summary || item.ruleName}
          </span>
        </div>
      </div> },
    { id: 'source', header: '来源', size: 145, cell: ({ row: { original: item } }) =>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate" title={item.source}>{item.source}</span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground"><MessagesSquare aria-hidden className="size-3" />{item.eventCount} 条消息</span>
      </div> },
    { id: 'agent', header: '处理助手', size: 140, cell: ({ row }) =>
      <span className="block truncate" title={row.original.agentName ?? ''}>{row.original.agentName ?? '—'}</span> },
    { id: 'time', header: '时间', size: 152, cell: ({ row: { original: item } }) =>
      <div className="flex flex-col gap-0.5 tabular-nums">
        <span>{formatRoutingTime(item.wakeAt ?? item.updatedAt).slice(5)}</span>
        <span className="text-xs text-muted-foreground">{item.wakeAt ? '下次复查' : '最后更新'}</span>
      </div> },
    { id: 'status', header: '状态', size: 106, cell: ({ row }) => <ItemStatus item={row.original} /> },
    { id: 'actions', header: '操作', size: 80, meta: { headerClassName: 'text-right', cellClassName: 'text-right' },
      cell: ({ row }) => <ItemAction item={row.original} open={open} process={process} loading={opening === row.original.id} /> },
  ], [open, process, opening])
  const pagination = { pageIndex: page - 1, pageSize }
  const table = useTable({
    features: dataGridFeatures, data: items, columns, getRowId: item => item.id,
    manualPagination: true, enableSorting: false, autoResetPageIndex: false, rowCount: total,
    state: { pagination }, onPaginationChange: update => {
      const next = typeof update === 'function' ? update(pagination) : update
      if (next.pageIndex !== page - 1) go(next.pageIndex + 1)
    },
  })
  return <DataGrid table={table} recordCount={total} onRowClick={item => open(item.id)}
    tableLayout={{ width: 'fixed' }} tableClassNames={{ base: 'min-w-[850px]' }}
    i18n={{ labels: { rowsPerPage: '每页', nextPage: '下一页', previousPage: '上一页', goToPage: n => '第 ' + n + ' 页' } }}>
    <div className="hidden @min-[54rem]:block">
      <DataGridScrollArea orientation="horizontal" role="region" aria-label="跟进与结果"><DataGridTable /></DataGridScrollArea>
    </div>
    <ul className="divide-y @min-[54rem]:hidden" aria-label="跟进与结果">
      {items.map(item => <li key={item.id} className="flex min-w-0 flex-col gap-2 p-4">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
          <span className="min-w-0 flex-1 basis-36 wrap-anywhere font-medium">{item.title}</span>
          <ItemStatus item={item} />
        </div>
        {item.task && <p className="truncate text-xs text-muted-foreground">{taskProgress(item.task, item.title)}</p>}
        {item.summary && <p className="line-clamp-2 wrap-anywhere text-muted-foreground">{item.summary}</p>}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
            <span className="truncate">{item.source} · {item.eventCount} 条消息{(item.agentName || item.ruleName) && ` · ${item.agentName || item.ruleName}`}</span>
            <span>{item.wakeAt ? '复查 ' : '更新 '}{formatRoutingTime(item.wakeAt ?? item.updatedAt)}</span>
          </div>
          <ItemAction item={item} open={open} process={process} loading={opening === item.id} />
        </div>
      </li>)}
    </ul>
    {total > pageSize && <div className="border-t p-3"><DataGridPagination sizes={[pageSize]} info="{from}–{to} / {count}" /></div>}
  </DataGrid>
}
