import { dateWarning } from './coordination'
import { Badge } from '@/components/reui/badge'
import { creationProject } from './taskList'
import { projectRequest } from './request'
import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { ReturnFocusTarget, useReturnFocus } from '@/hooks/use-return-focus'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Checkbox } from '@/components/ui/checkbox'
import { RequiredMark } from '@/components/required-mark'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { MemberPicker } from './MemberPicker'
import { editable, priorities, root, type Editor, type ProjectWorkspace, type ProjectTaskInput } from './model'

export function ProjectDialog({
  panel,
  editor,
  data,
  close,
  saved,
}: {
  panel: boolean
  editor: Exclude<Editor, { type: 'detail' }>
  data: ProjectWorkspace
  close: () => void
  saved: (created?: string) => void
}) {
  const Root = panel ? Sheet : Dialog
  const Content = panel ? SheetContent : DialogContent
  const Header = panel ? SheetHeader : DialogHeader
  const Title = panel ? SheetTitle : DialogTitle
  const Description = panel ? SheetDescription : DialogDescription
  const Footer = panel ? SheetFooter : DialogFooter
  const focus = useReturnFocus()
  const projectMode = editor.type === 'project'
  const task = !projectMode ? editor.task : undefined
  const owned = data.projects.filter((p) => p.owned && editable(p))
  const project = editor.project
  const [projectId, setProjectId] = useState(() => project?.id ?? creationProject(owned, '')?.id ?? '')
  const destination = owned.find((p) => p.id === projectId)
  const message = editor.type === 'task' && !task ? editor.fromMessage : undefined
  const [title, setTitle] = useState(projectMode ? (project?.name ?? '') : (task?.title ?? message?.split(/\r?\n/)[0]?.slice(0, 160) ?? ''))
  const [description, setDescription] = useState(task?.description ?? '')
  const [priority, setPriority] = useState(task?.priority ?? 'normal')
  const day = (editor.type === 'task' && editor.day) || ''
  const [start, setStart] = useState(task?.start ?? '')
  const [due, setDue] = useState(task?.due ?? day)
  const [assignee, setAssignee] = useState(task?.assignee ?? data.me)
  const [more, setMore] = useState((!!projectMode && !!project) || !!task || (editor.type === 'task' && !!editor.milestone))
  const [goal, setGoal] = useState(project?.goal ?? '')
  const [criteria, setCriteria] = useState(project?.criteria ?? '')
  const [target, setTarget] = useState(project?.target ?? '')
  const [milestone, setMilestone] = useState(!!task?.milestone || (editor.type === 'task' && !!editor.milestone))
  const suggested = editor.type === 'task' && !task ? editor.suggested : undefined
  const warning = task && project && dateWarning(project, task, due, milestone)
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const canDelete = project?.owned && (projectMode ? !project.tasks.length : !!task)
  const url = task
    ? root + '/tasks/' + task.id
    : projectMode
      ? project
        ? root + '/' + project.id
        : root
      : root + '/' + projectId + '/tasks'
  async function save(remove = false) {
    if (pending || (!projectMode && !task && !destination)) return
    setPending(true)
    setError('')
    try {
      let created: string | undefined
      let taskId: string | undefined
      if (remove) await projectRequest('DELETE', url, { revision: task?.revision ?? project?.revision })
      else if (projectMode) {
        const result = await projectRequest<{ id?: string }>(project ? 'PUT' : 'POST', url, {
          name: title,
          goal,
          criteria,
          target,
          revision: project?.revision,
        })
        created = result.id
      } else {
        const input: ProjectTaskInput = { title, description, priority, start, due, assignee: assignee.username }
        const result = await projectRequest<{ id: string }>(task ? 'PUT' : 'POST', url, {
          ...input,
          milestone,
          projectRevision: destination?.revision,
          revision: task?.revision,
        })
        if (!task && editor.type === 'task' && (editor.fromCalendar || editor.fromMessage)) taskId = result.id
      }
      toast.success(
        remove
          ? projectMode
            ? '已删除'
            : '任务已取消'
          : projectMode
            ? '项目已保存'
            : !task && destination
              ? '任务已添加到「' + destination.name + '」'
              : '任务已保存',
        taskId ? {
          description: suggested && suggested.username !== assignee.username ? '负责人不在当前筛选范围内' : undefined,
          action: { label: '查看刚建任务', onClick: () => { location.hash = 'projects/' + projectId + '/' + taskId } },
        } : undefined,
      )
      saved(created)
    } catch (e) {
      setConfirm(false)
      setError(e instanceof ApiError ? e.message : '保存失败，请重试')
    } finally {
      setPending(false)
    }
  }
  const heading = projectMode ? (project ? '编辑项目' : '新建项目') : task ? '编辑任务' : '新建任务'
  return (
    <Root
      open
      onOpenChange={(open) => {
        if (!open && !pending) close()
      }}
    >
      <Content
        className={panel ? 'data-[side=right]:w-full gap-0 overflow-y-auto data-[side=right]:sm:max-w-lg' : 'sm:max-w-lg'}
        showCloseButton={!pending}
        onCloseAutoFocus={panel ? focus.onCloseAutoFocus : undefined}
      >
        {panel && <ReturnFocusTarget capture={focus.capture} />}
        <Header className={panel ? 'border-b' : undefined}>
          <Title className="me-5 wrap-anywhere">{heading}</Title>
          <Description className="sr-only">{heading}</Description>
        </Header>
        <form
          className="flex min-w-0 flex-1 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div className={panel ? 'flex flex-1 flex-col gap-5 p-5' : 'flex flex-col gap-4'}>
            <Field>
              <FieldLabel htmlFor="project-title">
                {projectMode ? '项目名称' : '任务名称'}
                <RequiredMark />
              </FieldLabel>
              <Input
                id="project-title"
                required
                maxLength={projectMode ? 80 : 160}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                autoFocus
              />
            </Field>
            {!projectMode && (
              <>
                {!task && (
                  <Field>
                    <FieldLabel htmlFor="project">
                      所属项目
                      <RequiredMark />
                    </FieldLabel>
                    <Select
                      value={destination?.id ?? ''}
                      onValueChange={setProjectId}
                      disabled={owned.length === 1 && !!destination}
                    >
                      <SelectTrigger id="project" className="w-full">
                        <SelectValue placeholder="请选择所属项目" />
                      </SelectTrigger>
                      <SelectContent>
                        {owned.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}
                <Field>
                  {message && <FieldDescription>仅带入所选消息的首行，请核对标题、负责人和日期。保存后项目成员可见。</FieldDescription>}
                  <FieldLabel htmlFor="edit-assignee">负责人</FieldLabel>
                  <MemberPicker id="edit-assignee" value={assignee} me={data.me} change={setAssignee} />
                  {suggested && suggested.username !== assignee.username && (
                    <Button type="button" variant="outline" size="sm" className="max-w-full self-start" disabled={pending}
                      onClick={() => setAssignee(suggested)}>
                      <span className="truncate">改为当前筛选人 · {suggested.name}</span>
                    </Button>
                  )}
                  {assignee.username !== data.me.username && (
                    <FieldDescription>委派后对方可查看整个项目的任务、动态和共享资料。</FieldDescription>
                  )}
                </Field>
                <Field>
                  <FieldLabel htmlFor="due">截止日期{(milestone || start) && <RequiredMark />}</FieldLabel>
                  <Input
                    id="due"
                    type="date"
                    min={start || '1900-01-01'}
                    max="9999-12-31"
                    required={milestone || !!start}
                    value={due}
                    onChange={(e) => setDue(e.target.value)}
                  />
                  {warning && <Badge variant="warning-light" className="max-w-full whitespace-normal wrap-anywhere">{warning}</Badge>}
                  {!milestone && !start && <FieldDescription>留空则暂不排期</FieldDescription>}
                </Field>
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="self-start"
              aria-expanded={more}
              onClick={() => setMore(!more)}
            >
              {more ? '收起选项' : '更多选项'}
            </Button>
            {more &&
              (projectMode ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="goal">项目目标</FieldLabel>
                    <Textarea id="goal" maxLength={2000} value={goal} onChange={(e) => setGoal(e.target.value)} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="criteria">完成条件</FieldLabel>
                    <Textarea
                      id="criteria"
                      maxLength={2000}
                      value={criteria}
                      onChange={(e) => setCriteria(e.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="target">目标日期</FieldLabel>
                    <Input id="target" type="date" value={target} onChange={(e) => setTarget(e.target.value)} />
                  </Field>
                </>
              ) : (
                <>
                  {!task?.parent && (
                    <Field orientation="horizontal">
                      <Checkbox id="milestone" checked={milestone} onCheckedChange={(v) => setMilestone(v === true)} />
                      <FieldLabel htmlFor="milestone">设为里程碑</FieldLabel>
                    </Field>
                  )}
                  {milestone && <FieldDescription>项目和日历会突出这项交付，勾选完成即达成。</FieldDescription>}
                  <Field>
                    <FieldLabel htmlFor="start">计划开始日</FieldLabel>
                    <Input
                      id="start"
                      type="date"
                      min="1900-01-01"
                      max="9999-12-31"
                      value={start}
                      onChange={(e) => setStart(e.target.value)}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="priority">优先级</FieldLabel>
                    <Select value={priority} onValueChange={(v) => setPriority(v as typeof priority)}>
                      <SelectTrigger id="priority" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(priorities).map(([key, label]) => (
                          <SelectItem key={key} value={key}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="description">任务说明</FieldLabel>
                    <Textarea
                      id="description"
                      maxLength={4000}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </Field>
                </>
              ))}
            {error && <FieldError>{error}</FieldError>}
          </div>
          <Footer className={panel ? 'flex-row flex-wrap items-center border-t bg-muted' : undefined}>
            {canDelete && (
              <Button type="button" variant="destructive" disabled={pending} onClick={() => setConfirm(true)}>
                {projectMode ? '删除' : '取消任务'}
              </Button>
            )}
            <div className="grow" />
            <Button type="button" variant="ghost" disabled={pending} onClick={close}>
              关闭
            </Button>
            <Button
              type="submit"
              disabled={pending || !title.trim() || (!projectMode && (!assignee.username || (!task && !destination)))}
            >
              {pending && <Spinner data-icon="inline-start" />}保存
            </Button>
          </Footer>
        </form>
        <AlertDialog
          open={confirm}
          onOpenChange={(next) => {
            if (!pending) setConfirm(next)
          }}
        >
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogMedia className="bg-destructive/10 text-destructive">
                <Trash2 />
              </AlertDialogMedia>
              <AlertDialogTitle>{projectMode ? '删除项目' : '取消任务'}？</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                「{task?.title ?? project?.name}」{projectMode ? '删除后无法恢复。' : '将从待办和排期移除，历史记录保留。'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel variant="ghost" disabled={pending}>
                取消
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={pending}
                onClick={(e) => {
                  e.preventDefault()
                  void save(true)
                }}
              >
                {pending && <Spinner data-icon="inline-start" />}确认
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Content>
    </Root>
  )
}
