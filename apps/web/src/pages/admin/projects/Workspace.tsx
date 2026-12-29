import { projectAddress, type ProjectView } from './coordination'
import { useDraft } from './drafts'
import { projectRequest } from './request'
import { useRef, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, Ellipsis, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Frame } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Field, FieldGroup, FieldLabel, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { ProjectHeader } from './ProjectHeader'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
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
import { TaskDates } from './TaskDates'
import { MemberPicker } from './MemberPicker'
import { Files, History, ProgressNote } from './Records'
import {
  root,
  detailTask,
  scheduleRows,
  taskRows,
  editable,
  summarize,
  type Row,
  type Editor,
  type Project,
  type ProjectWorkspace,
} from './model'

type Props = {
  view?: ProjectView
  data: ProjectWorkspace
  edit: (e: Editor) => void
  refresh: () => Promise<void>
  complete: (row: Row) => void
  pending: boolean
  go: (id: string) => void
}

export function Projects({ selected, view, ...props }: Props & { selected: string }) {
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
          <Detail p={project} view={view} {...props} />
        ) : current === 'all' ? (
          <AllTasks view={view} {...props} />
        ) : (
          <TaskGrid {...props} username={me.username} rows={mine} projects={projects} />
        )}
      </Frame>
    </div>
  )
}

function AllTasks(props: Props) {
  const view = props.view === 'timeline' ? 'timeline' : 'list'
  const setView = (next: string) => { window.location.hash = projectAddress('all', next) }
  const { data } = props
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
      <ProjectTaskTable
        {...props}
        username={data.me.username}
        projects={data.projects}
        views={views}
        timeline={view === 'timeline'}
      />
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
      className="flex min-h-0 min-w-0 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <FieldGroup className="-mx-1 min-h-0 w-auto overflow-y-auto overscroll-contain px-1 py-1">
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-5">
          <Field>
            <FieldLabel htmlFor="quick-add">任务名称</FieldLabel>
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
          <Field>
            <FieldLabel htmlFor="assignee">负责人</FieldLabel>
            <MemberPicker value={who} change={setWho} me={data.me} />
            {who.username !== data.me.username && (
              <span className="text-xs text-muted-foreground">对方将能查看项目所有任务、动态和共享资料</span>
            )}
          </Field>
          <TaskDates start={start} due={due} milestone={milestone} setStart={setStart} setDue={setDue} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FieldLabel htmlFor="quick-milestone">
              <Checkbox id="quick-milestone" checked={milestone} onCheckedChange={(v) => setMilestone(v === true)} />
              设为里程碑
            </FieldLabel>
            <Button type="button" variant="ghost" size="sm" aria-expanded={more} onClick={() => setMore(!more)}>
              {more ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
              {more ? '收起选项' : '更多选项'}
            </Button>
          </div>
          {milestone && !due && (
            <span role="status" className="text-xs text-muted-foreground">
              请选定交付日期，完成任务时自动达成里程碑
            </span>
          )}
          {more && (
            <Field>
              <FieldLabel htmlFor="quick-details">任务说明</FieldLabel>
              <Textarea id="quick-details" maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
          )}
        </fieldset>
      </FieldGroup>
      {error && <FieldError role="alert">{error}</FieldError>}
      <DialogFooter className="shrink-0 flex-row items-center justify-between sm:justify-between">
        <span className="text-xs text-muted-foreground">添加后可继续输入下一项</span>
        <Button disabled={busy || !title.trim()} type="submit">
          <Plus data-icon="inline-start" aria-hidden />
          添加
        </Button>
      </DialogFooter>
    </form>
  )
}

const labels = { pause: '暂停', resume: '恢复', close: '结项', reopen: '重开', terminate: '终止' }
function Detail({ p, ...props }: Props & { p: Project }) {
  const { edit, refresh } = props
  const [quick, setQuick] = useState(false)
  const view = props.view ?? 'list'
  const setView = (next: string) => { window.location.hash = projectAddress(p.id, next) }
  const draft = useDraft(p.id, p.revision)
  const [change, setChange] = useState(0)
  const [busy, setBusy] = useState(false)
  const [decision, setDecision] = useState<{ action: 'terminate' | 'close'; snapshot: Project }>()
  const confirm = decision?.action
  const setConfirm = (action?: 'terminate' | 'close') => setDecision(action ? { action, snapshot: p } : undefined)
  const rows = scheduleRows([p])
  function openTask(id: string, title: string) {
    const row = detailTask([p], undefined, p.id, id)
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
      if ('action' in body && body.action === 'note') draft.clear()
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
      text: action === 'note' ? draft.note : undefined,
    })
  const views = (
    <Tabs value={view} onValueChange={setView} className="shrink-0">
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
      <ProjectTaskTable
        {...props}
        project={p}
        projects={props.data.projects}
        username={props.data.me.username}
        views={views}
        timeline={view === 'timeline'}
        alternative={
          view === 'list' || view === 'timeline' ? null : (
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3">
              {view === 'files' ? (
                <Files project={p} openTask={openTask} changed={() => setChange((c) => c + 1)} />
              ) : (
                <>
                  {manage && <ProgressNote draft={draft} busy={busy} save={() => move('note')} />}
                  <History project={p} openTask={openTask} change={change} />
                </>
              )}
            </div>
          )
        }
      />
      {manage && quick && (
        <Dialog open onOpenChange={setQuick}>
          <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-md">
            <DialogHeader>
              <DialogTitle>连续添加任务</DialogTitle>
              <DialogDescription className="truncate" title={p.name}>{p.name}</DialogDescription>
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
