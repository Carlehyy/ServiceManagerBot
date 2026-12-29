import { ArrowRight, CalendarDays, ChartNoAxesColumn, ChevronRight, CircleDot, Flag, FolderOpen, MessageCircle, Pencil, UserRound } from 'lucide-react'
import { EventResults } from './EventResults'
import { conflicts } from './coordination'
import { TaskEvents } from '../smart-routing/EventsPanel'
import { Person } from './MemberPicker'
import { differenceInCalendarDays, parseISO } from 'date-fns'
import { ProgressEditor, useTaskProgress } from './TaskProgress'
import { useLayoutEffect, useRef, useState } from 'react'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Separator } from '@/components/ui/separator'
import { Badge } from '@/components/reui/badge'
import { ReturnFocusTarget, useReturnFocus } from '@/hooks/use-return-focus'
import { ApiError } from '@/lib/api'
import { toast } from 'sonner'
import { projectRequest } from './request'
import { Files, History, ProgressNote } from './Records'
import {
  editable,
  root,
  detailTask,
  phaseNames,
  taskDate,
  late,
  projectDay,
  priorities,
  status,
  type Row,
  type Editor,
} from './model'

export function TaskDetail({
  task,
  contact,
  parentScroll,
  edit,
  close,
  refresh,
}: {
  task: Row
  contact?: (task: Row) => void
  parentScroll?: number
  edit: (e: Editor) => void
  close: () => void
  refresh: () => Promise<void>
}) {
  const { project } = task
  const [posting, setPosting] = useState(false)
  const shift =
    task.originalDue && task.due ? differenceInCalendarDays(parseISO(task.due), parseISO(task.originalDue)) : 0
  const [submitted, setSubmitted] = useState('')
  const delivered = submitted === task.id && task.mine && project.owned && !task.cancelled
  const focus = useReturnFocus()
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (task.group && parentScroll && body.current) body.current.scrollTop = parentScroll
  }, [task.group, parentScroll])
  const parent = task.parent && detailTask([project], undefined, project.id, task.parent)
  const delays = conflicts(project)
  const delay = delays.get(task.id)
  const canEdit = editable(project)
  const children = task.group ? project.tasks.filter((t) => t.parent === task.id && !t.cancelled) : []
  const [change, setChange] = useState(0)
  const editor = useTaskProgress(task, refresh)
  const { composing, event, saving, setUploading, onFile } = editor
  const busy = posting || editor.busy
  async function saveNote() {
    setPosting(true)
    try {
      await projectRequest('POST', root + '/tasks/' + task.id + '/actions', {
        action: 'note',
        revision: task.revision,
        text: editor.note,
      })
      editor.draft.clear()
      toast.success('已保存进展')
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : '未能保存，请重试')
    } finally {
      await refresh()
      setPosting(false)
    }
  }
  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !busy) close()
      }}
    >
      <SheetContent
        className="data-[side=right]:w-full gap-0 data-[side=right]:sm:max-w-md"
        onCloseAutoFocus={focus.onCloseAutoFocus}
      >
        <ReturnFocusTarget capture={focus.capture} />
        <SheetHeader className="min-w-0 gap-3 border-b">
          <SheetDescription className="flex min-w-0 items-center gap-1.5 pe-8">
            <FolderOpen className="size-4 shrink-0" aria-hidden />
            <a className="truncate underline-offset-4 hover:underline" title={project.name} href={'#projects/' + project.id}>
              {project.name}
            </a>
            {parent && (
              <>
                <ChevronRight className="size-3 shrink-0" aria-hidden />
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="min-w-0 max-w-1/2"
                  title={parent.title}
                  disabled={busy}
                  onClick={() => edit({ type: 'detail', task: parent, parentScroll })}
                >
                  <span className="truncate">{parent.title}</span>
                </Button>
              </>
            )}
          </SheetDescription>
          <div className="flex min-w-0 items-center justify-between gap-3">
            <SheetTitle className="max-h-[30dvh] overflow-y-auto wrap-anywhere">{task.title}</SheetTitle>
            {!task.group && canEdit && project.owned && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => edit({ type: 'task', task, project })}
              >
                <Pencil data-icon="inline-start" aria-hidden />
                编辑任务
              </Button>
            )}
          </div>
        </SheetHeader>
        <div ref={body} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-5 gap-y-4">
            <dt className="flex items-center gap-2 text-muted-foreground">
              <CircleDot className="size-4" aria-hidden />状态
            </dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              {delivered && <Badge variant="success-light">助手已交稿</Badge>}
              {(!delivered || !!task.blockedAt) && (
                <Badge variant={task.blockedAt ? 'warning-light' : task.progress === 100 ? 'success-light' : 'secondary'}>
                  {status(task)}
                </Badge>
              )}
              {!canEdit && project.phase && <Badge variant="secondary">{phaseNames[project.phase]}</Badge>}
              {canEdit && (!task.group || task.milestone) && late(task, projectDay()) && <Badge variant="destructive-light">已逾期</Badge>}
              {delay && <Badge variant="warning-light">比里程碑晚 {delay.days} 天</Badge>}
              {task.milestone && <Badge variant="outline">里程碑</Badge>}
            </dd>
            {(!task.group || task.priority !== 'normal') && (
              <>
                <dt className="flex items-center gap-2 text-muted-foreground">
                  <Flag className="size-4" aria-hidden />优先级
                </dt>
                <dd>{priorities[task.priority]}</dd>
              </>
            )}
            {!task.group && (
              <>
                <dt className="flex items-center gap-2 text-muted-foreground">
                  <UserRound className="size-4" aria-hidden />负责人
                </dt>
                <dd className="flex items-center justify-between gap-2">
                  <Person member={task.assignee} />
                  {contact && task.assignee.username && (
                    <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => contact(task)}>
                      <MessageCircle data-icon="inline-start" aria-hidden />联系负责人
                    </Button>
                  )}
                </dd>
              </>
            )}
            <dt className="flex items-center gap-2 text-muted-foreground">
              <CalendarDays className="size-4" aria-hidden />排期
            </dt>
            <dd className="flex flex-col gap-1 tabular-nums">
              {task.start && task.due ? (
                <span className="flex flex-wrap items-center gap-x-2">
                  <span><span className="sr-only">开始日期</span>{task.start}</span>
                  <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
                  <span><span className="sr-only">截止日期</span>{task.due}</span>
                </span>
              ) : (
                <span>{task.start && task.start + ' 开始 · '}{taskDate(task)}{task.due && ' 截止'}</span>
              )}
              {task.originalDue && task.due !== task.originalDue && (
                <span className="text-xs text-muted-foreground">
                  原定 {task.originalDue}
                  {shift !== 0 && <> · 比原定{shift > 0 ? '晚' : '早'} {Math.abs(shift)} 天</>}
                </span>
              )}
            </dd>
            <dt className="flex items-center gap-2 text-muted-foreground">
              <ChartNoAxesColumn className="size-4" aria-hidden />{delivered ? '项目进度' : '进度'}
            </dt>
            <dd className="flex items-center gap-3">
              <Progress value={task.progress} aria-valuenow={task.progress} aria-label={delivered ? '项目进度' : '任务进度'} />
              <span className="font-medium tabular-nums">{task.progress}%</span>
            </dd>
          </dl>
          {!task.group && <div className="flex flex-wrap gap-2 empty:hidden"><TaskEvents task={task.id} /></div>}
          {task.description && (
            <div className="flex flex-col gap-2">
              <h3 className="font-medium">任务说明</h3>
              <p className="whitespace-pre-wrap wrap-anywhere leading-relaxed text-muted-foreground">{task.description}</p>
            </div>
          )}
          {!!task.blockedAt && (
            <p className="wrap-anywhere border-s-2 ps-3">受阻原因 · {task.reason || '等待协调'}</p>
          )}
          {task.mine && canEdit && (
            <>
              <Separator />
              <ProgressEditor task={task} editor={editor} />
            </>
          )}
          {task.mine && project.owned && (
            <EventResults onAvailable={setSubmitted}
              key={task.id}
              change={change}
              task={task.id}
              project={project.name}
              onAdopt={() => setChange((c) => c + 1)}
            />
          )}
          {task.group && (
            <div className="flex flex-col gap-2">
              <Separator />
              <h3 className="flex items-center gap-2 font-medium">
                子任务
                {children.length > 0 && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    已完成 {children.filter((child) => child.progress === 100).length}/{children.length}
                  </span>
                )}
              </h3>
              {!children.length && <p className="text-sm text-muted-foreground">暂无有效子任务</p>}
              {children.map((child) => (
                <div key={child.id} className="flex min-w-0 flex-col gap-1 border-b pb-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-w-0 justify-between"
                    disabled={busy}
                    onClick={() => edit({ type: 'detail', task: { ...child, project }, parentScroll: body.current?.scrollTop })}
                  >
                    <span className="truncate">{child.title}</span>
                    <span className="flex shrink-0 items-center gap-1 tabular-nums">
                      {child.progress === 100 ? '已完成' : child.progress + '%'}
                      <ChevronRight aria-hidden />
                    </span>
                  </Button>
                  <div className="flex flex-wrap items-center gap-2 ps-2 text-xs text-muted-foreground">
                    <span className="truncate">{child.assignee.name} · {taskDate(child)}</span>
                    {delays.has(child.id) && <Badge variant="warning-light">晚于里程碑 {delays.get(child.id)?.days} 天</Badge>}
                  </div>
                </div>
              ))}
            </div>
          )}
          {task.group && project.owned && canEdit && (
            <ProgressNote parent draft={editor.draft} busy={busy} save={saveNote} />
          )}
          <Separator />
          <Files
            change={change}
            project={project}
            task={task}
            event={composing ? undefined : event}
            saving={saving || posting}
            onBusy={setUploading}
            onFile={onFile}
            composing={composing}
            changed={() => setChange((c) => c + 1)}
          />
          <Separator />
          <History project={project} task={task} change={change} />
        </div>
      </SheetContent>
    </Sheet>
  )
}
