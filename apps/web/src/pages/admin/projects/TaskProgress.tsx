import { Check, CircleAlert, CircleCheck, Ellipsis, Pencil, Percent, Play } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { SheetFooter } from '@/components/ui/sheet'
import { useDraft } from './drafts'
import { useId, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel, FieldError } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import { projectRequest } from './request'
import { editable, root, type Row } from './model'
import type { FileRef } from './Records'

export function useTaskProgress(task: Row, refresh: () => Promise<void>, saved?: () => void) {
  const draft = useDraft(task.project.id, task.revision, task.id)
  const { note, setNote, progress, setProgress, conflict } = draft
  const [showPercent, setShowPercent] = useState(false)
  const [event, setEvent] = useState<number>()
  const [saving, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [attachments, setAttachments] = useState<FileRef[]>([])
  const composing = !!(note.trim() || progress)
  const busy = saving || uploading
  function onFile(file: FileRef, removed: boolean) {
    setAttachments((old) => (removed ? old.filter((f) => f.id !== file.id || f.version !== file.version) : [...old, file]))
  }
  const [error, setError] = useState('')
  const invalidProgress =
    progress !== '' && (!Number.isInteger(Number(progress)) || Number(progress) < 0 || Number(progress) > 100)
  const completing = !!progress && Number(progress) === 100
  const update = async (action?: string) => {
    const reopening = action === 'reopen' || action === 'undo'
    if (busy || (conflict && !reopening)) return
    setBusy(true)
    setError('')
    try {
      const result = await projectRequest<{ eventId?: number }>('PATCH', root + '/tasks/' + task.id + '/progress', {
        revision: task.revision,
        note: reopening ? '' : note.trim(),
        attachments: !reopening && composing && attachments.length ? attachments : undefined,
        action: action === 'complete' ? undefined : action,
        progress: reopening ? undefined : action === 'complete' ? 100 : progress ? Number(progress) : undefined,
      })
      setEvent(composing ? result.eventId : undefined)
      setAttachments([])
      if (!reopening) draft.clear()
      setShowPercent(false)
      toast.success(
        action === 'complete' || completing
          ? task.milestone
            ? '任务已完成，里程碑已达成'
            : '任务已完成'
          : action === 'block'
            ? '已标为受阻，创建人可在任务清单中查看'
            : action === 'undo'
              ? '已恢复完成前的状态'
              : '已记录到项目动态',
      )
      await refresh()
      saved?.()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '未能保存，请重试')
      await refresh()
    } finally {
      setBusy(false)
    }
  }
  const startDraft = () => {
    if (!note && !progress) {
      setEvent(undefined)
    }
  }
  return {
    busy,
    saving,
    composing,
    event,
    onFile,
    setUploading,
    note,
    setNote,
    progress,
    setProgress,
    showPercent,
    setShowPercent,
    startDraft,
    invalidProgress,
    conflict,
    completing,
    update,
    attachments,
    setAttachments,
    draft,
    error,
  }
}

export function ProgressEditor({
  task,
  editor,
  inline = false,
}: {
  task: Row
  editor: ReturnType<typeof useTaskProgress>
  inline?: boolean
}) {
  const id = useId()
  const noteId = inline ? id + '-note' : 'note'
  const progressId = inline ? id + '-progress' : 'progress'
  const {
    busy,
    composing,
    note,
    setNote,
    progress,
    setProgress,
    showPercent,
    setShowPercent,
    startDraft,
    invalidProgress,
    conflict,
    completing,
    update,
    attachments,
    setAttachments,
    draft,
    error,
  } = editor
  return (
    <div className="flex flex-col gap-3">
      <Field>
        <FieldLabel htmlFor={noteId}>记录进展</FieldLabel>
        <Textarea
          id={noteId}
          autoFocus={inline}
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
      <div className={inline ? 'flex flex-wrap items-end gap-2' : 'flex min-w-0 items-center justify-between gap-2'}>
        {!showPercent && !progress ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setShowPercent(true)}>
            {!inline && <Percent data-icon="inline-start" aria-hidden />}
            填写百分比
          </Button>
        ) : (
          <Field orientation={inline ? 'vertical' : 'horizontal'} className={inline ? 'max-w-32' : 'min-w-0 max-w-44'}>
            <FieldLabel htmlFor={progressId} className="whitespace-nowrap">进度（%）</FieldLabel>
            <Input
              id={progressId}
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
          size={inline ? 'default' : 'sm'}
          variant={inline || completing ? 'default' : 'outline'}
          disabled={busy || !!conflict || invalidProgress || (!note.trim() && !progress)}
          onClick={() => update()}
        >
          {completing ? '完成任务' : '保存进展'}
        </Button>
        {inline && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !!conflict || invalidProgress || completing}
            onClick={() => update(task.blockedAt ? 'resolve' : 'block')}
          >
            {task.blockedAt ? '已解决' : '遇到困难'}
          </Button>
        )}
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
      {composing && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          未提交 · 仅本机可见
          <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => {
            draft.clear()
            setAttachments([])
            setShowPercent(false)
          }}>放弃草稿</Button>
        </div>
      )}
      {conflict && (
        <Button type="button" variant="outline" onClick={draft.acknowledge}>
          任务已变化，核对后继续
        </Button>
      )}
      {inline && error && <FieldError>{error}</FieldError>}
    </div>
  )
}

export function TaskFooter({ task, editor, edit, structure }: {
  task: Row
  editor: ReturnType<typeof useTaskProgress>
  edit: () => void
  structure?: ReactNode
}) {
  if (!editable(task.project) || (!task.mine && !task.project.owned)) return null
  const { busy, conflict, progress, invalidProgress, completing, update, error } = editor
  const active = !task.group && task.mine && task.progress < 100
  const disabled = busy || !!conflict || invalidProgress
  const IssueIcon = task.blockedAt ? CircleCheck : CircleAlert
  return (
    <SheetFooter className="shrink-0 border-t bg-muted/30">
      {error && <FieldError role="alert">{error}</FieldError>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {active && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="me-auto" disabled={disabled || completing}>
                <Ellipsis data-icon="inline-start" aria-hidden />更多
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" className="w-auto">
              {!task.ongoing && !task.blockedAt && !progress && (
                <DropdownMenuItem disabled={disabled} onSelect={() => void update('start')}>
                  <Play />开始任务
                </DropdownMenuItem>
              )}
              <DropdownMenuItem disabled={disabled || completing} onSelect={() => void update(task.blockedAt ? 'resolve' : 'block')}>
                <IssueIcon />{task.blockedAt ? '已解决' : '遇到困难'}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {structure}
        {task.project.owned && !task.group && (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={edit}>
            <Pencil data-icon="inline-start" aria-hidden />编辑任务
          </Button>
        )}
        {active && !progress && (
          <Button type="button" size="sm" disabled={disabled} onClick={() => update('complete')}>
            <Check data-icon="inline-start" aria-hidden />完成任务
          </Button>
        )}
        {!task.group && task.mine && task.progress === 100 && (
          <>
            {task.undoable && (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => update('undo')}>
                撤销完成
              </Button>
            )}
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => update('reopen')}>
              需要返工，重开任务
            </Button>
          </>
        )}
      </div>
    </SheetFooter>
  )
}
