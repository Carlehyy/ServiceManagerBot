import { Person } from './MemberPicker'
import { Diamond } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { editable, late, parentTitle, phaseNames, projectDay, status, taskDate, type Editor, type Row } from './model'

type Props = {
  row: Row
  edit: (editor: Editor) => void
  complete: (row: Row) => void
  pending: boolean
  inProject?: boolean
  hideDue?: boolean
  children?: React.ReactNode
}

// A task can appear in the project, the personal list or the coordination queue.
export function TaskLine({ row, edit, complete, pending, inProject, hideDue, children }: Props) {
  const today = projectDay()
  const done = row.progress === 100
  const date =
    done && row.completedAt
      ? projectDay(new Date(row.completedAt)) + ' 完成'
      : row.due === today
        ? '今天截止'
        : row.due
          ? taskDate(row) + ' 截止'
          : taskDate(row)
  const context = [row.project.name, parentTitle(row)].filter(Boolean).join(' · ')
  return (
    <div className="flex min-w-0 items-center gap-2">
      {row.mine && editable(row.project) && (
        <Checkbox
          className="rounded-full"
          aria-label={(done ? '取消完成 ' : '完成 ') + row.title}
          checked={done}
          disabled={pending}
          onCheckedChange={() => complete(row)}
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-w-full"
            title={row.title}
            onClick={() => edit({ type: 'detail', task: row })}
          >
            {row.milestone && <Diamond aria-label="里程碑" />}
            <span className={done ? 'truncate text-muted-foreground line-through' : 'truncate'}>{row.title}</span>
          </Button>
          {row.blockedAt && <Badge variant="warning-light">受阻</Badge>}
          {editable(row.project) && late(row, today) && (
            <Badge variant={row.blockedAt ? 'outline' : 'destructive-light'}>已逾期</Badge>
          )}
          {done ? (
            <Badge variant="outline">已完成</Badge>
          ) : row.progress > 0 ? (
            <span className="text-xs tabular-nums">{row.progress}%</span>
          ) : row.ongoing && !row.blockedAt ? (
            <Badge variant="outline">{status(row)}</Badge>
          ) : null}
          {!inProject && row.project.phase && !editable(row.project) && (
            <Badge variant="secondary">{phaseNames[row.project.phase]}</Badge>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {!inProject && <span className="truncate" title={context}>{context}</span>}
          {(inProject || !row.mine) && <Person member={row.assignee} />}
          {(!hideDue || done) && <span>{date}</span>}
        </div>
        {row.reason && <span className="line-clamp-2 wrap-anywhere text-sm">{row.reason}</span>}
      </div>
      {children}
    </div>
  )
}
