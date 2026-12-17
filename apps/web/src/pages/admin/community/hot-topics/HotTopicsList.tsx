import { useMemo } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { cn } from '@/lib/utils'
import { HotTopicsEmpty } from './HotTopicsStates'
import { TimelineDay, TimelineEntry } from './HotTopicsTimeline'
import { HOT_TOPICS_PAGE_SIZES, type HotTopicItem, type HotTopicsPageSize, type HotTopicsResult } from './hotTopicsApi'
import { formatHotTopicScore, groupHotTopicsByDay, hotTopicBadges, hotTopicsPageNotes, type HotTopicDayEntry } from './hotTopicsFormat'
import { HOT_TOPICS_REVEAL } from './hotTopicsMotion'

const HOT_TOPICS_GRID_I18N = {
  labels: {
    loading: '正在加载',
    empty: '暂无热点话题',
    rowsPerPage: '每页条数',
    previousPage: '上一页',
    nextPage: '下一页',
    goToPage: (page: number) => `转到第 ${page} 页`,
    paginationEllipsis: '…',
  },
}
const HOT_TOPICS_COLUMNS: ColumnDef<DataGridFeatures, HotTopicItem>[] = [{ accessorKey: 'id' }]

function HotTopicCard({ entry }: { entry: HotTopicDayEntry }) {
  const { item, time, clock } = entry
  const summary = item.summary?.trim()
  const badges = hotTopicBadges(item)
  return <TimelineEntry
    clock={time ? <time dateTime={time}>
      <span className="sr-only">{time === item.discoveredAt ? '收录于' : '发布于'}</span>{clock}
    </time> : clock}
    meta={<>
      <span className="min-w-0 [overflow-wrap:anywhere]">{item.sourceName}</span>
      <span className="ml-auto whitespace-nowrap tabular-nums">AI 评分 {formatHotTopicScore(item.score)}</span>
    </>}
  >
    <h3 className="min-w-0">
      <a
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        className="line-clamp-2 text-base font-medium leading-6 text-foreground underline-offset-4 transition-colors duration-150 [overflow-wrap:anywhere] after:absolute after:inset-0 after:z-10 after:content-[''] hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
      >
        {item.title}<span className="sr-only">（在新标签页打开）</span>
      </a>
    </h3>
    {summary && <p className="line-clamp-2 text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]">{summary}</p>}
    {badges.length > 0 && <div className="flex min-w-0 flex-wrap gap-1.5">
      {badges.map(badge => <Badge key={badge.key} variant="outline" className="min-w-0 max-w-full">
        <span className="min-w-0 truncate">{badge.label}</span>
      </Badge>)}
    </div>}
  </TimelineEntry>
}

/** 分页状态跟随请求中的页；总数未确认时只开放到「下一页」这一前沿，不暴露估算出来的深页。 */
export function HotTopicsList({ result, page, pageSize, loading, refreshing, reveal, onPageChange, onPageSizeChange }: {
  result: HotTopicsResult
  page: number
  pageSize: HotTopicsPageSize
  loading: boolean
  refreshing: boolean
  reveal: { key: number, animate: boolean }
  onPageChange: (page: number) => void
  onPageSizeChange: (pageSize: HotTopicsPageSize) => void
}) {
  const pagination = useMemo(() => ({ pageIndex: page - 1, pageSize }), [page, pageSize])
  // 估算总数时把可翻页数限制在当前页 + 1：末页按钮就是「再往前翻一页」，不会跳到不存在的深页。
  const rowCount = result.totalExact ? result.total : (page + 1) * pageSize
  const table = useTable({
    features: dataGridFeatures,
    data: result.items,
    columns: HOT_TOPICS_COLUMNS,
    getRowId: item => item.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount,
    state: { pagination },
    onPaginationChange: updater => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      if (next.pageSize !== pagination.pageSize) {
        onPageSizeChange(next.pageSize as HotTopicsPageSize)
        return
      }
      if (next.pageIndex !== pagination.pageIndex) onPageChange(next.pageIndex + 1)
    },
  })

  const hasItems = result.items.length > 0

  return <>
    <div key={reveal.key} className={cn(reveal.animate && HOT_TOPICS_REVEAL)} aria-busy={loading}>
      <div className={cn('flex min-w-0 flex-col gap-6 transition-opacity duration-150', refreshing && 'opacity-60')}>
        {hasItems
          ? groupHotTopicsByDay(result.items).map(({ day, label, entries }) =>
            <TimelineDay key={day} heading={<h2 tabIndex={-1}>{day ? <time dateTime={day}>{label}</time> : label}</h2>}>
              {entries.map(entry => <HotTopicCard key={entry.item.id} entry={entry} />)}
            </TimelineDay>)
          : <HotTopicsEmpty
            title={result.total > 0 || page > 1 ? '本页暂无内容' : '暂无热点话题'}
            desc={result.total > 0 || page > 1
              ? '这一页没有可展示的动态，可以翻回上一页或稍后重试'
              : '还没有可展示的社区动态，请稍后再来查看'}
          />}
      </div>
    </div>
    <nav aria-label="热点话题分页" className="flex min-w-0 flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
      <div className="flex min-w-0 shrink-0 flex-col gap-1 text-xs text-muted-foreground tabular-nums">
        {hotTopicsPageNotes(result).map(note => <p key={note}>{note}</p>)}
      </div>
      {/* 不给分页传加载态：那会把按钮换成骨架，键盘焦点随之丢失。 */}
      <div className="min-w-0 grow">
        <DataGrid table={table} recordCount={rowCount} i18n={HOT_TOPICS_GRID_I18N}>
          <DataGridPagination
            className="sm:flex-col lg:flex-row"
            sizes={HOT_TOPICS_PAGE_SIZES}
            info={result.totalExact ? '第 {from}–{to} 条' : '第 {from} 条起'}
          />
        </DataGrid>
      </div>
    </nav>
  </>
}