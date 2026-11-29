import { Fragment, useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, History, RefreshCw } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { fetchScheduleRuns, type ScheduleRun } from './api'
import {
  asString,
  deliveryCounts,
  deliveryStatusVariant,
  errorMessage,
  fmtDuration,
  runRecipients,
  runStatusVariant,
} from './format'

interface RunsTableProps {
  runs: ScheduleRun[]
  loading: boolean
  error: string
  onRefresh: () => void
  /** 全局执行记录显示任务列；单任务卡片里不需要。 */
  showTask?: boolean
  emptyDesc?: string
}

/** 执行记录表格：状态、耗时、收件人投递状态，展开行保留完整输出。 */
export function RunsTable({ runs, loading, error, onRefresh, showTask = true, emptyDesc }: RunsTableProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const toggle = (id: string) => setExpanded(prev => ({ ...prev, [id]: !prev[id] }))
  const columnCount = showTask ? 7 : 6

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">共 {runs.length} 条执行记录（按触发时间倒序）</p>
        <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} />
          刷新记录
        </Button>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>执行记录加载失败</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <Button type="button" variant="outline" size="xs" onClick={onRefresh}>重试</Button>
          </AlertDescription>
        </Alert>
      )}

      {loading && runs.length === 0 ? (
        <div className="space-y-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : runs.length === 0 ? (
        <EmptyState
          icon={<History className="size-4" />}
          title="暂无执行记录"
          desc={emptyDesc ?? '任务到达执行时间后，这里会保留每次执行的结果全文、状态、耗时与收件人投递记录。'}
        />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>触发时间</TableHead>
              {showTask && <TableHead>任务</TableHead>}
              <TableHead>状态</TableHead>
              <TableHead>耗时</TableHead>
              <TableHead>收件人</TableHead>
              <TableHead>触发 / 尝试</TableHead>
              <TableHead className="text-right">结果</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.map((run, index) => {
              const key = run.run_id || `${run.task_id}-${run.fired_at}-${index}`
              const open = Boolean(expanded[key])
              const recipients = runRecipients(run.recipients)
              const counts = deliveryCounts(recipients)
              return (
                <Fragment key={key}>
                  <TableRow data-state={open ? 'selected' : undefined}>
                    <TableCell className="align-top whitespace-nowrap font-mono text-xs">
                      {asString(run.fired_at) || '—'}
                    </TableCell>
                    {showTask && (
                      <TableCell className="align-top">
                        <div className="max-w-44 truncate font-medium">{asString(run.label) || asString(run.task_id) || '—'}</div>
                        <div className="max-w-44 truncate font-mono text-xs text-muted-foreground">{asString(run.task_id)}</div>
                      </TableCell>
                    )}
                    <TableCell className="align-top">
                      <Badge variant={runStatusVariant(run.status)} className="font-mono">
                        {asString(run.status) || '—'}
                      </Badge>
                    </TableCell>
                    <TableCell className="align-top whitespace-nowrap">{fmtDuration(run.duration_ms)}</TableCell>
                    <TableCell className="max-w-64 align-top whitespace-normal">
                      {recipients.length === 0 ? (
                        <span className="text-xs text-muted-foreground">—（未通知）</span>
                      ) : (
                        <div className="space-y-1">
                          <div className="flex flex-wrap gap-1">
                            {recipients.map((r, i) => (
                              <Badge
                                key={`${r.id}-${i}`}
                                variant={deliveryStatusVariant(r.status)}
                                className="font-mono text-[11px]"
                                title={r.error}
                              >
                                {r.id} · {r.status}
                              </Badge>
                            ))}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            已发送 {counts.sent} · 失败 {counts.failed} · 未发送 {counts.skipped}
                            {counts.other > 0 ? ` · 未知 ${counts.other}` : ''}
                          </div>
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="align-top whitespace-nowrap text-xs text-muted-foreground">
                      <div>{asString(run.trigger) || '—'}</div>
                      <div>尝试 {typeof run.attempts === 'number' ? run.attempts : '—'} 次</div>
                    </TableCell>
                    <TableCell className="align-top text-right">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => toggle(key)}
                        aria-expanded={open}
                        aria-label={open ? '收起执行结果' : '展开执行结果'}
                      >
                        {open ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                        {open ? '收起' : '详情'}
                      </Button>
                    </TableCell>
                  </TableRow>
                  {open && (
                    <TableRow className="bg-muted/25 hover:bg-muted/25">
                      <TableCell colSpan={columnCount} className="whitespace-normal">
                        <div className="space-y-3 py-2">
                          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
                            <span>记录 ID：<span className="font-mono">{asString(run.run_id) || '—'}</span></span>
                            <span>完成时间：<span className="font-mono">{asString(run.finished_at) || '—'}</span></span>
                            <span className="flex items-center gap-1">
                              投递状态：
                              <Badge variant={deliveryStatusVariant(run.delivery_status)} className="font-mono text-[11px]">
                                {asString(run.delivery_status) || '—'}
                              </Badge>
                            </span>
                          </div>
                          {recipients.some(r => r.error) && (
                            <div className="space-y-1 text-xs text-destructive">
                              {recipients.filter(r => r.error).map((r, i) => (
                                <div key={`${r.id}-err-${i}`}>{r.id}：{r.error}</div>
                              ))}
                            </div>
                          )}
                          <div className="space-y-1">
                            <Label className="text-xs text-muted-foreground">执行结果全文</Label>
                            <pre className="max-h-72 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-code p-3 font-mono text-xs leading-relaxed text-code-foreground">
                              {asString(run.result) || '（无输出）'}
                            </pre>
                          </div>
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              )
            })}
          </TableBody>
        </Table>
      )}
    </div>
  )
}

/** 单个任务的执行记录（嵌在任务卡片里，按需加载 / 手动刷新）。 */
export function TaskRunsPanel({ taskId }: { taskId: string }) {
  const [runs, setRuns] = useState<ScheduleRun[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await fetchScheduleRuns({ taskId, limit: 20 })
      setRuns(Array.isArray(data.runs) ? data.runs : [])
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [taskId])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <RunsTable
      runs={runs}
      loading={loading}
      error={error}
      onRefresh={() => void load()}
      showTask={false}
      emptyDesc="该任务还没有执行记录；到达执行时间后，这里会保留结果全文与收件人投递状态。"
    />
  )
}

export interface RunsTaskOption {
  id: string
  label?: string
}

interface GlobalRunsTabProps {
  taskOptions: RunsTaskOption[]
}

/** 全局「执行记录」Tab：全部任务汇总，可按任务过滤、切换条数。 */
export function GlobalRunsTab({ taskOptions }: GlobalRunsTabProps) {
  const [taskId, setTaskId] = useState('all')
  const [limit, setLimit] = useState('50')
  const [runs, setRuns] = useState<ScheduleRun[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await fetchScheduleRuns({
        ...(taskId === 'all' ? {} : { taskId }),
        limit: Number(limit),
      })
      setRuns(Array.isArray(data.runs) ? data.runs : [])
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [taskId, limit])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">任务</Label>
          <Select value={taskId} onValueChange={setTaskId}>
            <SelectTrigger className="w-64" aria-label="按任务过滤执行记录">
              <SelectValue placeholder="全部任务" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部任务</SelectItem>
              {taskOptions.map(task => (
                <SelectItem key={task.id} value={task.id}>
                  {task.label ? `${task.label}（${task.id}）` : task.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">显示条数</Label>
          <Select value={limit} onValueChange={setLimit}>
            <SelectTrigger className="w-32" aria-label="执行记录显示条数">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="20">最近 20 条</SelectItem>
              <SelectItem value="50">最近 50 条</SelectItem>
              <SelectItem value="100">最近 100 条</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <RunsTable
        runs={runs}
        loading={loading}
        error={error}
        onRefresh={() => void load()}
        showTask
        emptyDesc="所选任务还没有执行记录。任务每次执行后，结果全文、状态、耗时和收件人投递记录都会保留在这里。"
      />
    </div>
  )
}
