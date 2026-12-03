import { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarClock, Plus, RefreshCw, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { ADMIN_PERMISSION_LINKS } from '@/lib/router'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  deleteScheduleTask,
  fetchSchedule,
  updateScheduleTask,
  type ScheduleResp,
  type ScheduleTask,
} from './api'
import { errorMessage, schedulerStateTasks, scheduleAccessView, scheduleIdentityMap } from './format'
import { canCreateTask } from './gate'
import { GlobalRunsTab, type RunsTaskOption } from './RunsView'
import { RawJsonTab, SystemTasksTab, useSystemEditor } from './SystemTasksTab'
import { TaskDialog } from './TaskDialog'
import { UserTasksTab } from './TaskList'

function modeLabel(mode: string | undefined): string {
  if (mode === 'shared') return '共享模式'
  if (mode === 'isolated') return '隔离模式'
  return mode ? mode : '未知'
}

function PathRow({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <code className="block truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]" title={value}>{value || '—'}</code>
    </div>
  )
}

/** 定时任务管理：用户任务 CRUD、执行记录、系统任务编辑与源码 JSON。 */
export function BotSchedulePage() {
  const [resp, setResp] = useState<ScheduleResp | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<ScheduleTask | null>(null)

  const load = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true)
    else setLoading(true)
    setError('')
    try {
      setResp(await fetchSchedule())
    } catch (e) {
      const message = errorMessage(e)
      setError(message)
      if (silent) toast.error(message)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const mode = resp?.mode
  const schedulerEnabled = resp?.schedulerEnabled
  const canWriteSystem = resp?.canWriteSystem !== false
  const disabledReason = canWriteSystem
    ? ''
    : mode === 'isolated'
      ? '当前为隔离模式：系统任务由各自的对话调度器处理，后台只读；只有共享模式（SMBOT_SCHEDULER=1）下系统任务会被加载执行并可编辑。'
      : '服务端返回系统任务不可写（canWriteSystem=false），请检查文件权限或运行模式配置。'

  const editor = useSystemEditor(resp, canWriteSystem, disabledReason, () => load(true))
  const stateTasks = useMemo(() => schedulerStateTasks(resp?.state), [resp])
  const access = useMemo(() => scheduleAccessView(resp?.access), [resp])
  /** 按任务 id 映射的归属/暂停信息（access.identity 或顶层 identity，位置兼容）。 */
  const identityMap = useMemo(() => scheduleIdentityMap(resp?.access, resp), [resp])
  /** 创建门禁：非治理旧轨全开；治理下需登录绑定 + schedule + agent（canManageAgentTasks）。 */
  const createGate = useMemo(() => canCreateTask(access), [access])

  const userTasks = useMemo<ScheduleTask[]>(() => {
    const raw = resp?.user && typeof resp.user === 'object' ? resp.user.tasks : undefined
    if (!Array.isArray(raw)) return []
    return raw
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      .filter(item => typeof item.id === 'string' && item.id.trim() !== '' && typeof item.cron === 'string')
      .map(item => item as ScheduleTask)
  }, [resp])

  const runsTaskOptions = useMemo<RunsTaskOption[]>(() => {
    const options: RunsTaskOption[] = userTasks.map(task => ({ id: task.id, label: task.label }))
    for (const task of editor.tasks) {
      const id = typeof task.id === 'string' ? task.id.trim() : ''
      if (!id || options.some(option => option.id === id)) continue
      options.push({ id, label: typeof task.label === 'string' ? task.label : undefined })
    }
    return options
  }, [userTasks, editor.tasks])

  const openCreate = () => {
    setEditing(null)
    setDialogOpen(true)
  }

  const openEdit = (task: ScheduleTask) => {
    setEditing(task)
    setDialogOpen(true)
  }

  const handleSaved = () => {
    setDialogOpen(false)
    setEditing(null)
    void load(true)
  }

  const handleDelete = async (id: string) => {
    try {
      await deleteScheduleTask(id)
      toast.success('定时任务已删除')
      await load(true)
    } catch (e) {
      toast.error(errorMessage(e))
      throw e
    }
  }

  const handleToggle = async (task: ScheduleTask, enabled: boolean) => {
    try {
      await updateScheduleTask(task.id, { enabled })
      toast.success(enabled ? '任务已启用' : '任务已停用')
      await load(true)
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  const head = (
    <PageHead
      eyebrow="管理"
      title="定时任务"
      desc="定时任务由 ServiceManagerBot 按 cron 自动调度。权限治理下，收件人只能从角色的定时推送范围内勾选。未选收件人的任务只执行、不通知。"
      right={(
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => void load(true)} disabled={loading || refreshing}>
            <RefreshCw className={refreshing ? 'size-4 animate-spin' : 'size-4'} />
            刷新
          </Button>
          <Button type="button" onClick={openCreate} disabled={!createGate.allowed} title={createGate.reason || undefined}>
            <Plus className="size-4" />
            新建任务
          </Button>
        </div>
      )}
    />
  )

  if (loading && !resp) {
    return (
      <div className="space-y-4">
        {head}
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-10 w-full max-w-lg" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }

  if (!resp) {
    return (
      <div className="space-y-4">
        {head}
        <Alert variant="destructive">
          <AlertTitle>定时任务数据加载失败</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{error || '请求失败，请稍后重试'}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重试</Button>
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const schedulerState = schedulerEnabled === undefined
    ? { label: '未知', variant: 'secondary' as const, detail: '当前后端未返回调度器状态' }
    : schedulerEnabled
      ? { label: '已启用', variant: 'default' as const, detail: '共享调度器会按频率自动执行任务' }
      : { label: '已停用', variant: 'destructive' as const, detail: '任务不会自动执行，需 SMBOT_SCHEDULER=1' }

  return (
    <div className="space-y-4">
      {head}

      {error && (
        <Alert variant="destructive">
          <AlertTitle>最近一次刷新失败</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void load(true)}>重试</Button>
          </AlertDescription>
        </Alert>
      )}

      {schedulerEnabled === false && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>调度器未启用：任务不会自动执行</AlertTitle>
          <AlertDescription>
            需设置环境变量 <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">SMBOT_SCHEDULER=1</code> 并重启服务。
            在启用之前，创建、编辑、删除任务和查看历史记录仍然可用。
          </AlertDescription>
        </Alert>
      )}

      {!createGate.allowed && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>当前账号不能新建定时任务</AlertTitle>
          <AlertDescription>
            {createGate.reason}。
            {!access.ownerLabel ? (
              <a href={ADMIN_PERMISSION_LINKS.bindings}>去绑定工号</a>
            ) : (
              <a href={ADMIN_PERMISSION_LINKS.roleCapabilities}>权限配置 · 角色配置</a>
            )}
          </AlertDescription>
        </Alert>
      )}

      <Card size="sm" className="gap-0 py-4">
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
          <CardTitle className="flex items-center gap-2 text-sm"><CalendarClock className="size-4" />运行信息</CardTitle>
          <span className="text-[11px] text-muted-foreground">数据文件与调度状态</span>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
            <div className="space-y-1">
              <div className="text-[11px] text-muted-foreground">运行模式</div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={mode === 'shared' ? 'default' : mode === 'isolated' ? 'secondary' : 'outline'}>
                  {modeLabel(mode)}
                </Badge>
                <span className="text-[11px] text-muted-foreground">
                  {mode === 'shared' ? '共享任务 + 系统任务会执行' : mode === 'isolated' ? '仅各自对话任务，系统任务只读' : '旧版后端未返回模式'}
                </span>
              </div>
            </div>
            <div className="space-y-1">
              <div className="text-[11px] text-muted-foreground">调度器</div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={schedulerState.variant}>{schedulerState.label}</Badge>
                <span className="text-[11px] text-muted-foreground">{schedulerState.detail}</span>
              </div>
            </div>
            <div className="space-y-1">
              <div className="text-[11px] text-muted-foreground">系统任务写入</div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={canWriteSystem ? 'default' : 'warning'}>{canWriteSystem ? '可写' : '只读'}</Badge>
                <span className="text-[11px] text-muted-foreground">{canWriteSystem ? '共享模式可编辑系统任务' : disabledReason}</span>
              </div>
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            <PathRow label="系统任务文件" value={resp.paths?.system} />
            <PathRow label="用户任务文件" value={resp.paths?.user} />
            <PathRow label="调度状态文件" value={resp.paths?.schedulerState} />
            <PathRow label="执行记录文件" value={resp.paths?.runs} />
          </div>
        </CardContent>
      </Card>

      <Tabs defaultValue="tasks" className="gap-4">
        <TabsList className="grid w-full grid-cols-2 sm:grid-cols-4">
          <TabsTrigger value="tasks">任务（{userTasks.length}）</TabsTrigger>
          <TabsTrigger value="runs">执行记录</TabsTrigger>
          <TabsTrigger value="system">系统任务（{editor.tasks.length}）</TabsTrigger>
          <TabsTrigger value="json">源码 JSON</TabsTrigger>
        </TabsList>

        <TabsContent value="tasks">
          <UserTasksTab
            tasks={userTasks}
            stateTasks={stateTasks}
            loading={loading}
            access={access}
            identityMap={identityMap}
            canCreate={createGate.allowed}
            createDisabledReason={createGate.reason}
            onCreate={openCreate}
            onEdit={openEdit}
            onDelete={handleDelete}
            onToggle={handleToggle}
          />
        </TabsContent>

        <TabsContent value="runs">
          <GlobalRunsTab taskOptions={runsTaskOptions} />
        </TabsContent>

        <TabsContent value="system">
          <SystemTasksTab
            editor={editor}
            canWriteSystem={canWriteSystem}
            disabledReason={disabledReason}
            stateTasks={stateTasks}
            systemPath={resp.paths?.system}
          />
        </TabsContent>

        <TabsContent value="json">
          <RawJsonTab
            editor={editor}
            canWriteSystem={canWriteSystem}
            disabledReason={disabledReason}
            systemPath={resp.paths?.system}
          />
        </TabsContent>
      </Tabs>

      <TaskDialog
        key={editing?.id ?? 'new'}
        open={dialogOpen}
        task={editing}
        access={access}
        identity={editing ? identityMap[editing.id] : undefined}
        onOpenChange={open => {
          setDialogOpen(open)
          if (!open) setEditing(null)
        }}
        onSaved={handleSaved}
      />
    </div>
  )
}
