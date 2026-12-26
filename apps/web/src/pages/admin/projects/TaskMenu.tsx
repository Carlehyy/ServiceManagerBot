import { useState } from 'react'
import { Ellipsis } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Field, FieldLabel, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { editable, root, type Editor, type Row } from './model'
import { projectRequest } from './request'

export function TaskMenu({
  row,
  edit,
  refresh,
  detail = false,
}: {
  row: Row
  edit: (e: Editor) => void
  refresh: () => Promise<void>
  detail?: boolean
}) {
  const p = row.project
  const manage = p.owned && editable(p)
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<{ row: Row; action: 'mark' | 'split' }>()
  const [value, setValue] = useState('')
  const [error, setError] = useState('')

  if (!manage && !detail) return null
  async function taskAction(
    snapshot: Row,
    body: { action: 'mark'; marked: boolean; due?: string } | { action: 'split'; titles: string[] },
  ) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await projectRequest('POST', root + '/tasks/' + snapshot.id + '/actions', { revision: snapshot.revision, ...body })
      setDialog(undefined)
      toast.success(
        body.action === 'split' ? '已添加子任务' : body.marked ? '已设为里程碑，完成任务时自动达成' : '已取消里程碑标记',
      )
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : '未能保存，请重试'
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
    setDialog({ row, action: 'split' })
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={row.title + ' 操作'} disabled={busy}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {detail && (
            <DropdownMenuItem onSelect={() => edit({ type: 'detail', task: row })}>
              {row.mine ? '查看与更新进度' : '查看详情'}
            </DropdownMenuItem>
          )}
          {manage && !row.group && (
            <>
              <DropdownMenuItem onSelect={() => edit({ type: 'task', task: row, project: p })}>编辑任务</DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  if (row.due) void taskAction(row, { action: 'mark', marked: !row.milestone })
                  else {
                    setError('')
                    setValue('')
                    setDialog({ row, action: 'mark' })
                  }
                }}
              >
                {row.milestone ? '取消里程碑' : '设为里程碑'}
              </DropdownMenuItem>
            </>
          )}
          {manage && !row.originalDue && !row.ongoing && !row.blockedAt && !row.parent && (
            <DropdownMenuItem onSelect={split}>{row.group ? '添加子任务' : '拆分子任务'}</DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog && (
        <Dialog
          open={!!dialog}
          onOpenChange={(v) => {
            if (!v && !busy) setDialog(undefined)
          }}
        >
          {dialog && (
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{dialog.action === 'mark' ? '设为里程碑' : '添加子任务'}</DialogTitle>
                <DialogDescription>
                  {dialog.action === 'mark'
                    ? '选定交付日期后，这项任务将在项目和日历中突出显示。'
                    : dialog.row.group
                      ? '每行一项，默认由你负责。'
                      : '首项由 ' +
                        dialog.row.assignee.name +
                        ' 负责，' +
                        (dialog.row.due ? [dialog.row.start, dialog.row.due].filter(Boolean).join(' 至 ') : '待排期') +
                        '。其余由你负责，后续可改派。'}
                </DialogDescription>
              </DialogHeader>
              <Field>
                <FieldLabel htmlFor="change">{dialog.action === 'mark' ? '截止日期' : '每行一个子任务'}</FieldLabel>
                {dialog.action === 'mark' ? (
                  <Input id="change" type="date" value={value} onChange={(e) => setValue(e.target.value)} />
                ) : (
                  <Textarea id="change" value={value} onChange={(e) => setValue(e.target.value)} />
                )}
                {error && <FieldError>{error}</FieldError>}
              </Field>
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={() => setDialog(undefined)} disabled={busy}>
                  取消
                </Button>
                <Button
                  type="button"
                  disabled={busy || !value.trim()}
                  onClick={() =>
                    taskAction(
                      dialog.row,
                      dialog.action === 'mark'
                        ? { action: 'mark', marked: true, due: value }
                        : {
                            action: 'split',
                            titles: value
                              .split('\n')
                              .map((s) => s.trim())
                              .filter(Boolean),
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
