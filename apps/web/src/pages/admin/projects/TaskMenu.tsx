import { dateWarning, milestoneDelay } from './coordination'
import { useState } from 'react'
import { Ellipsis, Eye, Flag, FlagOff, SquarePen } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Field, FieldLabel, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { editable, root, type Editor, type Row } from './model'
import { ActionHint } from './ActionHint'
import { projectRequest } from './request'

type Props = {
  row: Row
  edit: (e: Editor) => void
  refresh: () => Promise<void>
}

export function TaskActions({ row, edit, refresh }: Props) {
  const manage = editable(row.project) && row.project.owned
  return (
    <div className="flex items-center justify-center gap-1">
      <ActionHint label="查看详情">
        <Button type="button" variant="ghost" size="icon-sm" aria-label={'查看详情 ' + row.title}
          onClick={() => edit({ type: 'detail', task: row })}>
          <Eye aria-hidden />
        </Button>
      </ActionHint>
      {manage && !row.group && (
        <ActionHint label="编辑任务">
          <Button type="button" variant="ghost" size="icon-sm" aria-label={'编辑任务 ' + row.title}
            onClick={() => edit({ type: 'task', task: row, project: row.project })}>
            <SquarePen aria-hidden />
          </Button>
        </ActionHint>
      )}
      {manage && (!row.parent || row.milestone) && <TaskMenu row={row} refresh={refresh} mode="milestone" />}
    </div>
  )
}

export function TaskStructureActions({ row, refresh, onCancel }: Pick<Props, 'row' | 'refresh'> & { onCancel: () => void }) {
  if (!editable(row.project) || !row.project.owned || row.parent || (!row.group && (row.ongoing || row.blockedAt))) return null
  const emptyParent = row.group && !row.project.tasks.some((task) => task.parent === row.id && !task.cancelled)
  return <TaskMenu row={row} refresh={refresh} mode="structure" emptyParent={emptyParent} onCancel={onCancel} />
}

function TaskMenu({ row, refresh, mode, emptyParent, onCancel }: Pick<Props, 'row' | 'refresh'> & {
  mode: 'milestone' | 'structure'
  emptyParent?: boolean
  onCancel?: () => void
}) {
  const p = row.project
  const [decision, setDecision] = useState<{ row: Row; action: 'cancel' | 'restore' }>()
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<{ row: Row; action: 'mark' | 'split' }>()
  const [value, setValue] = useState('')
  const [dates, setDates] = useState<string[]>([])
  const titles = dialog?.action === 'split' ? value.split('\n').map(s => s.trim()).filter(Boolean) : []
  const deadlines = titles.map((_, i) => dates[i] ?? (!i && !row.group ? row.due : ''))
  const invalidDates = !row.group && titles.length > 0 && row.start > deadlines[0]
  const warning = dialog?.action === 'mark' ? dateWarning(p, row, value, true) : ''
  const [error, setError] = useState('')

  async function taskAction(
    snapshot: Row,
    body:
      | { action: 'mark'; marked: boolean; due?: string }
      | { action: 'split'; titles: string[]; dates: string[] }
      | { action: 'cancel' | 'restore' },
  ) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await projectRequest('POST', root + '/tasks/' + snapshot.id + '/actions', {
        revision: snapshot.revision,
        ...body,
      })
      setDialog(undefined)
      setDecision(undefined)
      if (body.action === 'cancel') onCancel?.()
      toast.success(
        body.action === 'mark'
          ? body.marked
            ? '已设为里程碑，完成任务时自动达成'
            : '已取消里程碑标记'
          : { split: '已添加子任务', restore: '已恢复为普通任务', cancel: '已取消父任务' }[body.action],
      )
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : '未能保存，请重试'
      if (e instanceof ApiError && e.status === 409) setDecision(undefined)
      setError(msg)
      toast.error(msg)
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  const split = () => {
    setValue('')
    setError('')
    setDates([])
    setDialog({ row, action: 'split' })
  }
  const milestoneAction = row.milestone ? '取消里程碑' : '设为里程碑'
  function mark() {
    if (row.milestone || (!row.group && row.due)) {
      void taskAction(row, { action: 'mark', marked: !row.milestone })
    } else {
      setError('')
      setValue(p.tasks.find((task) => task.id === row.id)?.due ?? row.due)
      setDialog({ row, action: 'mark' })
    }
  }
  return (
    <>
      {mode === 'milestone' ? (
        <ActionHint label={milestoneAction}>
          <Button type="button" variant="ghost" size="icon-sm" disabled={busy}
            aria-label={milestoneAction + ' ' + row.title} onClick={mark}>
            {row.milestone ? <FlagOff aria-hidden /> : <Flag aria-hidden />}
          </Button>
        </ActionHint>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="sm" disabled={busy}>
              <Ellipsis data-icon="inline-start" aria-hidden />子任务操作
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top">
            <DropdownMenuItem onSelect={split}>{row.group ? '添加子任务' : '拆分子任务'}</DropdownMenuItem>
            {emptyParent && (
              <>
                <DropdownMenuItem onSelect={() => setDecision({ row, action: 'restore' })}>恢复为普通任务</DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={() => setDecision({ row, action: 'cancel' })}>取消父任务</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {decision && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDecision(undefined)
          }}
        >
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle>{decision.action === 'restore' ? '恢复为普通任务？' : '取消父任务？'}</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                「{decision.row.title}」
                {decision.action === 'restore'
                  ? '将由你负责，保留原有进展记录和资料。之后可以编辑任务并改派。'
                  : '将不再计入项目进度和里程碑，历史记录保留。'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel variant="ghost" disabled={busy}>
                返回
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                variant={decision.action === 'cancel' ? 'destructive' : 'default'}
                onClick={(e) => {
                  e.preventDefault()
                  void taskAction(decision.row, { action: decision.action })
                }}
              >
                {decision.action === 'cancel' ? '确认取消' : '确认恢复'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {dialog && (
        <Dialog
          open={!!dialog}
          onOpenChange={(v) => {
            if (!v && !busy) setDialog(undefined)
          }}
        >
          {dialog && (
            <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-md">
              <DialogHeader className="shrink-0">
                <DialogTitle>{dialog.action === 'mark' ? '设为里程碑' : '添加子任务'}</DialogTitle>
                <DialogDescription className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                  <span className="block truncate font-medium text-foreground" title={dialog.row.title}>{dialog.row.title}</span>
                  {dialog.action === 'mark'
                    ? '选定交付日期后，项目和日历会突出显示这项任务。'
                    : dialog.row.group
                      ? '新增子任务默认由你负责。'
                      : '首项由 ' +
                        dialog.row.assignee.name +
                        ' 负责，' +
                        (dialog.row.due ? [dialog.row.start, dialog.row.due].filter(Boolean).join(' 至 ') : '待排期') +
                        '。其余由你负责，后续可改派。'}
                </DialogDescription>
              </DialogHeader>
              <div className="-mx-1 flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-1">
                <Field>
                  <FieldLabel htmlFor="change">{dialog.action === 'mark' ? '截止日期' : '每行一个子任务'}</FieldLabel>
                  {dialog.action === 'mark' ? (
                    <Input id="change" type="date" value={value} onChange={(e) => setValue(e.target.value)} />
                  ) : (
                    <Textarea id="change" className="max-h-32" value={value} onChange={(e) => {
                      const next = e.target.value.split('\n').map(s => s.trim()).filter(Boolean)
                      setDates(next.map((title, i) => titles[i] === title || next.length === titles.length ? deadlines[i] : (!i && !row.group ? row.due : '')))
                      setValue(e.target.value)
                    }} />
                  )}
                  {warning && <Badge variant="warning-light">{warning}</Badge>}
                  {titles.length > 30 && <FieldError>一次最多添加 30 项</FieldError>}
                  {invalidDates && <FieldError>第一项的截止日不能早于计划开始日 {row.start}</FieldError>}
                  {error && <FieldError>{error}</FieldError>}
                </Field>
                {titles.slice(0, 30).map((title, i) => {
                  const inherit = !i && !row.group
                  const delay = row.milestone && milestoneDelay(deadlines[i], row.due)
                  return (
                    <div key={i} className="flex min-w-0 flex-wrap items-center gap-2 border-t pt-3">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className="truncate text-sm" title={title}>{title}</span>
                        <span className="truncate text-xs text-muted-foreground">{inherit ? row.assignee.name : '我'} · {deadlines[i] ? '截止日期' : '待排期'}</span>
                        {!!delay && <Badge variant="warning-light">晚于里程碑 {delay} 天</Badge>}
                      </div>
                      <Input type="date" aria-label={title + ' 截止日期'} className="w-40" disabled={busy}
                        min={(inherit && row.start) || '1900-01-01'} max="9999-12-31" value={deadlines[i]}
                        onChange={(e) => setDates(deadlines.map((date, index) => index === i ? e.target.value : date))} />
                    </div>
                  )
                })}
              </div>
              <DialogFooter className="shrink-0 flex-row justify-end">
                <Button type="button" variant="outline" onClick={() => setDialog(undefined)} disabled={busy}>
                  取消
                </Button>
                <Button
                  type="button"
                  disabled={busy || !value.trim() || titles.length > 30 || invalidDates}
                  onClick={() =>
                    taskAction(
                      dialog.row,
                      dialog.action === 'mark'
                        ? { action: 'mark', marked: true, due: value }
                        : {
                            action: 'split',
                            titles,
                            dates: deadlines,
                          },
                    )
                  }
                >
                  保存
                </Button>
              </DialogFooter>
            </DialogContent>
          )}
        </Dialog>
      )}
    </>
  )
}
