import { useState } from 'react'
import { CalendarDays, Flag, Folder, Trash2, UserRound } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { ReturnFocusTarget, useReturnFocus } from '@/hooks/use-return-focus'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Progress } from '@/components/ui/progress'
import { RequiredMark } from '@/components/required-mark'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { MemberPicker, Person } from './MemberPicker'
import { dateKey, priorities, root, type Editor, type ProjectWorkspace, type ProjectTaskInput } from './model'

export function ProjectDialog({ panel, editor, data, close, saved, edit }: {
  panel: boolean; editor: Editor; data: ProjectWorkspace; close: () => void; saved: (created?: string) => void; edit: (next: Editor) => void
}) {
  const Root = panel ? Sheet : Dialog
  const Content = panel ? SheetContent : DialogContent
  const Header = panel ? SheetHeader : DialogHeader
  const Title = panel ? SheetTitle : DialogTitle
  const Description = panel ? SheetDescription : DialogDescription
  const Footer = panel ? SheetFooter : DialogFooter
  const focus = useReturnFocus()
  const projectMode = editor.type === 'project'
  const detail = editor.type === 'detail'
  const task = !projectMode ? editor.task : undefined
  const owned = data.projects.filter(p => p.owned)
  const project = detail ? editor.task.project : editor.project
  const [projectId, setProjectId] = useState(project?.id ?? owned[0]?.id)
  const [title, setTitle] = useState(projectMode ? project?.name ?? '' : task?.title ?? '')
  const [description, setDescription] = useState(task?.description ?? '')
  const [priority, setPriority] = useState(task?.priority ?? 'normal')
  const day = editor.type === 'task' && editor.day || dateKey(new Date())
  const [start, setStart] = useState(task?.start ?? day)
  const [due, setDue] = useState(task?.due ?? day)
  const [assignee, setAssignee] = useState(task?.assignee ?? data.me)
  const [progress, setProgress] = useState(String(task?.progress ?? 0))
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const canDelete = project?.owned && (projectMode ? !project.tasks.length : !!task)
  const url = task ? root + '/tasks/' + task.id : projectMode ? (project ? root + '/' + project.id : root) : root + '/' + projectId + '/tasks'
  async function save(remove = false) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      let created: string | undefined
      if (remove) await api('DELETE', url, { revision: task?.revision ?? project?.revision })
      else if (detail) await api('PATCH', url + '/progress', { progress: Number(progress), revision: editor.task.revision })
      else if (projectMode) {
        const result = await api<{ id?: string }>(project ? 'PUT' : 'POST', url, { name: title, revision: project?.revision })
        created = result.id
      } else {
        const input: ProjectTaskInput = { title, description, priority, start, due, assignee: assignee.username }
        await api(task ? 'PUT' : 'POST', url, { ...input, revision: task?.revision })
      }
      toast.success(remove ? '已删除' : detail ? '进度已更新' : projectMode ? '项目已保存' : '任务已保存')
      saved(created)
    } catch (e) {
      setConfirm(false)
      setError(e instanceof ApiError ? e.message : '保存失败，请重试')
    } finally { setPending(false) }
  }
  const heading = detail ? title : projectMode ? project ? '编辑项目' : '新建项目' : task ? '编辑任务' : '新建任务'
  return <Root open onOpenChange={open => { if (!open && !pending) close() }}>
    <Content className={panel ? 'w-full gap-0 overflow-y-auto sm:max-w-lg' : 'sm:max-w-lg'} showCloseButton={!pending}
      onCloseAutoFocus={panel ? focus.onCloseAutoFocus : undefined}>
      {panel && <ReturnFocusTarget capture={focus.capture} />}
      <Header className={panel ? 'border-b' : undefined}>
        <Title className="me-5 wrap-anywhere">{heading}</Title>
        <Description className={detail ? 'wrap-anywhere' : 'sr-only'}>
          {detail ? project?.owner.name + ' 创建' : heading}
        </Description>
      </Header>
      <form className="flex min-w-0 flex-1 flex-col gap-4" onSubmit={event => { event.preventDefault(); if (!detail || task?.mine) void save() }}>
        <div className={panel ? 'flex flex-1 flex-col gap-5 p-5' : 'flex flex-col gap-4'}>
        {detail ? <>
          {description && <p className="whitespace-pre-wrap wrap-anywhere">{description}</p>}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-5 gap-y-4">
            <dt className="flex items-center gap-2 text-muted-foreground"><Folder className="size-4" />所属项目</dt>
            <dd className="wrap-anywhere">{project?.name}</dd>
            <dt className="flex items-center gap-2 text-muted-foreground"><UserRound className="size-4" />负责人</dt>
            <dd><Person member={assignee} /></dd>
            <dt className="flex items-center gap-2 text-muted-foreground"><Flag className="size-4" />优先级</dt>
            <dd>{priorities[priority]}</dd>
            <dt className="flex items-center gap-2 text-muted-foreground"><CalendarDays className="size-4" />排期</dt>
            <dd className="tabular-nums">{start} 至 {due}</dd>
          </dl>
          <Progress aria-label="任务进度" value={Math.max(0, Math.min(100, Number(progress) || 0))} />
          {task?.mine ? <Field><FieldLabel htmlFor="progress">进度（%）</FieldLabel>
            <Input id="progress" type="number" min={0} max={100} step={1} required value={progress} onChange={e => setProgress(e.target.value)} />
          </Field> : <p>进度 {progress}%</p>}
        </> : <>
          <Field>
            <FieldLabel htmlFor="project-title">{projectMode ? '项目名称' : '任务名称'}<RequiredMark /></FieldLabel>
            <Input id="project-title" required maxLength={projectMode ? 80 : 160} value={title} onChange={e => setTitle(e.target.value)} autoFocus />
          </Field>
          {!projectMode && <>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Field><FieldLabel htmlFor="project">所属项目</FieldLabel>
                <Select value={projectId} disabled={!!task} onValueChange={setProjectId}>
                  <SelectTrigger id="project" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{owned.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
              <Field><FieldLabel htmlFor="priority">优先级</FieldLabel>
                <Select value={priority} onValueChange={v => setPriority(v as typeof priority)}>
                  <SelectTrigger id="priority" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{Object.entries(priorities).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
            </div>
            <Field><FieldLabel htmlFor="assignee">负责人</FieldLabel>
              <MemberPicker value={assignee} me={data.me} change={setAssignee} />
              <FieldDescription>委派后，负责人可查看该项目的全部任务，仅可更新自己负责的任务进度。</FieldDescription>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field><FieldLabel htmlFor="start">开始日期<RequiredMark /></FieldLabel>
                <Input type="date" id="start" min="1900-01-01" max="9999-12-31" required value={start} onChange={e => { setStart(e.target.value); if (e.target.value > due) setDue(e.target.value) }} />
              </Field>
              <Field><FieldLabel htmlFor="due">截止日期<RequiredMark /></FieldLabel>
                <Input type="date" id="due" min={start} max="9999-12-31" required value={due} onChange={e => setDue(e.target.value)} />
              </Field>
            </div>
            <Field><FieldLabel htmlFor="description">任务说明</FieldLabel>
              <Textarea id="description" maxLength={4000} value={description} onChange={e => setDescription(e.target.value)} />
            </Field>
          </>}
        </>}
        {error && <FieldError>{error}</FieldError>}
        </div>
        <Footer className={panel ? 'flex-row flex-wrap items-center border-t bg-muted' : undefined}>
          {canDelete && !detail && <Button type="button" variant="destructive" disabled={pending} onClick={() => setConfirm(true)}>删除</Button>}
          <div className="grow" />
          <Button type="button" variant="ghost" disabled={pending} onClick={close}>{detail ? '关闭' : '取消'}</Button>
          {detail && project?.owned && <Button type="button" variant="outline" disabled={pending} onClick={() => edit({ type: 'task', project, task })}>编辑任务</Button>}
          {(!detail || task?.mine) && <Button type="submit" disabled={pending || !title.trim() || (!detail && !projectMode && !assignee.username)}>
            {pending && <Spinner data-icon="inline-start" />}{detail ? '更新进度' : '保存'}
          </Button>}
        </Footer>
      </form>
      <AlertDialog open={confirm} onOpenChange={next => { if (!pending) setConfirm(next) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
            <AlertDialogTitle>删除{projectMode ? '项目' : '任务'}？</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">「{task?.title ?? project?.name}」删除后无法恢复。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel variant="ghost" disabled={pending}>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={pending} onClick={e => { e.preventDefault(); void save(true) }}>
              {pending && <Spinner data-icon="inline-start" />}删除
            </AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Content>
  </Root>
}
