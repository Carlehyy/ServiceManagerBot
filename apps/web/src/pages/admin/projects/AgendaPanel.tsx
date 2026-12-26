import { lazy, Suspense, useState } from 'react'
import { ArrowLeft, CalendarDays, ChevronDown, ChevronUp } from 'lucide-react'
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { TaskLine } from './TaskLine'
import type { agenda } from './agenda'
import type { Editor, Row } from './model'

const DeliveryWeek = lazy(() => import('./DeliveryWeek').then((m) => ({ default: m.DeliveryWeek })))

type Props = {
  compact: boolean
  selection: string
  week: ReturnType<typeof agenda>
  edit: (editor: Editor) => void
  complete: (row: Row) => void
  pending: boolean
}
export function AgendaPanel({ week, selection, compact, ...actions }: Props) {
  const [date, setDate] = useState('')
  const [expanded, setExpanded] = useState('')
  const selected = week.days.find((day) => day.date === date && day.count)
  if (date && !selected) setDate('')
  const { single } = week
  const chart = week.total > 0 && !single
  const groups = selected
    ? [{ name: selected.label + ' 截止', rows: selected.rows }]
    : week.mine.length
      ? [{ name: '我的待办', rows: week.mine }]
      : []
  const limit = compact && chart ? 0 : 4
  if (!week.total && !groups.length) return null
  return (
    <Frame dense spacing="sm" className="min-w-0">
      <FrameHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <FrameTitle>{week.total ? '近期交付' : '待办事项'}</FrameTitle>
        {single && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={!!selected}
            onClick={() => setDate(selected ? '' : single.date)}
          >
            <CalendarDays />
            {single.label} 截止 · {week.total} 项
          </Button>
        )}
        {chart && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarDays aria-hidden className="size-3.5" />
            未来 7 天（含今天）
          </span>
        )}
      </FrameHeader>
      <FramePanel
        className={
          compact
            ? 'flex flex-col gap-3 min-w-0'
            : chart
              ? 'grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]'
              : 'min-w-0'
        }
      >
        {chart && (
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载交付日程" className="h-48" />}>
            <DeliveryWeek week={week} selected={selected?.date} choose={(next) => setDate(next === date ? '' : next)} />
          </Suspense>
        )}
        <div
          aria-live="polite"
          className={
            compact && chart ? 'min-w-0 border-t pt-2' : chart ? 'flex min-w-0 flex-col gap-4 lg:border-s lg:ps-5' : 'min-w-0'
          }
        >
          {!groups.length && <p className="text-sm text-muted-foreground">暂无个人待办，点日期可查看团队任务</p>}
          {groups.map((group) => (
            <section className="flex min-w-0 flex-col gap-2" key={group.name}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">
                  {group.name} · {group.rows.length}
                </h3>
                {selected && (
                  <div className="flex items-center gap-1">
                    <Button asChild variant="outline" size="xs">
                      <a href={'#calendar/' + selected.date + (selection ? '~' + selection : '')}>
                        <CalendarDays />
                        查看日历
                      </a>
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setDate('')}>
                      <ArrowLeft />
                      返回待办
                    </Button>
                  </div>
                )}
                {!selected && group.rows.length > limit && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={expanded === group.name}
                    onClick={() => setExpanded(expanded === group.name ? '' : group.name)}
                  >
                    {expanded === group.name ? (
                      <>
                        收起
                        <ChevronUp />
                      </>
                    ) : (
                      <>
                        {limit ? '查看全部' : '展开'}
                        <ChevronDown />
                      </>
                    )}
                  </Button>
                )}
              </div>
              {group.rows.slice(0, selected || expanded === group.name ? undefined : limit).map((row) => (
                <TaskLine key={row.id} row={row} {...actions} />
              ))}
            </section>
          ))}
        </div>
      </FramePanel>
    </Frame>
  )
}
