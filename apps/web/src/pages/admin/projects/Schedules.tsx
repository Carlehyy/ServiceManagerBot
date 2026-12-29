import { AccountAvatar } from '@/components/account-avatar'
import { scopeFromKey } from './portfolio'
import { dateWarning } from './coordination'
import { calendarRows, dueOn, rangeTitle, scheduleHeading } from './agenda'
import { creationProject } from './taskList'
import { timelineData } from './timeline'
import { useProjectColor } from './useProjectColor'
import { DayItems, monthClasses, MoreLabel, ProjectMonth } from './ProjectMonth'
import { projectRequest } from './request'
import { addDays, parseISO } from 'date-fns'
import { useMemo, useState, useEffect, type RefObject } from 'react'
import { EmptyState } from '@/components/layout'
import { zhCN } from 'date-fns/locale/zh-CN'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Columns3, FilterX, FolderPlus, ListChecks, Plus, Users } from 'lucide-react'
import { Gantt, type GanttColumn } from '@/components/reui/gantt/gantt'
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
import type { CalendarEvent, CalendarView } from '@/components/reui/event-calendar/event-calendar-types'
import {
  EventCalendarNav,
  EventCalendarNavNext,
  EventCalendarNavPrev,
  EventCalendarNavToday,
  EventCalendarTitle,
  EventCalendarToolbar,
  EventCalendarViewSwitcher,
} from '@/components/reui/event-calendar/event-calendar-nav'
import { AvatarGroup, AvatarGroupCount } from '@/components/ui/avatar'
import { Badge } from '@/components/reui/badge'
import { Frame, FramePanel, FrameHeader, FrameTitle } from '@/components/reui/frame'
import { TaskLine } from './TaskLine'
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
  projectDay,
  taskDate,
  late,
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
// Keep numeric day labels legible in the compact month scale. The weekday
// prefix is part of the abbreviated locale token in the installed Gantt.
const compactDates: typeof zhCN = {
  ...zhCN,
  localize: {
    ...zhCN.localize,
    day: (day, options) => options?.width === 'abbreviated' ? '' : zhCN.localize.day(day, options),
  },
}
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
  functions: { formatTitle: scheduleHeading, formatDayRange: rangeTitle },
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
  functions: { formatTitle: scheduleHeading, formatDayRange: rangeTitle },
  viewNames: { day: '日', week: '周', month: '月', agenda: '日程' },
  formats: { ...formats, monthDayHeader: 'EEE', moreDayHeader: 'M 月 d 日', monthCellAriaLabel: 'yyyy 年 M 月 d 日' },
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
        () => {
          const warning = dateWarning(row.project, row, input.due)
          if (warning) toast.warning('排期已更新，' + warning)
          else toast.success('排期已更新')
        },
        (e) => toast.error(e instanceof ApiError ? e.message : '排期更新失败'),
      )
      .finally(async () => {
        await refresh()
        setBusy(false)
      })
    return true
  }
}

function scheduledTask(row: Row, projectColor: string) {
  const baseline = row.originalDue ? parseISO(row.originalDue) : undefined
  return {
    ...schedule(row, projectColor),
    baselineStart: baseline,
    baselineEnd: baseline,
    readOnly: !editable(row.project) || !row.project.owned || !row.assignee.username,
  }
}

export function ProjectTimeline({
  projects,
  edit,
  refresh,
  personal,
  visibleIds,
  assignee = '',
  setAssignee,
  go,
}: Props & {
  personal?: Row[]
  go?: (id: string) => void
  visibleIds?: Set<string>
  assignee?: string
  setAssignee?: (id: string) => void
}) {
  const update = useScheduleUpdate(refresh)
  const color = useProjectColor()
  const [hidden, setHidden] = useState(personal ? ['priority', 'assignee'] : ['priority'])
  const people = useMemo(() => new Map(taskRows(projects).map((t) => [t.assignee.username, t.assignee])), [projects])
  const person = people.has(assignee) ? assignee : ''
  const avatars = [...people].filter(([id]) => id && (!person || person === id))
  const mobile = useIsMobile()
  const { index, parents, resources, events, rates } = useMemo(() => {
    const data = timelineData(projects, personal ? new Set(personal.map(t => t.id)) : visibleIds)
    return { ...data, events: data.scheduled.map((t) => scheduledTask(t, color(t.project))) }
  }, [projects, visibleIds, personal, color])
  const today = projectDay()
  const columns: GanttColumn[] = [
    {
      id: 'status',
      title: '状态',
      width: 110,
      render: ({ resource }) => {
        const row = index.get(resource.id)
        if (!row) {
          const rate = rates.get(resource.id)
          return (
            rate != null && (
              <span className="text-xs tabular-nums" title="按层级等权汇总的进度">
                {rate === 100 ? '已完成' : rate + '%'}
              </span>
            )
          )
        }
        return (
          <Badge variant={row.blockedAt ? 'warning-light' : 'outline'}>
            {status(row)}
            {row.progress > 0 && row.progress < 100 ? ' ' + row.progress + '%' : ''}
          </Badge>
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
        const row = index.get(resource.id) ?? parents.get(resource.id)
        if (!row || (row.group && !row.milestone)) return null
        if (editable(row.project) && late(row, today))
          return (
            <Badge variant="destructive-light" title={row.due}>
              逾期 {row.due.slice(5)}
            </Badge>
          )
        return <span title={taskDate(row)}>{row.due ? row.due.slice(5) : taskDate(row)}</span>
      },
    },
  ]
  const visibleColumns = columns.filter((c) => !hidden.includes(c.id))
  const canCreate = projects.some((p) => p.owned && editable(p))
  const defaultProject = creationProject(projects, '')
  return (
    <Gantt<Row>
      key={String(mobile)}
      resources={resources}
      events={events}
      defaultScale="month"
      // Range buffering can shift the initial viewport away from today on narrow desktops.
      infiniteScroll={false}
      defaultDate={parseISO(today)}
      getSummaryProgress={({ resource }) => rates.get(resource.id) ?? null}
      locale={mobile ? compactDates : zhCN}
      i18n={ganttText}
      className="min-h-0 flex-1"
      offDays
      barLabel="auto"
      rowCheckboxes={false}
      columns={visibleColumns}
      metrics={mobile ? { minTimelineWidth: 120, minRowHeight: 3, unitWidths: { month: 2.625, week: 3 } } : undefined}
      renderNoResources={() => <EmptyState title={visibleIds ? '没有匹配的任务' : '还没有项目'} />}
      treePanel={
        mobile
          ? { width: 142, minWidth: 110, maxWidth: 220, nameColumnWidth: 142 }
          : { width: 220 + visibleColumns.reduce((n, c) => n + (c.width ?? 0), 0), nameColumnWidth: 220 }
      }
      interactions={{ drag: true, resize: true, selectSlot: false }}
      onEventUpdate={update}
      onEventClick={({ event }) => {
        if (event.data) edit({ type: 'detail', task: event.data })
      }}
      canDropEvent={(change) => !change.resourceId || change.resourceId === change.event.id}
      onResourceClick={({ resource }) => {
        const task = index.get(resource.id) ?? parents.get(resource.id)
        if (task) edit({ type: 'detail', task })
      }}
      renderResourceLabel={({ resource }) => {
        const row = index.get(resource.id) ?? parents.get(resource.id)
        if (row)
          return (
            <div className={mobile ? 'flex min-w-0 flex-col items-start' : 'flex min-w-0 items-center gap-1'}>
              <Button
                type="button"
                size="xs"
                className="min-w-0 max-w-full shrink"
                variant="ghost"
                title={row.title}
                onClick={() => edit({ type: 'detail', task: row })}
              >
                {!mobile && <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color(row.project) }} />}
                <span className={mobile && !row.milestone ? 'line-clamp-2 text-start whitespace-normal' : 'truncate'}>{row.title}</span>
              </Button>
              {row.milestone && <Badge variant="info-light">里程碑</Badge>}
            </div>
          )
        const p = projects.find((item) => item.id === resource.id)
        if (!p)
          return (
            <span className="truncate" title={resource.title}>
              {resource.title}
            </span>
          )
        if (go)
          return (
            <div className="flex min-w-0 items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="min-w-0 shrink"
                title={p.name}
                onClick={() => go(p.id)}
              >
                <ListChecks />
                <span className="truncate">{p.name}</span>
              </Button>
              {!personal && p.owned && editable(p) && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={'在' + p.name + '新建任务'}
                  onClick={() => edit({ type: 'task', project: p })}
                >
                  <Plus />
                </Button>
              )}
            </div>
          )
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
        {!personal && setAssignee && (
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
                      <span className="truncate">{member.name} · {id}</span>
                      {id === person && <Check />}
                    </DropdownMenuItem>
                  ),
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label="显示列" title="显示列">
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
        {!personal &&
          (canCreate ? (
            <div className="flex items-center gap-1">
              <Button type="button" onClick={() => edit({ type: 'task', project: defaultProject })}>
                <Plus data-icon="inline-start" />
                新建任务
              </Button>
              {go && (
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
              )}
            </div>
          ) : go && (
            <Button type="button" size="sm" onClick={() => edit({ type: 'project' })}>
              <FolderPlus />
              新建项目
            </Button>
          ))}
      </GanttNav>
      {/* Span both date tiers without shifting the first task away from its bar. */}
      <GanttView className="[&_[data-slot=gantt-tree-header]]:border-b-border [&_[data-slot=gantt-tree-header]>div]:h-full [&_[data-slot=gantt-tree-header]>div]:border-b-0" />
    </Gantt>
  )
}

export type CalendarMemory = {
  date?: Date
  view?: CalendarView
  hidden?: string[]
  only?: boolean
  openOnly?: boolean
  who?: string
  showUnscheduled?: boolean
}

export function ProjectCalendar({
  memory,
  projects,
  edit,
  refresh,
  go,
  complete,
  pending,
  day,
  focusDue,
  scope,
}: Props & {
  go: (id: string) => void
  complete: (row: Row) => void
  pending: boolean
  day?: string
  focusDue: boolean
  scope?: string
  memory: RefObject<CalendarMemory>
}) {
  // A link from the overview has its own scope. Never narrow it with saved filters.
  const [initial] = useState<CalendarMemory>(() => day ? {} : memory.current)
  const update = useScheduleUpdate(refresh)
  const color = useProjectColor()
  const mobile = useIsMobile()
  const [hidden, setHidden] = useState(initial.hidden ?? [])
  const visible = useMemo(() => projects.filter((p) => !hidden.includes(p.id)), [projects, hidden])
  const canCreate = visible.some((p) => p.owned && editable(p))
  const defaultProject = creationProject(visible, '')
  const [only, setOnly] = useState(initial.only ?? false)
  const [openOnly, setOpenOnly] = useState(initial.openOnly ?? false)
  const [showUnscheduled, setShowUnscheduled] = useState(initial.showUnscheduled ?? false)
  const [who, setWho] = useState(initial.who ?? '')
  useEffect(() => {
    if (!day) memory.current = { ...memory.current, hidden, only, openOnly, who, showUnscheduled }
  }, [day, memory, hidden, only, openOnly, who, showUnscheduled])
  const { rows, people, person } = calendarRows(visible, who)
  const matching = rows.filter(
    (t) => (!only || t.milestone) && (!openOnly || t.progress < 100),
  )
  if (day && focusDue) {
    const suffix = scope ? '~' + scope : ''
    const due = dueOn(matching, day)
    const date = parseISO(day)
    return (
      <Frame spacing="sm" dense className="min-w-0">
        <FrameHeader className="flex flex-row flex-wrap items-center gap-2">
          <Button asChild size="icon-sm" variant="ghost">
            <a href={'#calendar/' + dateKey(addDays(date, -1)) + suffix} aria-label="前一天">
              <ChevronLeft />
            </a>
          </Button>
          <FrameTitle>
            {day} 截止 · {due.length} 项待办
          </FrameTitle>
          <Button asChild size="icon-sm" variant="ghost">
            <a href={'#calendar/' + dateKey(addDays(date, 1)) + suffix} aria-label="后一天">
              <ChevronRight />
            </a>
          </Button>
          {scope && (
            <Button asChild variant="outline" size="xs">
              <a href={'#overview/' + scope}>{scopeFromKey(scope).title}</a>
            </Button>
          )}
          <div className="grow" />
          <Button asChild size="sm" variant="outline">
            <a href={'#calendar/full-' + day}>查看完整日历</a>
          </Button>
          {canCreate && (
            <Button size="sm" type="button" onClick={() => edit({ type: 'task', project: defaultProject, day, fromCalendar: true })}>
              <Plus />
              新建任务
            </Button>
          )}
        </FrameHeader>
        <FramePanel className="flex min-w-0 flex-col gap-3">
          {due.length ? (
            due.map((row) => <TaskLine hideDue key={row.id} row={row} pending={pending} complete={complete} edit={edit} />)
          ) : (
            <EmptyState title="当天没有待办截止" />
          )}
        </FramePanel>
      </Frame>
    )
  }
  const unscheduled = matching.filter((t) => !t.due && t.progress < 100)
  const events = matching
    .filter((t) => t.due)
    .map((t) => {
      const event = scheduledTask(t, color(t.project))
      const flag = t.progress === 100 ? '已完成 · ' : t.blockedAt ? '受阻 · ' : late(t, projectDay()) ? '已逾期 · ' : ''
      return { ...event, title: flag + event.title }
    })
  const targets = visible
    .filter((p) => p.target && !only && !person && !openOnly)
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
    if (canCreate) edit({ type: 'task', project: defaultProject, day: date && dateKey(date), milestone: only, fromCalendar: true, suggested: people.get(person) })
  }
  const openEvent = (event: CalendarEvent<Row>) => {
    if (event.data) edit({ type: 'detail', task: event.data })
    else if (event.id.startsWith('target-')) go(event.id.slice(7))
  }
  return (
    <Frame spacing="sm" dense className="min-w-0 flex-1">
      <EventCalendar<Row>
        events={[...events, ...targets]}
        locale={zhCN}
        i18n={calendarText}
        classNames={monthClasses}
        renderEvent={({ view, occurrence: { event } }) =>
          view === 'month' && event.data?.progress === 100 ? (
            <>
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />
              <span className="truncate text-muted-foreground">{event.title}</span>
            </>
          ) : null
        }
        renderMoreIndicator={({ count }) => <MoreLabel count={count} />}
        renderMoreContent={({ day, close }) => <DayItems day={day} close={close} open={openEvent} />}
        scrollbars={mobile ? 'native' : 'custom'}
        renderAgendaEvent={({ occurrence: { event }, segment }) => {
          const row = event.data
          return (
            <>
              <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: event.color }} />
              <span className="flex min-w-0 flex-col">
                <span className="truncate">{row ? row.title : event.title}</span>
                {row && (
                  <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground sm:hidden">
                    <span className="truncate">{row.project.name}</span>
                    {!row.group && <span className="max-w-1/2 shrink-0 truncate">· {row.assignee.name}</span>}
                  </span>
                )}
              </span>
              {row?.milestone && <Badge variant="info-light">里程碑</Badge>}
              {row && (row.progress === 100 ? <Badge variant="success-light">已完成</Badge> :
                row.blockedAt ? <Badge variant="warning-light">受阻</Badge> :
                late(row, projectDay()) ? <Badge variant="destructive-light">已逾期</Badge> : null)}
              {row && (
                <>
                  <span className="hidden min-w-0 truncate text-muted-foreground sm:inline">
                    {row.project.name}{!row.group && ' · ' + row.assignee.name}
                  </span>
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                    {!segment.isEnd && '跨日 · '}{row.due === projectDay() ? '今天截止' : row.due.slice(5) + ' 截止'}
                  </span>
                </>
              )}
            </>
          )
        }}
        key={String(mobile)}
        defaultDate={initial.date ?? parseISO(day || projectDay())}
        defaultView={initial.view ?? (mobile ? 'agenda' : 'month')}
        onDateChange={date => { if (!day) memory.current.date = date }}
        onViewChange={view => { if (!day) memory.current.view = view }}
        views={['month', 'week', 'day', 'agenda']}
        weekStartsOn={1}
        fixedWeeks={false}
        navButtonSize="default"
        className="flex-1"
        eventTooltip
        showDayAddButton={canCreate}
        interactions={{ drag: true, resize: true, selectSlot: false }}
        onEventUpdate={update}
        onEventClick={({ event }) => openEvent(event)}
        onSlotClick={canCreate ? ({ date }) => create(date) : undefined}
      >
        <EventCalendarNav className="@container shrink-0 gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <EventCalendarNavToday type="button" />
            <EventCalendarViewSwitcher type="button" />
            <EventCalendarNavPrev type="button" />
            <EventCalendarNavNext type="button" />
            <EventCalendarTitle />
          </div>
          <EventCalendarToolbar className="min-w-0 grow flex-wrap justify-end @max-[66rem]:gap-1">
            <Button
              type="button"
              variant={openOnly ? 'secondary' : 'outline'}
              aria-pressed={openOnly}
              onClick={() => setOpenOnly(!openOnly)}
            >
              {openOnly && <Check />}只看待办
            </Button>
            <Button
              type="button"
              variant={only ? 'secondary' : 'outline'}
              aria-pressed={only}
              onClick={() => setOnly(!only)}
            >
              {only && <Check />}只看里程碑
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" className="max-w-44">
                  <Users data-icon="inline-start" className="@max-[66rem]:hidden" />
                  <span className="truncate">{people.get(person)?.name || '全部负责人'}</span>
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuItem onSelect={() => setWho('')}>全部负责人{!person && <Check />}</DropdownMenuItem>
                {[...people].map(
                  ([id, member]) =>
                    id && (
                      <DropdownMenuItem key={id} onSelect={() => setWho(id)}>
                        <AccountAvatar size="sm" name={member.name} avatarRef={member.avatarRef} />
                        <span className="truncate">{member.name} · {id}</span>
                        {id === person && <Check />}
                      </DropdownMenuItem>
                    ),
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {!!projects.length && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" aria-label="筛选项目">
                    <span className="hidden items-center @min-[66rem]:flex" aria-hidden>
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
                  <DropdownMenuLabel>筛选项目</DropdownMenuLabel>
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
            {unscheduled.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                aria-expanded={showUnscheduled}
                onClick={() => setShowUnscheduled(!showUnscheduled)}
              >
                待排期 · {unscheduled.length}
                <ChevronDown className={showUnscheduled ? 'rotate-180' : undefined} />
              </Button>
            )}
            {(only || openOnly || person || visible.length !== projects.length) && (
              <Button
                type="button"
                variant="ghost"
                title="清除筛选"
                onClick={() => {
                  setOnly(false)
                  setOpenOnly(false)
                  setWho('')
                  setHidden([])
                }}
              >
                <FilterX className="@min-[66rem]:hidden" aria-hidden />
                <span className="@max-[66rem]:sr-only">清除筛选</span>
              </Button>
            )}
            {canCreate ? (
              <Button type="button" onClick={() => create()}>
                <Plus data-icon="inline-start" className="@max-[66rem]:hidden" />
                新建任务
              </Button>
            ) : (
              !projects.some((p) => p.owned) && (
                <Button type="button" onClick={() => edit({ type: 'project' })}>
                  <FolderPlus />
                  新建项目
                </Button>
              )
            )}
          </EventCalendarToolbar>
        </EventCalendarNav>
        {showUnscheduled && unscheduled.length > 0 && (
          <FramePanel fit className="flex max-h-48 min-w-0 shrink-0 flex-col gap-3 overflow-y-auto">
            {unscheduled.map((row) => (
              <TaskLine key={row.id} row={row} pending={pending} complete={complete} edit={edit}>
                {row.project.owned && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => edit({ type: 'task', project: row.project, task: row })}
                  >
                    安排日期
                  </Button>
                )}
              </TaskLine>
            ))}
          </FramePanel>
        )}
        {/* 六周月历至少给每周留出一条任务和日期的位置。 */}
        <FramePanel className="flex shrink-0 basis-104 flex-col p-0">
          <EventCalendarContent components={{ month: ProjectMonth }} />
        </FramePanel>
      </EventCalendar>
    </Frame>
  )
}
