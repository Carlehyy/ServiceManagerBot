import { useState } from 'react'
import { ArrowUpRight, CalendarDays, Check, Clock3, ListChecks, Search } from 'lucide-react'
import { EmptyState, PageHead } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { demoPages } from './navigation'
import { Analytics, Trend } from './Analytics'
import { tasks, goals, plans, volume, dateAt } from './sample'

const sections = ['projects', 'calendar', ...demoPages.map((page) => page.key)] as const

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

function Goals() {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {goals.map((goal) => {
        const progress = Math.round((goal.done / goal.total) * 100)
        return (
          <Card key={goal.title}>
            <CardHeader>
              <CardTitle>{goal.title}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="text-2xl font-semibold tabular-nums">{progress}%</span>
                {goal.done} / {goal.total} {goal.unit}
              </div>
              <Progress value={progress} aria-label={goal.title} />
              <p className="text-muted-foreground">
                {goal.owner} · {goal.next}
              </p>
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}

function Plans() {
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      {plans.map((plan) => (
        <Card key={plan.name}>
          <CardHeader>
            <CardTitle>{plan.name}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-muted-foreground">
              {plan.customer} · {plan.owner}
            </p>
            <ol className="flex flex-col gap-4">
              {plan.milestones.map((step, i) => (
                <li key={step} className="flex items-center gap-2">
                  {i < plan.phase ? <Check className="size-4" /> : <Clock3 className="size-4 text-muted-foreground" />}
                  {step}
                  <Badge
                    className="ml-auto"
                    variant={i < plan.phase ? 'success-light' : i === plan.phase ? 'info-light' : 'outline'}
                  >
                    {i < plan.phase ? '已完成' : i === plan.phase ? '进行中' : '未开始'}
                  </Badge>
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

function Accounts({ done }: { done: string[] }) {
  const [query, setQuery] = useState('')
  const rows = plans.filter((p) => [p.customer, p.owner, p.name].some((value) => value.includes(query.trim())))
  return (
    <div className="flex flex-col gap-4">
      <div className="flex max-w-sm items-center gap-2">
        <Search className="size-4 text-muted-foreground" />
        <Input
          aria-label="搜索客户"
          placeholder="客户、负责人或保障计划"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {!rows.length && (
        <EmptyState
          title="未找到客户"
          action={
            <Button type="button" variant="outline" onClick={() => setQuery('')}>
              清空搜索
            </Button>
          }
        />
      )}
      <div className="grid gap-4 lg:grid-cols-3">
        {rows.map((plan) => (
          <Card key={plan.customer}>
            <CardHeader>
              <CardTitle>{plan.customer}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p>服务经理 · {plan.owner}</p>
              <p className="text-muted-foreground">
                {plan.name} · {plan.milestones[plan.phase]}
              </p>
              <ul className="flex flex-col gap-2 border-t pt-3">
                {tasks
                  .filter((t) => t.account === plan.customer)
                  .map((t) => (
                    <li key={t.title} className="flex items-center gap-2">
                      {done.includes(t.title) ? <Check className="size-4" /> : <Clock3 className="size-4" />}
                      {t.title}
                    </li>
                  ))}
              </ul>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  )
}

export function TodoPage() {
  const [view, select] = useHashTabs(sections, 'projects')
  const [done, setDone] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const toggle = (title: string) =>
    setDone((old) => (old.includes(title) ? old.filter((t) => t !== title) : [...old, title]))
  const rows = tasks.filter((t) => !pending || !done.includes(t.title))
  const title = demoPages.find((p) => p.key === view)?.label ?? '待办事项'
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        title={title}
        right={
          <div className="flex items-center gap-2">
            <Badge variant="outline">演示数据</Badge>
            <span className="text-xs text-muted-foreground">刷新后还原</span>
          </div>
        }
      />
      {view === 'overview' && (
        <>
          <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
            {demoPages.slice(1).map(({ key, label, icon: Icon }, i) => (
              <Card key={key} size="sm">
                <CardContent className="flex flex-col gap-3">
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Icon className="size-4" />
                    {label}
                  </div>
                  <span className="text-2xl font-semibold tabular-nums">
                    {[goals.length, volume.at(-1), plans.length, plans.length][i]}
                  </span>
                  <Button type="button" className="self-start" size="sm" variant="ghost" onClick={() => select(key)}>
                    {['本季目标', '今日工单', '执行中', '重点客户'][i]}
                    <ArrowUpRight />
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            <Trend />
            <Card>
              <CardHeader>
                <CardTitle>今日待办</CardTitle>
              </CardHeader>
              <CardContent>
                <TaskList rows={tasks.filter((t) => !t.day)} done={done} toggle={toggle} />
                <Button type="button" size="sm" variant="outline" onClick={() => select('projects')}>
                  全部待办
                  <ArrowUpRight />
                </Button>
              </CardContent>
            </Card>
          </div>
        </>
      )}
      {view === 'analytics' && <Analytics />}
      {view === 'goals' && <Goals />}
      {view === 'plans' && <Plans />}
      {view === 'accounts' && <Accounts done={done} />}
      {(view === 'projects' || view === 'calendar') && (
        <>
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
        </>
      )}
    </div>
  )
}
