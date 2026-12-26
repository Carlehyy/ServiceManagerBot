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
  selection: string
  week: ReturnType<typeof agenda>
  edit: (editor: Editor) => void
  complete: (row: Row) => void
  pending: boolean
}
export function AgendaPanel({ week, selection, ...actions }: Props) {
  const [date, setDate] = useState('')
  const [expanded, setExpanded] = useState(false)
  const selected = week.days.find((day) => day.date === date && day.count)
  if (date && !selected) setDate('')
  const chart = week.total > 0
  const rows = selected?.rows ?? week.mine
  const limit = chart ? 0 : 4
  return (
    <Frame dense spacing="sm" className="min-w-0">
      <FrameHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <FrameTitle>近期交付</FrameTitle>
        {chart && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarDays aria-hidden className="size-3.5" />
            未来 7 天（含今天）
          </span>
        )}
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-3">
        {chart ? (
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载交付日程" className="h-48" />}>
            <DeliveryWeek week={week} selected={selected?.date} choose={(next) => setDate(next === date ? '' : next)} />
          </Suspense>
        ) : (
          <p className="text-sm text-muted-foreground">未来 7 天暂无待交付任务</p>
        )}
        <div aria-live="polite" hidden={!chart && !rows.length} className={chart ? 'min-w-0 border-t pt-2' : 'min-w-0'}>
          {chart && !rows.length && <p className="text-sm text-muted-foreground">暂无个人待办，点日期可查看团队任务</p>}
          {!!rows.length && (
            <section className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">
                  {selected ? selected.label + ' 截止' : '我的待办'} · {rows.length}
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
                {!selected && rows.length > limit && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={expanded}
                    onClick={() => setExpanded(!expanded)}
                  >
                    {expanded ? (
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
              {rows.slice(0, selected || expanded ? undefined : limit).map((row) => (
                <TaskLine key={row.id} row={row} {...actions} />
              ))}
            </section>
          )}
        </div>
      </FramePanel>
    </Frame>
  )
}
