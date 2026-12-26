import { projectRequest } from './request'
import { lazy, useRef, useEffect, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, Diamond, Ellipsis, Plus, ListChecks, Folder, ChartNoAxesGantt } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Field, FieldLabel, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Completion } from './ProjectHome'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { completionRate } from './timeline'
import { TaskLine } from './TaskLine'
import { TaskMenu } from './TaskMenu'
import {
  AlertDialog,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { MemberPicker, Person } from './MemberPicker'
import { Files, History } from './Records'
import {
  root,
  taskRows,
  editable,
  dueOrder,
  phaseNames,
  summarize,
  type Row,
  type Editor,
  type Project,
  type ProjectWorkspace,
} from './model'

const Timeline = lazy(() => import('./Schedules').then((m) => ({ default: m.ProjectTimeline })))
type Props = {
  data: ProjectWorkspace
  edit: (e: Editor) => void
  refresh: () => Promise<void>
  complete: (row: Row) => void
  pending: boolean
  go: (id: string) => void
}
function ProjectFacts({ p, stats }: { p: Project; stats: ReturnType<typeof summarize> }) {
  const current = editable(p)
  const beyond = current && p.target && p.tasks.some((t) => !t.group && !t.cancelled && t.progress < 100 && t.due > p.target!)
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Person member={p.owner} />
      <span>{phaseNames[p.phase ?? 'planning']}</span>
      {current && !!stats.overdue && <Badge variant="destructive-light">{stats.overdue} 项逾期</Badge>}
      {current && !!stats.blocked && <Badge variant={stats.overdue ? 'outline' : 'warning-light'}>{stats.blocked} 项受阻</Badge>}
      {p.target && (
        <span>
          {beyond ? '排期超出目标日' : '目标日'} · {p.target}
        </span>
      )}
    </div>
  )
}

function ProjectRow({ p, go, edit }: { p: Project } & Pick<Props, 'go' | 'edit'>) {
  const stats = p.summary ?? summarize(p.tasks)
  const current = editable(p)
  const next = current && p.tasks.find((t) => t.id === stats.nextMilestone)
  const action = stats.ready ? '去结项' : stats.total ? '查看任务' : '添加任务'
  return (
    <div className="grid min-w-0 items-center gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1fr)] lg:gap-8">
      <div className="flex min-w-0 flex-col items-start gap-1">
        <Button type="button" size="sm" className="max-w-full" variant="ghost" title={p.name} onClick={() => go(p.id)}>
          <Folder />
          <span className="truncate">{p.name}</span>
          <ChevronRight />
        </Button>
        <ProjectFacts p={p} stats={stats} />
      </div>
      <Completion name={p.name} stats={stats} />
      <div className="flex min-w-0 flex-col items-start gap-1 text-xs text-muted-foreground empty:hidden sm:col-span-2 lg:col-span-1">
        {!!stats.milestones && (
          <span>
            里程碑 {stats.achieved}/{stats.milestones}
          </span>
        )}
        {next && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-w-full"
              title={next.title}
              onClick={() => edit({ type: 'detail', task: { ...next, project: p } })}
            >
              <Diamond />
              <span className="truncate">{next.title}</span>
              <span className="tabular-nums">{next.due}</span>
              <ChevronRight />
            </Button>
          </>
        )}
        {current && !next && stats.nextDue && <span>近期截止 · {stats.nextDue}</span>}
        {current && !stats.nextDue && p.owned && (
          <Button type="button" size="sm" variant="outline" onClick={() => go(p.id)}>
            {action}
            <ChevronRight />
          </Button>
        )}
        {current && stats.ready && !p.owned && <span>等待创建人结项</span>}
      </div>
    </div>
  )
}
function Directory({ projects, go, edit }: { projects: Project[] } & Pick<Props, 'go' | 'edit'>) {
  return (
    <Frame dense spacing="sm">
      <FrameHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <FrameTitle>全部项目</FrameTitle>
        <Button type="button" size="sm" onClick={() => edit({ type: 'project' })}>
          <Plus />
          新建项目
        </Button>
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-4">
        {projects.map((p) => (
          <ProjectRow key={p.id} p={p} go={go} edit={edit} />
        ))}
      </FramePanel>
    </Frame>
  )
}
export function Projects(props: Props & { selected: string }) {
  const [timeline, setTimeline] = useState(false)
  const project = props.data.projects.find((p) => p.id === props.selected)
  if (project) return <Detail key={project.id} p={project} {...props} />
  return (
    <>
      <Tabs value={timeline ? 'timeline' : 'list'} onValueChange={(v) => setTimeline(v === 'timeline')}>
        <TabsList aria-label="项目布局">
          <TabsTrigger value="list">
            <ListChecks />
            项目列表
          </TabsTrigger>
          <TabsTrigger value="timeline">
            <ChartNoAxesGantt />
            跨项目甘特图
          </TabsTrigger>
        </TabsList>
      </Tabs>
      {timeline ? (
        <Timeline go={props.go} projects={props.data.projects.filter(editable)} refresh={props.refresh} edit={props.edit} />
      ) : (
        <Directory {...props} projects={props.data.projects} />
      )}
    </>
  )
}
function QuickAdd({ p, data, refresh }: { p: Project } & Pick<Props, 'data' | 'refresh'>) {
  const input = useRef<HTMLInputElement>(null)
  const refocus = useRef(false)
  const [title, setTitle] = useState('')
  const [who, setWho] = useState(data.me)
  const [due, setDue] = useState('')
  const [more, setMore] = useState(false)
  const [description, setDescription] = useState('')
  const [start, setStart] = useState('')
  const [milestone, setMilestone] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!busy && refocus.current) {
      refocus.current = false
      input.current?.focus()
    }
  }, [busy])
  async function submit() {
    if (!title.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await projectRequest('POST', root + '/' + p.id + '/tasks', {
        projectRevision: p.revision,
        title,
        assignee: who.username,
        start,
        due,
        priority: 'normal',
        description,
        milestone,
      })
      setTitle('')
      setWho(data.me)
      setDue('')
      setDescription('')
      setStart('')
      setMilestone(false)
      setMore(false)
      await refresh()
      refocus.current = true
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '添加失败，请重试')
      await refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="flex min-w-0 flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <fieldset
        disabled={busy}
        className="grid min-w-0 items-end gap-2 grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,1fr)_15rem_10rem_auto]"
      >
        <Field className="col-span-2 lg:col-span-1">
          <FieldLabel htmlFor="quick-add">添加任务</FieldLabel>
          <Input
            ref={input}
            id="quick-add"
            autoFocus={!p.tasks.length}
            maxLength={160}
            placeholder="输入任务名称，回车添加"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field className="col-span-2 lg:col-span-1">
          <FieldLabel htmlFor="assignee">负责人</FieldLabel>
          <MemberPicker value={who} change={setWho} me={data.me} />
        </Field>
        <Field>
          <FieldLabel htmlFor="quick-due">截止日期{start || milestone ? '（必填）' : ''}</FieldLabel>
          <Input
            id="quick-due"
            type="date"
            required={!!start || milestone}
            min={start || '1900-01-01'}
            max="9999-12-31"
            value={due}
            onChange={(e) => setDue(e.target.value)}
          />
        </Field>
        <Button disabled={busy || !title.trim()} type="submit">
          <Plus />
          添加
        </Button>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <FieldLabel htmlFor="quick-milestone">
          <Checkbox id="quick-milestone" disabled={busy} checked={milestone} onCheckedChange={(v) => setMilestone(v === true)} />
          设为里程碑
        </FieldLabel>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="self-start"
          aria-expanded={more}
          onClick={() => setMore(!more)}
        >
          {more ? '收起选项' : '更多选项'}
        </Button>
      </div>
      <fieldset disabled={busy} hidden={!more} className="flex min-w-0 flex-col gap-2">
        <Field>
          <FieldLabel htmlFor="quick-start">开始日期</FieldLabel>
          <Input id="quick-start" type="date" value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="quick-details">任务说明</FieldLabel>
          <Textarea id="quick-details" maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </fieldset>
      {who.username !== data.me.username && (
        <span className="text-xs text-muted-foreground">对方将能查看项目所有任务、动态和共享资料</span>
      )}
      {milestone && !due && (
        <span role="status" className="text-xs text-muted-foreground">
          请选定交付日期，完成任务时自动达成里程碑
        </span>
      )}
      {error && <FieldError>{error}</FieldError>}
    </form>
  )
}

const labels = { pause: '暂停', resume: '恢复', close: '结项', reopen: '重开', terminate: '终止' }
function Detail({ p, ...props }: Props & { p: Project }) {
  const { go, edit, refresh } = props
  const [view, setView] = useState('list')
  const [note, setNote] = useState('')
  const [change, setChange] = useState(0)
  const [busy, setBusy] = useState(false)
  const [decision, setDecision] = useState<{ action: 'terminate' | 'close'; snapshot: Project }>()
  const confirm = decision?.action
  const setConfirm = (action?: 'terminate' | 'close') => setDecision(action ? { action, snapshot: p } : undefined)
  const rows = taskRows([p])
  function openTask(id: string, title: string) {
    const row = rows.find((t) => t.id === id)
    return row ? (
      <Button
        type="button"
        variant="link"
        size="xs"
        className="max-w-full self-start justify-start"
        title={title}
        onClick={() => edit({ type: 'detail', task: row })}
      >
        <span className="truncate">{title}</span>
        <ChevronRight />
      </Button>
    ) : (
      <span className="wrap-anywhere">{title}</span>
    )
  }
  const stats = p.summary ?? summarize(p.tasks)
  const manage = p.owned && editable(p)
  const locked = p.phase === 'terminated'
  async function submit(path: string, body: object) {
    if (busy) return
    setBusy(true)
    try {
      await projectRequest('POST', root + path + '/actions', body)
      setConfirm(undefined)
      if ('action' in body && body.action === 'note') setNote('')
      setChange((c) => c + 1)
      toast.success('已保存')
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : '未能保存，请重试'
      if (e instanceof ApiError && e.status === 409) setConfirm(undefined)
      toast.error(msg)
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  const move = (action: keyof typeof labels | 'note') =>
    submit('/' + p.id, {
      revision: decision?.snapshot.revision ?? p.revision,
      activity: decision?.snapshot.activity,
      action,
      text: action === 'note' ? note : undefined,
    })
  function menu(row: Row) {
    return manage ? <TaskMenu row={row} edit={edit} refresh={refresh} /> : null
  }
  function line(row: Row) {
    return (
      <TaskLine key={row.id} row={row} {...props} inProject>
        {menu(row)}
      </TaskLine>
    )
  }
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => go('')}>
          <ArrowLeft />
          所有项目
        </Button>
        <h2 className="min-w-0 flex-1 truncate font-semibold" title={p.name}>
          {p.name}
        </h2>
        {manage && stats.ready && (
          <Button type="button" size="sm" onClick={() => setConfirm('close')}>
            结项
          </Button>
        )}
        {p.owned && !locked && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="icon-sm" aria-label="项目操作" disabled={busy}>
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {manage && <DropdownMenuItem onSelect={() => edit({ type: 'project', project: p })}>编辑项目</DropdownMenuItem>}
              {manage ? (
                <DropdownMenuItem onSelect={() => move('pause')}>暂停项目</DropdownMenuItem>
              ) : p.phase === 'paused' ? (
                <DropdownMenuItem onSelect={() => move('resume')}>恢复项目</DropdownMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => move('reopen')}>重开项目</DropdownMenuItem>
              )}
              {p.phase !== 'closed' && <DropdownMenuItem onSelect={() => setConfirm('terminate')}>终止项目</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <div className="grid min-w-0 items-center gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(200px,30%)]">
        <div className="flex flex-wrap items-center gap-2">
          <ProjectFacts p={p} stats={stats} />
          {!!stats.milestones && (
            <span className="text-xs tabular-nums">
              里程碑 {stats.achieved}/{stats.milestones}
            </span>
          )}
          {stats.ready && !p.owned && editable(p) && <Badge variant="outline">等待创建人结项</Badge>}
        </div>
        <Completion name={p.name} stats={stats} />
      </div>
      {(p.goal || p.criteria) && (
        <div className="flex flex-col gap-1 text-sm wrap-anywhere">
          {p.goal && <p>目标 · {p.goal}</p>}
          {p.criteria && <p>完成条件 · {p.criteria}</p>}
        </div>
      )}
      {rows.some((t) => t.milestone) && (
        <div className="flex flex-wrap gap-2">
          {rows
            .filter((t) => t.milestone)
            .sort(dueOrder)
            .map((t) => (
              <Button
                type="button"
                key={t.id}
                variant="outline"
                size="sm"
                className="max-w-full"
                onClick={() => edit({ type: 'detail', task: t })}
              >
                <Diamond />
                <span className="truncate">{t.title}</span>
                {t.progress === 100 ? '已达成' : t.due}
              </Button>
            ))}
        </div>
      )}
      <Tabs value={view} onValueChange={setView} className="overflow-x-auto">
        <TabsList aria-label="项目内容">
          {[
            ['list', '任务列表'],
            ['timeline', '甘特图'],
            ['history', '动态'],
            ['files', '资料'],
          ].map(([id, name]) => (
            <TabsTrigger key={id} value={id}>
              {name}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {view === 'timeline' ? (
        <Timeline projects={[p]} refresh={refresh} edit={edit} />
      ) : (
        <Frame spacing="sm" dense>
          {view === 'list' ? (
            <>
              {manage && (
                <FramePanel>
                  <QuickAdd p={p} {...props} />
                </FramePanel>
              )}
              <FrameHeader className="flex flex-row items-center justify-between gap-2">
                <FrameTitle>任务 · {rows.length}</FrameTitle>
              </FrameHeader>
              <FramePanel className="flex min-w-0 flex-col gap-4">
                {!rows.length && !p.tasks.some((t) => t.group) && (
                  <EmptyState
                    title={p.tasks.length ? '没有进行中的任务' : '还没有任务'}
                    desc={manage ? '在上方输入第一项要做的事' : '历史记录可在动态中查看'}
                  />
                )}
                {p.tasks
                  .filter((t) => !t.parent && !t.cancelled)
                  .slice()
                  .reverse()
                  .map((t) => {
                    if (!t.group) return line({ ...t, project: p })
                    const children = rows.filter((c) => c.parent === t.id)
                    const rollup = summarize(children)
                    const unscheduled = children.filter((c) => !c.due && c.progress < 100).length
                    const dates = children.filter((c) => c.due).sort(dueOrder)
                    const first = dates.map((c) => c.start || c.due).sort()[0],
                      last = dates.at(-1)?.due
                    return (
                      <Collapsible key={t.id} defaultOpen className="flex min-w-0 flex-col gap-3">
                        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                          <CollapsibleTrigger asChild>
                            <Button type="button" variant="ghost" size="sm" className="max-w-full group" title={t.title}>
                              <ChevronRight className="group-data-[state=open]:hidden" />
                              <ChevronDown className="hidden group-data-[state=open]:block" />
                              <span className="truncate">{t.title}</span>
                            </Button>
                          </CollapsibleTrigger>
                          <Badge variant="outline">
                            {rollup.total
                              ? rollup.completed + '/' + rollup.total + ' · ' + completionRate(rollup) + '%'
                              : '无有效子项'}
                          </Badge>
                          {!!dates.length && (
                            <span className="text-xs text-muted-foreground">{first === last ? last : first + ' 至 ' + last}</span>
                          )}
                          {unscheduled > 0 && <Badge variant="outline">{unscheduled} 待排期</Badge>}
                          {menu({ ...t, project: p })}
                        </div>
                        <CollapsibleContent className="flex min-w-0 flex-col gap-3 border-s ps-4">
                          {children.reverse().map(line)}
                        </CollapsibleContent>
                      </Collapsible>
                    )
                  })}
              </FramePanel>
            </>
          ) : (
            <FramePanel className="flex flex-col gap-4">
              {view === 'files' ? (
                <Files project={p} openTask={openTask} changed={() => setChange((c) => c + 1)} />
              ) : (
                <>
                  {manage && (
                    <form
                      className="flex flex-col gap-2"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void move('note')
                      }}
                    >
                      <Textarea
                        disabled={busy}
                        aria-label="项目说明"
                        placeholder="记录项目决定或补充说明"
                        maxLength={2000}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                      />
                      <Button type="submit" className="self-end" size="sm" disabled={busy || !note.trim()}>
                        发布说明
                      </Button>
                    </form>
                  )}
                  <History project={p} openTask={openTask} change={change} />
                </>
              )}
            </FramePanel>
          )}
        </Frame>
      )}

      <AlertDialog
        open={!!confirm}
        onOpenChange={(v) => {
          if (!v && !busy) setConfirm(undefined)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === 'close' ? '确认结项？' : '终止项目？'}</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              {confirm === 'close'
                ? decision?.snapshot.criteria || '结项后保留全部历史，可重新打开。'
                : '以下未完成任务将一并取消，项目终止后不能重开。' +
                  taskRows([decision?.snapshot ?? p])
                    .filter((t) => t.progress < 100)
                    .map((t) => t.title)
                    .join('、')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={busy}>
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              variant={confirm === 'close' ? 'default' : 'destructive'}
              onClick={(e) => {
                e.preventDefault()
                if (confirm) void move(confirm)
              }}
            >
              确认
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
