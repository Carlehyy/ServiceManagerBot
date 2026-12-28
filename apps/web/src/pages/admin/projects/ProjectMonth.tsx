import { differenceInCalendarDays, format } from 'date-fns'
import { zhCN } from 'date-fns/locale/zh-CN'
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  EventCalendarContext,
  useEventCalendar,
  useEventCalendarDay,
  useEventCalendarSelector,
} from '@/components/reui/event-calendar/event-calendar'
import { EventCalendarMonthView } from '@/components/reui/event-calendar/event-calendar-month-view'
import type { CalendarEvent } from '@/components/reui/event-calendar/event-calendar-types'
import { Button } from '@/components/ui/button'
import { projectDay, type Row } from './model'
import { monthLayout } from './monthLayout'
import { monthIndex } from './monthOrder'

export const monthClasses = {
  monthBody: 'grid-rows-(--project-weeks)! overflow-y-auto',
  monthCell: '@container/day',
  moreIndicator:
    'shrink-0 font-medium text-primary hover:underline focus-visible:underline @min-[8rem]/day:absolute @min-[8rem]/day:start-1 @min-[8rem]/day:bottom-1',
  morePopover: 'w-[min(26rem,92vw)] max-h-[min(60dvh,var(--radix-popover-content-available-height))]',
}

export function ProjectMonth() {
  const root = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ height: 0, narrow: false })
  useLayoutEffect(() => {
    const body = root.current?.querySelector('[data-slot="event-calendar-month-body"]')
    if (!body) return
    // 8rem 与 moreIndicator 的容器断点一致。窄格将入口放在日期上方，避免与新建按钮重叠。
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
      setSize({ height: body.clientHeight / rem, narrow: body.clientWidth / 7 < 8 * rem + 1 })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [])

  const calendar = useEventCalendar<Row>()
  const range = useEventCalendarSelector((state) => state.visibleRange)
  const source = useEventCalendarSelector(() => calendar.internals.getIndex())
  const today = projectDay()
  const timeZone = calendar.settings.timeZone
  const index = useMemo(() => monthIndex(source, today, timeZone), [source, today, timeZone])
  // 仅月视图和它的弹层共用重排后的索引，保留原日历实例的设置、订阅和拖动行为。
  const month = useMemo(() => ({
    ...calendar,
    get settings() { return calendar.settings },
    internals: { ...calendar.internals, getIndex: () => index },
  }), [calendar, index])
  const lanes = Array<number>(differenceInCalendarDays(range.end, range.start) / 7).fill(0)
  for (const week of index.weekRows) {
    lanes[week.rowIndex] = week.bars.reduce((max, bar) => Math.max(max, (bar.lane ?? 0) + 1), 0)
  }
  const { limit, minimums } = monthLayout(lanes, size.height, size.narrow)
  const rows = minimums.map((height) => 'minmax(' + height + 'rem, 1fr)').join(' ')
  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col" style={{ '--project-weeks': rows } as CSSProperties}>
      <EventCalendarContext.Provider value={month}>
        <EventCalendarMonthView maxEventsPerCell={limit} />
      </EventCalendarContext.Provider>
    </div>
  )
}

export function MoreLabel({ count }: { count: number }) {
  return (
    <span className="block leading-6 tabular-nums">
      <span className="@max-[6rem]/day:sr-only">另有 {count} 项</span>
      <span aria-hidden className="@min-[6rem]/day:hidden">+{count}</span>
    </span>
  )
}

type DayItemsProps = { day: Date; close: () => void; open: (event: CalendarEvent<Row>) => void }

export function DayItems({ day, close, open }: DayItemsProps) {
  // renderMoreContent 仅传入隐藏项。改用日历已筛选、按当地日期切分的完整日程。
  const { segments } = useEventCalendarDay<Row>(day)
  const items = segments.allDay
  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b p-2">
        <span className="text-sm font-semibold">{format(day, 'M 月 d 日 EEEE', { locale: zhCN })}</span>
        <span className="text-xs text-muted-foreground tabular-nums">共 {items.length} 项</span>
      </div>
      <div className="flex min-h-0 flex-col gap-1 overflow-y-auto overscroll-contain p-1">
        {items.map(({ occurrence }) => {
          const { event } = occurrence
          const row = event.data
          const context = row && row.project.name + (row.group ? '' : ' · ' + row.assignee.name)
          return (
            <Button
              type="button"
              key={occurrence.key}
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              title={context ? event.title + ' · ' + context : event.title}
              onClick={() => {
                close()
                open(event)
              }}
            >
              <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: event.color }} />
              <span className={row?.progress === 100 ? 'truncate font-normal text-muted-foreground' : 'truncate'}>
                {event.title}
              </span>
              {row && (
                <span className="ms-auto max-w-2/5 shrink-0 truncate text-xs text-muted-foreground">{row.project.name}</span>
              )}
            </Button>
          )
        })}
      </div>
    </>
  )
}
