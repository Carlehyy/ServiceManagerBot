import { FrameHeader, FrameTitle } from '@/components/reui/frame'
import { editable, late, projectDay, type Row } from './model'

export function TaskSummary({ rows, title, mine }: { rows: Row[]; title: string; mine?: boolean }) {
  const today = projectDay()
  const open = rows.filter((t) => t.progress < 100 && editable(t.project))
  return (
    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <FrameTitle>{title}</FrameTitle>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
        {!mine && <span>全部待办 {open.length}</span>}
        <span>今天截止 {open.filter((t) => t.due === today).length}</span>
        <span>已逾期 {open.filter((t) => late(t, today)).length}</span>
      </div>
    </FrameHeader>
  )
}
