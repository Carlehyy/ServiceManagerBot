import { projectRequest } from './request'
import { lazy, useRef, useEffect, useState } from 'react'
import { ChevronRight, Ellipsis, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Frame, FrameHeader, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Field, FieldLabel, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { ProjectHeader } from './ProjectHeader'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ProjectDirectory } from './ProjectDirectory'
import { ProjectTaskTable } from './ProjectTaskTable'
import { TaskGrid } from './TaskGrid'
import { TaskSummary } from './TaskSummary'
import { rememberSelection } from './taskWorkspace'
import {
  AlertDialog,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { MemberPicker } from './MemberPicker'
import { Files, History } from './Records'
import {
  root,
  taskRows,
  editable,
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

export function Projects({ selected, ...props }: Props & { selected: string }) {
  const { data, go, edit } = props
  const { projects, me } = data
  const project = projects.find((p) => p.id === selected)
  const current = project?.id ?? (selected === 'all' ? 'all' : 'mine')
  const mine = taskRows(projects, true).filter((t) => editable(t.project) || t.progress === 100)
  useEffect(() => {
    rememberSelection(me.username, current)
  }, [me.username, current])
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 xl:flex-row xl:gap-4">
      <ProjectDirectory
        projects={projects}
        selected={current}
        mineCount={mine.filter((t) => t.progress < 100).length}
        go={go}
        create={() => edit({ type: 'project' })}
      />
      <Frame key={current} spacing="sm" dense stacked={!!project} className="@container min-w-0 flex-1 overflow-hidden">
        {project ? (
          <Detail p={project} {...props} />
        ) : current === 'all' ? (
          <AllTasks {...props} />
        ) : (
          <TaskGrid {...props} username={me.username} rows={mine} projects={projects} />
        )}
      </Frame>
    </div>
  )
}

function AllTasks(props: Props) {
  const [view, setView] = useState('list')
  const { data, edit, refresh, go } = props
  const views = (
    <Tabs value={view} onValueChange={setView}>
      <TabsList aria-label="跨项目视图">
        <TabsTrigger value="list">任务清单</TabsTrigger>
        <TabsTrigger value="timeline">跨项目甘特图</TabsTrigger>
      </TabsList>
    </Tabs>
  )
  return (
    <>
      <TaskSummary title="全部任务" rows={taskRows(data.projects)} />
      {view === 'list' ? (
        <ProjectTaskTable {...props} username={data.me.username} projects={data.projects} views={views} />
      ) : (
        <>
          <FrameHeader>{views}</FrameHeader>
          <Timeline projects={data.projects.filter(editable)} go={go} edit={edit} refresh={refresh} />
        </>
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
          <Checkbox
            id="quick-milestone"
            disabled={busy}
            checked={milestone}
            onCheckedChange={(v) => setMilestone(v === true)}
          />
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
          <Textarea
            id="quick-details"
            maxLength={4000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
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
  const { edit, refresh } = props
  const [quick, setQuick] = useState(false)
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
  const views = (
    <Tabs value={view} onValueChange={setView} className="overflow-x-auto">
      <TabsList aria-label="项目内容">
        {[
          ['list', '任务清单'],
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
  )
  return (
    <>
      <ProjectHeader project={p} stats={stats} rows={rows} open={(task) => edit({ type: 'detail', task })}>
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
              {manage && <DropdownMenuItem onSelect={() => setQuick(true)}>连续添加任务</DropdownMenuItem>}
              {manage && (
                <DropdownMenuItem onSelect={() => edit({ type: 'project', project: p })}>编辑项目</DropdownMenuItem>
              )}
              {manage ? (
                <DropdownMenuItem onSelect={() => move('pause')}>暂停项目</DropdownMenuItem>
              ) : p.phase === 'paused' ? (
                <DropdownMenuItem onSelect={() => move('resume')}>恢复项目</DropdownMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => move('reopen')}>重开项目</DropdownMenuItem>
              )}
              {p.phase !== 'closed' && (
                <DropdownMenuItem onSelect={() => setConfirm('terminate')}>终止项目</DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </ProjectHeader>
      {view === 'list' ? (
        <ProjectTaskTable
          {...props}
          project={p}
          projects={props.data.projects}
          username={props.data.me.username}
          views={views}
        />
      ) : (
        <>
          <div className="min-w-0 px-3 py-2">{views}</div>
          {view === 'timeline' ? (
            <Timeline projects={[p]} refresh={refresh} edit={edit} />
          ) : (
            <FramePanel className="flex flex-1 flex-col gap-4 overflow-y-auto">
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
        </>
      )}
      {manage && quick && (
        <Dialog open onOpenChange={setQuick}>
          <DialogContent className="sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>连续添加任务</DialogTitle>
              <DialogDescription className="wrap-anywhere">{p.name}</DialogDescription>
            </DialogHeader>
            <QuickAdd p={p} {...props} />
          </DialogContent>
        </Dialog>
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
