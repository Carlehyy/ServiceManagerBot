import { MessageCircle } from 'lucide-react'
import { EventResults } from './EventResults'
import { conflicts } from './coordination'
import { TaskEvents } from '../smart-routing/EventsPanel'
import { Person } from './MemberPicker'
import { differenceInCalendarDays, parseISO } from 'date-fns'
import { ProgressEditor, useTaskProgress } from './TaskProgress'
import { useLayoutEffect, useRef, useState } from 'react'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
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
  const [submitted, setSubmitted] = useState('')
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
        className="data-[side=right]:w-full gap-0 data-[side=right]:sm:max-w-lg"
        onCloseAutoFocus={focus.onCloseAutoFocus}
      >
        <ReturnFocusTarget capture={focus.capture} />
        <SheetHeader>
          <SheetTitle className="me-5 wrap-anywhere">{task.title}</SheetTitle>
          <SheetDescription className="wrap-anywhere">
            <a className="underline underline-offset-4" href={'#projects/' + project.id}>
              {project.name}
            </a>
            {parent && <> / <Button type="button" size="xs" variant="link" className="max-w-full" disabled={busy}
              onClick={() => edit({ type: 'detail', task: parent, parentScroll })}>
              <span className="truncate">{parent.title}</span>
            </Button></>}
          </SheetDescription>
          {!task.group && <TaskEvents task={task.id} />}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {!task.group && (
              <span className="flex min-w-0 items-center gap-1">
                <Person member={task.assignee} /> 负责
                {contact && task.assignee.username && (
                  <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => contact(task)}>
                    <MessageCircle />联系负责人
                  </Button>
                )}
              </span>
            )}
            <span>{task.due ? '截止 ' + task.due : taskDate(task)}</span>
            {!canEdit && project.phase && <Badge variant="secondary">{phaseNames[project.phase]}</Badge>}
          </div>
        </SheetHeader>
        <div ref={body} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4">
          <div className="flex flex-wrap items-center gap-2">
            {submitted===task.id && task.mine && project.owned && !task.cancelled && <Badge variant="success-light">助手已交稿</Badge>}
            {!task.blockedAt && (
              <Badge variant={task.progress === 100 ? 'success-light' : 'secondary'}>
                {submitted===task.id && task.mine && project.owned ? '项目进度 ' + task.progress + '%' : status(task)} {submitted!==task.id && task.progress > 0 ? task.progress + '%' : ''}
              </Badge>
            )}
            {!!task.blockedAt && task.progress > 0 && <span>{task.progress}%</span>}
            {canEdit && (!task.group || task.milestone) && late(task, projectDay()) && <Badge variant="destructive-light">已逾期</Badge>}
            {delay && <Badge variant="warning-light">比里程碑晚 {delay.days} 天</Badge>}
            {task.milestone && <Badge variant="info-light">里程碑</Badge>}
            {task.priority !== 'normal' && <Badge variant="outline">{priorities[task.priority]}优先级</Badge>}
            {task.start && <span className="text-xs text-muted-foreground">{task.start} 开始</span>}
            {task.originalDue && task.due !== task.originalDue && (
              <span className="text-xs text-muted-foreground">原定 {task.originalDue}</span>
            )}
            {shift !== 0 && (
              <span className="text-xs text-muted-foreground">
                比原定{shift > 0 ? '晚' : '早'} {Math.abs(shift)} 天
              </span>
            )}
            {!task.group && canEdit && project.owned && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => edit({ type: 'task', task, project })}
              >
                编辑任务
              </Button>
            )}
          </div>
          {task.description && <p className="whitespace-pre-wrap wrap-anywhere text-sm">{task.description}</p>}
          {task.blockedAt && (
            <div className="flex flex-wrap items-center gap-2 text-sm wrap-anywhere">
              <Badge variant="warning-light">受阻</Badge>
              {task.reason || '等待协调'}
            </div>
          )}
          {task.mine && canEdit && <ProgressEditor task={task} editor={editor} />}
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
              <h3 className="font-medium">子任务</h3>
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
                    {child.progress === 100 ? '已完成' : child.progress + '%'}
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
          <History project={project} task={task} change={change} />
        </div>
      </SheetContent>
    </Sheet>
  )
}
