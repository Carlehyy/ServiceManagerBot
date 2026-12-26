import { Person } from './MemberPicker'
import { differenceInCalendarDays, parseISO } from 'date-fns'
import { projectRequest } from './request'
import { useState } from 'react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel, FieldError } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/reui/badge'
import { ReturnFocusTarget, useReturnFocus } from '@/hooks/use-return-focus'
import { Files, History, type FileRef } from './Records'
import {
  editable,
  parentTitle,
  phaseNames,
  taskDate,
  late,
  projectDay,
  priorities,
  root,
  status,
  type Row,
  type Editor,
} from './model'

export function TaskDetail({
  task,
  edit,
  close,
  refresh,
}: {
  task: Row
  edit: (e: Editor) => void
  close: () => void
  refresh: () => Promise<void>
}) {
  const { project } = task
  const shift = task.originalDue && task.due ? differenceInCalendarDays(parseISO(task.due), parseISO(task.originalDue)) : 0
  const [note, setNote] = useState('')
  const [showPercent, setShowPercent] = useState(false)
  const parent = parentTitle(task)
  const [progress, setProgress] = useState('')
  const [event, setEvent] = useState<number>()
  const [change, setChange] = useState(0)
  const [saving, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [attachments, setAttachments] = useState<FileRef[]>([])
  const composing = !!(note.trim() || progress)
  const busy = saving || uploading
  function onFile(file: FileRef, removed: boolean) {
    setAttachments((old) => (removed ? old.filter((f) => f.id !== file.id || f.version !== file.version) : [...old, file]))
  }
  const [error, setError] = useState('')
  const [draftRevision, setDraftRevision] = useState(task.revision)
  const focus = useReturnFocus()
  const conflict = (note || progress) && task.revision !== draftRevision
  const invalidProgress =
    progress !== '' && (!Number.isInteger(Number(progress)) || Number(progress) < 0 || Number(progress) > 100)
  const completing = !!progress && Number(progress) === 100
  const update = async (action?: string) => {
    setBusy(true)
    setError('')
    try {
      const result = await projectRequest<{ eventId?: number }>('PATCH', root + '/tasks/' + task.id + '/progress', {
        revision: task.revision,
        note: note.trim(),
        attachments: composing && attachments.length ? attachments : undefined,
        action: action === 'complete' ? undefined : action,
        progress: action === 'complete' ? 100 : progress ? Number(progress) : undefined,
      })
      setEvent(composing ? result.eventId : undefined)
      setAttachments([])
      setNote('')
      setProgress('')
      setShowPercent(false)
      toast.success(
        action === 'complete' || completing
          ? task.milestone
            ? '任务已完成，里程碑已达成'
            : '任务已完成'
          : action === 'block'
            ? '已标为受阻，创建人可在总览中查看'
            : action === 'undo'
              ? '已恢复完成前的状态'
              : '已记录到项目动态',
      )
      await refresh()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '未能保存，请重试')
      await refresh()
    } finally {
      setBusy(false)
    }
  }
  const canEdit = editable(project)
  const startDraft = () => {
    if (!note && !progress) {
      setDraftRevision(task.revision)
      setEvent(undefined)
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
          <SheetTitle className="me-5 wrap-anywhere">
            {task.milestone ? '◆ ' : ''}
            {task.title}
          </SheetTitle>
          <SheetDescription className="wrap-anywhere">
            <a className="underline underline-offset-4" href={'#projects/' + project.id}>
              {project.name}
            </a>
            {parent && ' / ' + parent}
          </SheetDescription>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1"><Person member={task.assignee} /> 负责</span>
            <span>{task.due ? '截止 ' + task.due : taskDate(task)}</span>
            {!canEdit && project.phase && <Badge variant="secondary">{phaseNames[project.phase]}</Badge>}
          </div>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4">
          <div className="flex flex-wrap items-center gap-2">
            {!task.blockedAt && (
              <Badge variant={task.progress === 100 ? 'success-light' : 'secondary'}>
                {status(task)} {task.progress > 0 ? task.progress + '%' : ''}
              </Badge>
            )}
            {!!task.blockedAt && task.progress > 0 && <span>{task.progress}%</span>}
            {canEdit && late(task, projectDay()) && <Badge variant="destructive-light">已逾期</Badge>}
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
            {canEdit && project.owned && (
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
          {task.mine && canEdit && (
            <div className="flex flex-col gap-3">
              {task.progress < 100 ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="note">记录进展</FieldLabel>
                    <Textarea
                      id="note"
                      disabled={busy}
                      value={note}
                      maxLength={2000}
                      placeholder="进展或需要协调的事，项目成员可见"
                      onChange={(e) => {
                        startDraft()
                        setNote(e.target.value)
                      }}
                    />
                  </Field>
                  <div className="flex flex-wrap items-end gap-2">
                    {!showPercent ? (
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setShowPercent(true)}>
                        填写百分比
                      </Button>
                    ) : (
                      <Field className="max-w-32">
                        <FieldLabel htmlFor="progress">进度（%）</FieldLabel>
                        <Input
                          id="progress"
                          autoFocus
                          aria-invalid={invalidProgress}
                          disabled={busy}
                          type="number"
                          placeholder="可不填"
                          value={progress}
                          min={0}
                          max={100}
                          onChange={(e) => {
                            startDraft()
                            setProgress(e.target.value)
                          }}
                        />
                      </Field>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || !!conflict || invalidProgress || (!note.trim() && !progress)}
                      onClick={() => update()}
                    >
                      {completing ? '完成任务' : '保存进展'}
                    </Button>
                  </div>
                  {composing && attachments.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span role="status">本次进展将关联 {attachments.length} 份附件</span>
                      <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setAttachments([])}>
                        仅保留在任务中
                      </Button>
                    </div>
                  )}
                  {invalidProgress && <FieldError>请输入 0 到 100 的整数</FieldError>}
                  <div className="flex flex-wrap items-center gap-2">
                    {!task.ongoing && !task.blockedAt && !progress && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy || !!conflict || !!progress}
                        onClick={() => update('start')}
                      >
                        开始任务
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy || !!conflict || invalidProgress || completing}
                      onClick={() => update(task.blockedAt ? 'resolve' : 'block')}
                    >
                      {task.blockedAt ? '已解决' : '遇到困难'}
                    </Button>
                    {!progress && (
                      <Button type="button" size="sm" disabled={busy || !!conflict} onClick={() => update('complete')}>
                        完成任务
                      </Button>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex gap-2">
                  {task.undoable && (
                    <Button type="button" variant="outline" disabled={busy} onClick={() => update('undo')}>
                      撤销完成
                    </Button>
                  )}
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => update('reopen')}>
                    需要返工，重开任务
                  </Button>
                </div>
              )}
              {conflict && (
                <Button type="button" variant="outline" onClick={() => setDraftRevision(task.revision)}>
                  任务已变化，核对后继续
                </Button>
              )}
              {error && <FieldError>{error}</FieldError>}
            </div>
          )}
          <Files
            project={project}
            task={task}
            event={composing ? undefined : event}
            saving={saving}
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
