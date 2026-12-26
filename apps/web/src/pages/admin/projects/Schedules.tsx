import { AccountAvatar } from '@/components/account-avatar'
import { projectRequest } from './request'
import { addDays, parseISO } from 'date-fns'
import { useMemo, useState } from 'react'
import { EmptyState } from '@/components/layout'
import { zhCN } from 'date-fns/locale/zh-CN'
import { Check, ChevronDown, Columns3, FolderPlus, ListChecks, Plus, Users } from 'lucide-react'
import { Gantt, type GanttColumn } from '@/components/reui/gantt/gantt'
import { GANTT_COLORS } from '@/components/reui/gantt/gantt-bar'
import {
  GanttNav,
  GanttNavNext,
  GanttNavPrev,
  GanttNavToday,
  GanttScaleSwitcher,
  GanttTitle,
} from '@/components/reui/gantt/gantt-nav'
import { GanttView } from '@/components/reui/gantt/gantt-view'
import { EventCalendar } from '@/components/reui/event-calendar/event-calendar'
import { EventCalendarContent } from '@/components/reui/event-calendar/event-calendar-content'
import {
  EventCalendarNav,
  EventCalendarNavNext,
  EventCalendarNavPrev,
  EventCalendarNavToday,
  EventCalendarTitle,
  EventCalendarViewSwitcher,
} from '@/components/reui/event-calendar/event-calendar-nav'
import { AvatarGroup, AvatarGroupCount } from '@/components/ui/avatar'
import { Badge } from '@/components/reui/badge'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { useIsMobile } from '@/hooks/use-mobile'
import {
  editable,
  dateKey,
  priorities,
  root,
  schedule,
  scheduleChange,
  status,
  taskRows,
  type Editor,
  type Project,
  type Row,
} from './model'

type Props = { refresh: () => Promise<void>; projects: Project[]; edit: (editor: Editor) => void }
const navigation = {
  today: '今天',
  previous: '上一期',
  next: '下一期',
  loading: '加载中',
  allDay: '全天',
  event: '任务',
  events: (n: number) => n + ' 项任务',
  week: (n: number) => '第 ' + n + ' 周',
  goToDate: '选择日期',
  continues: '跨期',
}
const formats = { monthTitle: 'yyyy 年 M 月', dayTitle: 'yyyy 年 M 月 d 日', timeGutter: 'HH:mm', eventTime: 'HH:mm' }
const ganttText = {
  labels: {
    ...navigation,
    durationDays: (n: number) => n + ' 天',
    addTask: '新建任务',
    resources: '名称',
    selectView: '时间刻度',
    zoomIn: '放大',
    zoomOut: '缩小',
    resizePanel: '调整任务栏宽度',
    jumpToBar: (t: string) => '定位到' + t,
    progress: (n: number) => '进度 ' + n + '%',
    scales: { day: '日', week: '周', month: '月', quarter: '季度', year: '年' },
  },
  formats,
}
const calendarText = {
  labels: {
    ...navigation,
    days: (n: number) => n + ' 天',
    addEvent: '新建任务',
    selectView: '切换视图',
    more: (n: number) => '另有 ' + n + ' 项',
    noEvents: '这段时间没有任务',
    toggleDayEvents: (n: number, expanded: boolean) => (expanded ? '折叠' : '展开') + n + ' 项任务',
    eventDetails: (title: string) => title + ' 详情',
    timeFrom: (t: string) => t + ' 起',
    timeUntil: (t: string) => '截至 ' + t,
  },
  viewNames: { day: '日', week: '周', month: '月', agenda: '日程' },
  formats: { ...formats, monthDayHeader: 'EEE', moreDayHeader: 'M 月 d 日', monthCellAriaLabel: 'yyyy 年 M 月 d 日' },
}

function color(project: Project) {
  return GANTT_COLORS[parseInt(project.id.slice(0, 4), 16) % GANTT_COLORS.length].value
}
function useScheduleUpdate(refresh: Props['refresh']) {
  const [busy, setBusy] = useState(false)
  return (change: { event: { data?: Row }; start: Date; end: Date; allDay: boolean; resourceId?: string }) => {
    const row = change.event.data
    if (!row || busy) return false
    const input = scheduleChange(row, change)
    if (!input) return false
    setBusy(true)
    void projectRequest('POST', root + '/tasks/' + row.id + '/actions', {
      action: 'schedule',
      start: input.start,
      due: input.due,
      revision: input.revision,
    })
      .then(
        () => toast.success('排期已更新'),
        (e) => toast.error(e instanceof ApiError ? e.message : '排期更新失败'),
      )
      .finally(async () => {
        await refresh()
        setBusy(false)
      })
    return true
  }
}

function scheduledTask(row: Row) {
  const baseline = row.originalDue ? parseISO(row.originalDue) : undefined
  return {
    ...schedule(row, color(row.project)),
    baselineStart: baseline,
    baselineEnd: baseline,
    readOnly: !editable(row.project) || !row.project.owned || !row.assignee.username,
  }
}

const size = 'h-[calc(100dvh-11.5rem)] min-h-[480px]'
export function ProjectTimeline({ projects, edit, refresh }: Props) {
  const update = useScheduleUpdate(refresh)
  const [hidden, setHidden] = useState(['priority'])
  const [assignee, setAssignee] = useState('')
  const people = useMemo(() => new Map(taskRows(projects).map((t) => [t.assignee.username, t.assignee])), [projects])
  const person = people.has(assignee) ? assignee : ''
  const avatars = [...people].filter(([id]) => id && (!person || person === id))
  const mobile = useIsMobile()
  const { index, resources, events } = useMemo(() => {
    const filtered = !person
      ? projects
      : projects
          .map((p) => {
            const tasks = p.tasks.filter((t) => !t.group && !t.cancelled && t.assignee.username === person)
            const parents = new Set(tasks.map((t) => t.parent))
            return { ...p, tasks: [...tasks, ...p.tasks.filter((t) => parents.has(t.id))] }
          })
          .filter((p) => p.tasks.length)
    const rows = taskRows(filtered)
    return {
      index: new Map(rows.map((t) => [t.id, t])),
      resources: filtered.map((p) => {
        const item = (t: Project['tasks'][number]) => ({ id: t.id, title: (t.milestone ? '◆ ' : '') + t.title })
        const list = p.tasks.filter((t) => !t.cancelled)
        return {
          id: p.id,
          title: p.name,
          children: list
            .filter((t) => !t.parent)
            .map((t) => (t.group ? { ...item(t), children: list.filter((c) => c.parent === t.id).map(item) } : item(t))),
        }
      }),
      events: rows.filter((t) => t.due).map(scheduledTask),
    }
  }, [projects, person])
  const columns: GanttColumn[] = [
    {
      id: 'status',
      title: '状态',
      width: 88,
      render: ({ resource }) => {
        const row = index.get(resource.id)
        return (
          row && (
            <Badge
              radius="full"
              variant={
                row.progress === 100 ? 'success-light' : row.blockedAt ? 'warning-light' : row.ongoing ? 'info-light' : 'outline'
              }
            >
              {row.blockedAt ? '受阻' : status(row)}
            </Badge>
          )
        )
      },
    },
    {
      id: 'assignee',
      title: '负责人',
      width: 78,
      render: ({ resource }) => {
        const row = index.get(resource.id)
        return (
          row && (
            <AccountAvatar size="sm" name={row.assignee.name} avatarRef={row.assignee.avatarRef}
              title={row.assignee.name + ' ' + row.assignee.username} />
          )
        )
      },
    },
    {
      id: 'priority',
      title: '优先级',
      width: 80,
      render: ({ resource }) => {
        const row = index.get(resource.id)
        return row && priorities[row.priority]
      },
    },
    {
      id: 'due',
      title: '截止日期',
      width: 94,
      render: ({ resource }) => {
        const due = index.get(resource.id)?.due
        return due && <span title={due}>{due.slice(5)}</span>
      },
    },
  ]
  const visibleColumns = columns.filter((c) => !hidden.includes(c.id))
  const owned = projects.find((p) => p.owned && editable(p))
  return (
    <Frame spacing="sm" dense>
      <Gantt<Row>
        key={String(mobile)}
        resources={resources}
        events={events}
        defaultScale="month"
        locale={zhCN}
        i18n={ganttText}
        className={size}
        offDays
        barLabel="auto"
        rowCheckboxes={false}
        columns={visibleColumns}
        metrics={mobile ? { minTimelineWidth: 120 } : undefined}
        renderNoResources={() => <EmptyState title="还没有项目" desc="点击新建项目开始排期" />}
        treePanel={
          mobile
            ? { width: 158, minWidth: 120, maxWidth: 220, nameColumnWidth: 158 }
            : { width: 220 + visibleColumns.reduce((n, c) => n + (c.width ?? 0), 0), nameColumnWidth: 220 }
        }
        interactions={{ drag: true, resize: true, selectSlot: false }}
        onEventUpdate={update}
        onEventClick={({ event }) => {
          if (event.data) edit({ type: 'detail', task: event.data })
        }}
        canDropEvent={(change) => !change.resourceId || change.resourceId === change.event.id}
        onResourceClick={({ resource }) => {
          const task = index.get(resource.id)
          if (task) edit({ type: 'detail', task })
        }}
        renderResourceLabel={({ resource }) => {
          const row = index.get(resource.id)
          if (row)
            return (
              <Button
                type="button"
                size="xs"
                className="min-w-0 shrink"
                variant="ghost"
                title={row.title}
                onClick={() => edit({ type: 'detail', task: row })}
              >
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color(row.project) }} />
                <span className="truncate">
                  {row.milestone ? '◆ ' : ''}
                  {row.title}
                </span>
              </Button>
            )
          const p = projects.find((item) => item.id === resource.id)
          if (!p) return <span className="truncate">{resource.title}</span>
          return (
            <div className="flex min-w-0 flex-1 items-center gap-1">
              {p.owned && editable(p) ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="min-w-0 shrink"
                    title={'编辑项目 ' + p.name}
                    onClick={() => edit({ type: 'project', project: p })}
                  >
                    <ListChecks className="hidden sm:block" />
                    <span className="truncate">{p.name}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={'在' + p.name + '新建任务'}
                    onClick={() => edit({ type: 'task', project: p })}
                  >
                    <Plus />
                  </Button>
                </>
              ) : (
                <span className="truncate" title={p.name}>
                  {p.name}
                </span>
              )}
            </div>
          )
        }}
      >
        <GanttNav>
          <GanttNavToday />
          <GanttScaleSwitcher />
          <GanttNavPrev />
          <GanttNavNext />
          <GanttTitle />
          <div className="grow" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" aria-label="筛选负责人" title={people.get(person)?.name || '筛选负责人'}>
                {avatars.length ? (
                  <AvatarGroup>
                    {avatars.slice(0, 4).map(([id, member]) => (
                      <AccountAvatar size="sm" key={id} name={member.name} avatarRef={member.avatarRef} title={member.name} />
                    ))}
                    {avatars.length > 4 && <AvatarGroupCount>+{avatars.length - 4}</AvatarGroupCount>}
                  </AvatarGroup>
                ) : (
                  <Users />
                )}
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onSelect={() => setAssignee('')}>全部负责人{!person && <Check />}</DropdownMenuItem>
              {[...people].map(
                ([id, member]) =>
                  id && (
                    <DropdownMenuItem key={id} onSelect={() => setAssignee(id)}>
                      <AccountAvatar size="sm" name={member.name} avatarRef={member.avatarRef} />
                      <span className="truncate">
                        {member.name} · {id}
                      </span>
                      {id === person && <Check />}
                    </DropdownMenuItem>
                  ),
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="显示列">
                <Columns3 />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>显示列</DropdownMenuLabel>
              {columns.map((c) => (
                <DropdownMenuCheckboxItem
                  key={c.id}
                  checked={!hidden.includes(c.id)}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(on) => setHidden(on ? hidden.filter((id) => c.id !== id) : [...hidden, c.id])}
                >
                  {c.title}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {owned ? (
            <div className="flex items-center gap-1">
              <Button type="button" onClick={() => edit({ type: 'task', project: owned })}>
                <Plus />
                新建任务
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" size="icon" aria-label="更多新建选项">
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => edit({ type: 'project' })}>
                    <FolderPlus />
                    新建项目
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : (
            <Button type="button" size="sm" onClick={() => edit({ type: 'project' })}>
              <FolderPlus />
              新建项目
            </Button>
          )}
        </GanttNav>
        <FramePanel className="flex flex-1 flex-col p-0">
          <GanttView />
        </FramePanel>
      </Gantt>
    </Frame>
  )
}

export function ProjectCalendar({ projects, edit, refresh, go }: Props & { go: (id: string) => void }) {
  const update = useScheduleUpdate(refresh)
  const mobile = useIsMobile()
  const [hidden, setHidden] = useState<string[]>([])
  const visible = useMemo(() => projects.filter((p) => !hidden.includes(p.id)), [projects, hidden])
  const owned = visible.find((p) => p.owned)
  const [only, setOnly] = useState(false)
  const [who, setWho] = useState('')
  const people = new Map(taskRows(visible).map((t) => [t.assignee.username, t.assignee]))
  const person = people.has(who) ? who : ''
  const events = taskRows(visible)
    .filter((t) => t.due && (!only || t.milestone) && (!person || person === t.assignee.username))
    .map(scheduledTask)
  const targets = visible
    .filter((p) => p.target && !only && !person)
    .map((p) => ({
      id: 'target-' + p.id,
      title: '目标日 · ' + p.name,
      start: parseISO(p.target!),
      end: addDays(parseISO(p.target!), 1),
      allDay: true,
      readOnly: true,
      color: color(p),
    }))
  const create = (date?: Date) => {
    if (owned) edit({ type: 'task', project: owned, day: date && dateKey(date) })
  }
  return (
    <Frame spacing="sm" dense>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={only ? 'secondary' : 'outline'} aria-pressed={only} onClick={() => setOnly(!only)}>
          只看里程碑
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline">
              <Users />
              {people.get(person)?.name || '全部负责人'}
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setWho('')}>全部负责人</DropdownMenuItem>
            {[...people].map(
              ([id, member]) =>
                id && (
                  <DropdownMenuItem key={id} onSelect={() => setWho(id)}>
                    <AccountAvatar size="sm" name={member.name} avatarRef={member.avatarRef} />
                    {member.name} · {id}
                  </DropdownMenuItem>
                ),
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <EventCalendar<Row>
        events={[...events, ...targets]}
        locale={zhCN}
        i18n={calendarText}
        key={String(mobile)}
        defaultView={mobile ? 'agenda' : 'month'}
        views={['month', 'week', 'day', 'agenda']}
        weekStartsOn={1}
        fixedWeeks={false}
        className="h-[calc(100dvh-11rem)] min-h-[600px]"
        eventTooltip
        showDayAddButton={!!owned}
        interactions={{ drag: true, resize: true, selectSlot: false }}
        onEventUpdate={update}
        onEventClick={({ event }) => {
          if (event.data) edit({ type: 'detail', task: event.data })
          else if (String(event.id).startsWith('target-')) go(String(event.id).slice(7))
        }}
        onSlotClick={owned ? ({ date }) => create(date) : undefined}
      >
        <EventCalendarNav>
          <EventCalendarNavToday />
          <EventCalendarViewSwitcher />
          <EventCalendarNavPrev />
          <EventCalendarNavNext />
          <EventCalendarTitle />
          <div className="grow" />
          {!!projects.length && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" aria-label="筛选项目">
                  <span className="hidden items-center sm:flex" aria-hidden>
                    {visible.slice(0, 5).map((p) => (
                      <span
                        key={p.id}
                        className="-ms-1 size-3 rounded-full border border-background"
                        style={{ backgroundColor: color(p) }}
                      />
                    ))}
                  </span>
                  {visible.length === projects.length ? '全部项目' : '项目 ' + visible.length + '/' + projects.length}
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel>项目日历</DropdownMenuLabel>
                <DropdownMenuCheckboxItem
                  checked={visible.length === projects.length}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(on) => setHidden(on ? [] : projects.map((p) => p.id))}
                >
                  全部项目
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                {projects.map((p) => (
                  <DropdownMenuCheckboxItem
                    key={p.id}
                    checked={!hidden.includes(p.id)}
                    onSelect={(e) => e.preventDefault()}
                    onCheckedChange={(on) => setHidden(on ? hidden.filter((id) => id !== p.id) : [...hidden, p.id])}
                  >
                    <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color(p) }} />
                    <span className="truncate">{p.name}</span>
                  </DropdownMenuCheckboxItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => edit({ type: 'project' })}>
                  <FolderPlus />
                  新建项目
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {owned ? (
            <Button type="button" onClick={() => create()}>
              <Plus />
              新建任务
            </Button>
          ) : (
            !projects.some((p) => p.owned) && (
              <Button type="button" size="sm" onClick={() => edit({ type: 'project' })}>
                <FolderPlus />
                新建项目
              </Button>
            )
          )}
        </EventCalendarNav>
        <FramePanel className="flex flex-1 flex-col p-0">
          <EventCalendarContent />
        </FramePanel>
      </EventCalendar>
    </Frame>
  )
}
