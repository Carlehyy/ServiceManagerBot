import type { ReactNode } from 'react'
import { CalendarDays } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'

/** 日期和时间轴由正文与首载骨架共用。 */
export function TimelineDay({ heading, children }: { heading: ReactNode, children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-3">
    <div className="flex items-center gap-2 text-base font-semibold">
      <CalendarDays aria-hidden="true" className="size-4 text-muted-foreground" />
      {heading}
    </div>
    <ol className="flex min-w-0 flex-col">{children}</ol>
  </div>
}

/** 连线只连接同一天的相邻节点；整卡链接的定位边界是 Card，不含左侧时间。 */
export function TimelineEntry({ clock, meta, children }: {
  clock: ReactNode
  meta: ReactNode
  children: ReactNode
}) {
  return <li className="group/entry flex min-w-0 gap-3 pb-3 last:pb-0">
    <div className="hidden w-11 shrink-0 justify-end pt-3 text-xs font-medium tabular-nums sm:flex">{clock}</div>
    <div aria-hidden="true" className="relative flex w-2 shrink-0 justify-center">
      <span className="absolute top-5 -bottom-8 w-px bg-border group-last/entry:hidden" />
      <span className="relative mt-4 size-2 rounded-full bg-primary ring-4 ring-background" />
    </div>
    <Card size="sm" className="relative min-w-0 flex-1">
      <CardContent className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <div className="font-medium tabular-nums sm:hidden">{clock}</div>
          {meta}
        </div>
        {children}
      </CardContent>
    </Card>
  </li>
}
