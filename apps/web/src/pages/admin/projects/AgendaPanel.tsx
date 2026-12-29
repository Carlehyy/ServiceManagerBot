import { lazy, Suspense, useState } from 'react'
import { CalendarDays } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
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
  const selected = week.days.find((day) => day.date === date && day.count)
  if (date && !selected) setDate('')
  const calendar = '#calendar/' + (date || week.days[0].date) + (selection ? '~' + selection : '')
  return (
    <Card size="sm" className="min-w-0">
      <CardContent className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
          <CardTitle>近期交付</CardTitle>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarDays aria-hidden className="size-3.5" />
            未来 7 天（含今天）
          </span>
        </div>
        {week.total ? (
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载交付日程" className="h-33" />}>
            <DeliveryWeek week={week} selected={selected?.date} choose={setDate} />
          </Suspense>
        ) : (
          <div className="flex min-h-33 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
            <p>未来 7 天暂无待交付任务</p>
            {!!week.projects.length && (
              <Button asChild variant="outline" size="sm">
                <a href={calendar}>查看日历</a>
              </Button>
            )}
          </div>
        )}
      </CardContent>
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setDate('')
        }}
      >
        {selected && (
          <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-md">
            <DialogHeader className="shrink-0">
              <DialogTitle>
                {selected.date} 截止 · {selected.count} 项
              </DialogTitle>
              <DialogDescription>
                普通任务 {selected.ordinary} 项，里程碑 {selected.milestones} 项
              </DialogDescription>
            </DialogHeader>
            <div className="-mx-1 flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-1">
              {selected.rows.map((row) => (
                <TaskLine key={row.id} row={row} {...actions} hideDue />
              ))}
            </div>
            <DialogFooter className="shrink-0 flex-row justify-end">
              <Button asChild variant="outline">
                <a href={calendar}>
                  <CalendarDays data-icon="inline-start" aria-hidden />
                  查看日历
                </a>
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Card>
  )
}
