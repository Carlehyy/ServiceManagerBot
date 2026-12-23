import { useState } from 'react'
import { CalendarDays, ListChecks } from 'lucide-react'
import { EmptyState, PageHead } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { tasks, dateAt } from './sample'

const sections = ['projects', 'calendar'] as const

function TaskList({ rows, done, toggle }: { rows: typeof tasks; done: string[]; toggle: (title: string) => void }) {
  return (
    <ul className="divide-y">
      {rows.map((task) => (
        <li key={task.title} className="flex items-center gap-3 py-3">
          <Checkbox
            aria-label={task.title}
            checked={done.includes(task.title)}
            onCheckedChange={() => toggle(task.title)}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className={done.includes(task.title) ? 'text-muted-foreground line-through' : 'font-medium'}>
              {task.title}
            </span>
            <span className="text-xs text-muted-foreground">
              {task.account} · {task.owner}
            </span>
          </div>
          {task.urgent && !done.includes(task.title) && <Badge variant="warning-light">优先</Badge>}
          <span className="text-xs text-muted-foreground tabular-nums">
            {task.day ? dateAt(task.day) : '今天'} {task.time}
          </span>
        </li>
      ))}
    </ul>
  )
}

function Schedule({ rows, done, toggle }: Parameters<typeof TaskList>[0]) {
  const [day, setDay] = useState(0)
  const selected = rows.filter((t) => t.day === day)
  return (
    <Card>
      <CardHeader>
        <CardTitle>未来七天</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-7 gap-1" aria-label="选择日期">
          {Array.from({ length: 7 }, (_, i) => {
            const count = rows.filter((t) => t.day === i).length
            return (
              <div key={i} className="flex flex-col items-center gap-2">
                <Button
                  type="button"
                  variant={i === day ? 'default' : 'ghost'}
                  className="w-full"
                  aria-label={dateAt(i)}
                  aria-pressed={i === day}
                  onClick={() => setDay(i)}
                >
                  {i === 0 ? (
                    '今天'
                  ) : (
                    <>
                      <span className="hidden sm:inline">{dateAt(i)}</span>
                      <span className="sm:hidden">{dateAt(i).split('月')[1].slice(0, -1)}</span>
                    </>
                  )}
                </Button>
                <span className="text-xs text-muted-foreground">{count} 项</span>
              </div>
            )
          })}
        </div>
        <div className="border-t pt-4">
          <h2 className="font-medium">{dateAt(day)}</h2>
          {selected.length ? (
            <TaskList rows={selected} done={done} toggle={toggle} />
          ) : (
            <p className="py-6 text-center text-muted-foreground">当天没有符合条件的待办</p>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

export function TodoPage() {
  const [view, select] = useHashTabs(sections, 'projects')
  const [done, setDone] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const toggle = (title: string) =>
    setDone((old) => (old.includes(title) ? old.filter((t) => t !== title) : [...old, title]))
  const rows = tasks.filter((t) => !pending || !done.includes(t.title))
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        title="待办事项"
        right={
          <div className="flex items-center gap-2">
            <Badge variant="outline">演示数据</Badge>
            <span className="text-xs text-muted-foreground">刷新后还原</span>
          </div>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs value={view} onValueChange={(key) => select(key === 'calendar' ? 'calendar' : 'projects')}>
          <TabsList aria-label="待办视图">
            <TabsTrigger value="projects">
              <ListChecks />
              项目清单
            </TabsTrigger>
            <TabsTrigger value="calendar">
              <CalendarDays />
              日历展示
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button
          type="button"
          size="sm"
          variant={pending ? 'secondary' : 'outline'}
          aria-pressed={pending}
          onClick={() => setPending(!pending)}
        >
          只看未完成 ({tasks.length - done.length})
        </Button>
      </div>
      {!rows.length ? (
        <EmptyState
          title="待办已全部完成"
          action={
            <Button type="button" variant="outline" onClick={() => setPending(false)}>
              查看全部
            </Button>
          }
        />
      ) : view === 'projects' ? (
        <Card>
          <CardContent>
            <TaskList rows={rows} done={done} toggle={toggle} />
          </CardContent>
        </Card>
      ) : (
        <Schedule rows={rows} done={done} toggle={toggle} />
      )}
    </div>
  )
}
