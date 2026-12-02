import { useMemo, useState, type ReactNode } from 'react'
import { CalendarClock, ChevronDown, ChevronUp, Eye, History, Pencil, Plus, Search, Trash2, UserRound } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Skeleton } from '@/components/ui/skeleton'
import type { ScheduleTask } from './api'
import { declaredRecipientIds, fmtDuration, asString, runStatusVariant, type ScheduleAccessView, type ScheduleIdentityView } from './format'
import { taskActionGate } from './gate'
import { TaskRunsPanel } from './RunsView'
import { describeCron } from './timeToCron'

interface UserTasksTabProps {
  tasks: ScheduleTask[]
  stateTasks: Record<string, Record<string, unknown>>
  loading: boolean
  /** GET /schedule access 块视图：任务动作门禁（查看/编辑/暂停/启用/删除）的分级依据。 */
  access: ScheduleAccessView
  /** 按任务 id 的归属/暂停标记（治理模式；旧轨为空映射）。 */
  identityMap: Record<string, ScheduleIdentityView>
  /** 是否可新建任务（canCreateTask 门禁；旧轨恒 true）。 */
  canCreate: boolean
  /** 不可新建时的原因（允许时为空串）。 */
  createDisabledReason: string
  onCreate: () => void
  onEdit: (task: ScheduleTask) => void
  onDelete: (id: string) => Promise<void>
  onToggle: (task: ScheduleTask, enabled: boolean) => Promise<void>
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="truncate text-xs">{children}</div>
    </div>
  )
}

/** 用户任务列表：按门禁区分 查看（只读对话框）/编辑、暂停/启用开关、删除，并按需展开执行记录。 */
export function UserTasksTab({ tasks, stateTasks, loading, access, identityMap, canCreate, createDisabledReason, onCreate, onEdit, onDelete, onToggle }: UserTasksTabProps) {
  const [query, setQuery] = useState('')
  const [runsOpen, setRunsOpen] = useState<Record<string, boolean>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ScheduleTask | null>(null)
  const [deleting, setDeleting] = useState(false)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return tasks
    return tasks.filter(task => {
      const haystack = [
        task.id,
        asString(task.label),
        task.cron,
        asString(task.instruction),
        asString(task.created_by),
      ].join('\n').toLowerCase()
      return haystack.includes(q)
    })
  }, [tasks, query])

  const toggle = async (task: ScheduleTask, enabled: boolean) => {
    setBusyId(task.id)
    try {
      await onToggle(task, enabled)
    } finally {
      setBusyId(null)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await onDelete(deleteTarget.id)
      setDeleteTarget(null)
    } catch {
      // 失败已由父级 toast 展示，保留确认框供重试。
    } finally {
      setDeleting(false)
    }
  }

  if (loading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-9 w-full max-w-md" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    )
  }

  if (tasks.length === 0) {
    return (
      <EmptyState
        icon={<CalendarClock className="size-4" />}
        title="还没有定时任务"
        desc="任务按 cron 频率调度。启用权限治理时，私聊通知的收件人由定时推送策略决定。"
        action={(
          <Button type="button" onClick={onCreate} disabled={!canCreate} title={createDisabledReason || undefined}>
            <Plus className="size-4" />新建第一个任务
          </Button>
        )}
      />
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-56 flex-1 sm:max-w-md">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索标题、ID、cron、任务内容或创建人"
            className="pl-9"
            aria-label="搜索定时任务"
          />
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>共 {tasks.length} 个任务</span>
          <span>·</span>
          <span>已启用 {tasks.filter(task => task.enabled !== false).length} 个</span>
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState title="没有匹配的任务" desc={`没有找到与「${query.trim()}」相关的任务。`} />
      ) : (
        <div className="space-y-3">
          {filtered.map(task => {
            const enabled = task.enabled !== false
            const state = stateTasks[task.id] ?? {}
            const nextRun = asString(state.next_run)
            const lastFired = asString(state.last_fired_at)
            const lastStatus = asString(state.last_status)
            const lastReport = asString(state.last_report)
            const recipients = declaredRecipientIds(task.recipients)
            const description = describeCron(task.cron)
            const openRuns = Boolean(runsOpen[task.id])
            // 动作门禁：查看/编辑（执行内容）/暂停/启用/删除分级；非治理旧轨全开。
            const gate = taskActionGate(access, task, identityMap[task.id])
            const switchBlocked = gate.governed && (enabled ? !gate.pause : !gate.enable)
            const switchReason = switchBlocked
              ? (enabled ? '需登录绑定工号后才能暂停' : '重新启用仅限任务可信所有者本人（且当前保留 schedule+agent 能力）')
              : ''
            return (
              <Card key={task.id} size="sm" className="gap-3 py-3">
                <CardContent className="space-y-3">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-sm font-bold">{asString(task.label) || '未命名任务'}</h3>
                        <Badge variant={enabled ? 'default' : 'secondary'}>{enabled ? '已启用' : '已停用'}</Badge>
                        {gate.paused && (
                          <Badge variant="warning" title={gate.note || undefined}>闸门暂停{gate.note ? `：${gate.note}` : ''}</Badge>
                        )}
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{task.id}</code>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock className="size-3.5" />
                          {description || '自定义 cron'}
                        </span>
                        <span>cron <code className="rounded bg-muted px-1 py-0.5 font-mono">{task.cron || '—'}</code></span>
                        <span>下次执行 <span className="font-mono text-foreground">{nextRun || '—'}</span></span>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <span title={switchReason || undefined}>
                        <Switch
                          checked={enabled}
                          disabled={busyId === task.id || switchBlocked}
                          onCheckedChange={checked => void toggle(task, checked)}
                          aria-label={enabled ? `停用任务 ${asString(task.label) || task.id}` : `启用任务 ${asString(task.label) || task.id}`}
                        />
                      </span>
                      <Button type="button" variant="outline" size="xs" onClick={() => onEdit(task)}>
                        {gate.editExecution
                          ? <><Pencil className="size-3.5" />编辑</>
                          : <><Eye className="size-3.5" />查看</>}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setRunsOpen(prev => ({ ...prev, [task.id]: !prev[task.id] }))}
                        aria-expanded={openRuns}
                      >
                        <History className="size-3.5" />
                        {openRuns ? '收起记录' : '执行记录'}
                        {openRuns ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="text-destructive hover:text-destructive"
                        disabled={!gate.remove}
                        title={gate.governed && !gate.remove ? '需登录绑定工号后才能删除' : undefined}
                        onClick={() => setDeleteTarget(task)}
                      >
                        <Trash2 className="size-3.5" />删除
                      </Button>
                    </div>
                  </div>

                  <div className="rounded-md border bg-muted/20 px-3 py-2">
                    <div className="mb-1 text-[11px] font-medium text-muted-foreground">任务内容</div>
                    <p className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
                      {asString(task.instruction) || '（空）'}
                    </p>
                  </div>

                  <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-4">
                    <Stat label="上次状态">
                      {lastStatus ? (
                        <Badge variant={runStatusVariant(lastStatus)} className="font-mono text-[11px]">{lastStatus}</Badge>
                      ) : '—'}
                    </Stat>
                    <Stat label="上次耗时">{fmtDuration(state.last_duration_ms)}</Stat>
                    <Stat label="上次执行">
                      <span className="font-mono">{lastFired || '—'}</span>
                    </Stat>
                    <Stat label="创建人">
                      <span className="inline-flex items-center gap-1">
                        <UserRound className="size-3 text-muted-foreground" />
                        {asString(task.created_by) || '—'}
                        {asString(task.creator_role) && <span className="text-muted-foreground">（{asString(task.creator_role)}）</span>}
                      </span>
                    </Stat>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <History className="size-3.5" />上次结果：
                    </span>
                    {lastReport ? (
                      <span className="line-clamp-1 max-w-full font-mono text-muted-foreground">{lastReport}</span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Label className="text-xs text-muted-foreground">收件人</Label>
                    {recipients.length > 0 ? (
                      recipients.map(id => <Badge key={id} variant="info" className="font-mono text-[11px]">{id}</Badge>)
                    ) : (
                      <span className="text-xs text-muted-foreground">未声明（只执行，不通知）</span>
                    )}
                    <span className="text-[11px] text-muted-foreground">
                      {gate.governed ? '实际投递以定时推送授权为准' : '以任务内容中的「收件人：」行为准'}
                    </span>
                  </div>

                  {openRuns && (
                    <div className="border-t pt-3">
                      <TaskRunsPanel taskId={task.id} />
                    </div>
                  )}
                </CardContent>
              </Card>
            )
          })}
        </div>
      )}

      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除定时任务？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除任务「{asString(deleteTarget?.label) || deleteTarget?.id}」，该操作不可撤销；已产生的历史执行记录仍会保留在执行记录中。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={event => {
                event.preventDefault()
                void confirmDelete()
              }}
            >
              {deleting ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
