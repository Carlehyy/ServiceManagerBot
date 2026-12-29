import { dateWarning, milestoneDelay } from './coordination'
import { useState } from 'react'
import { Ellipsis, Eye, MessageSquareReply, SquarePen } from 'lucide-react'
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
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { ProgressEditor, useTaskProgress } from './TaskProgress'
import { projectRequest } from './request'

type Props = {
  row: Row
  edit: (e: Editor) => void
  refresh: () => Promise<void>
  emptyParent?: boolean
}

function ProgressAction({ row, refresh }: Pick<Props, 'row' | 'refresh'>) {
  const [open, setOpen] = useState(false)
  const editor = useTaskProgress(row, refresh, () => setOpen(false))
  const action = row.blockedAt ? '跟进' : '记录进展'
  const Icon = row.blockedAt ? MessageSquareReply : SquarePen
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!editor.busy) setOpen(next)
      }}
    >
      <ActionHint label={action}>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={action + ' ' + row.title}>
            <Icon aria-hidden />
          </Button>
        </PopoverTrigger>
      </ActionHint>
      <PopoverContent
        align="end"
        collisionPadding={12}
        aria-label={action + ' ' + row.title}
        className="w-80 max-w-[calc(100vw-2rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto"
      >
        <PopoverTitle className="wrap-anywhere">{row.title}</PopoverTitle>
        <ProgressEditor task={row} editor={editor} inline />
      </PopoverContent>
    </Popover>
  )
}

export function TaskActions(props: Props) {
  const { row, edit } = props
  const active = editable(row.project)
  return (
    <div className="flex items-center justify-end gap-1">
      {active && row.mine && !row.group && row.progress < 100 ? (
        <ProgressAction row={row} refresh={props.refresh} />
      ) : (
        <ActionHint label="查看详情">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={'查看详情 ' + row.title}
            onClick={() => edit({ type: 'detail', task: row })}
          >
            <Eye aria-hidden />
          </Button>
        </ActionHint>
      )}
      {active && row.project.owned && <TaskMenu {...props} />}
    </div>
  )
}

function TaskMenu({ row, edit, refresh, emptyParent }: Props) {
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
  return (
    <>
      <DropdownMenu>
        <ActionHint label="更多操作">
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={row.title + ' 操作'} disabled={busy}>
              <Ellipsis aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </ActionHint>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => edit({ type: 'detail', task: row })}>
            {row.mine && row.progress < 100 ? '查看详情与记录进展' : '查看详情'}
          </DropdownMenuItem>
          {!row.group && (
            <DropdownMenuItem onSelect={() => edit({ type: 'task', task: row, project: p })}>编辑任务</DropdownMenuItem>
          )}
          {(!row.parent || row.milestone) && (
            <DropdownMenuItem
              onSelect={() => {
                if (row.milestone || (!row.group && row.due)) {
                  void taskAction(row, { action: 'mark', marked: !row.milestone })
                } else {
                  setError('')
                  setValue(row.due)
                  setDialog({ row, action: 'mark' })
                }
              }}
            >
              {row.milestone ? '取消里程碑' : '设为里程碑'}
            </DropdownMenuItem>
          )}
          {!row.parent && (row.group || (!row.ongoing && !row.blockedAt)) && (
            <DropdownMenuItem onSelect={split}>{row.group ? '添加子任务' : '拆分子任务'}</DropdownMenuItem>
          )}
          {emptyParent && (
            <>
              <DropdownMenuItem onSelect={() => setDecision({ row, action: 'restore' })}>
                恢复为普通任务
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setDecision({ row, action: 'cancel' })}>
                取消父任务
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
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
