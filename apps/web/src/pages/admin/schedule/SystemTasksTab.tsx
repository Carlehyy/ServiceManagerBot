import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, FileJson2, Search, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { EmptyState } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { isValidCron } from './cron'
import { errorMessage, runStatusVariant } from './format'
import { saveSystemSchedule, type FileRoot, type ScheduleResp, type TaskDraft } from './api'

/** scheduler.ts Task 接口已认识的字段；表单之外的（params、created_by 等）原样保留。 */
const KNOWN_TASK_FIELDS = new Set([
  'id', 'label', 'cron', 'action', 'enabled', 'send_via', 'receiver', 'params', 'catchup',
  'catchup_window_sec', 'timeout_sec', 'retries', 'notify_on', 'raw_notify', 'instruction',
  'chat_key', 'created_by', 'creator_role', 'created_at',
])
const KNOWN_ROOT_FIELDS = new Set(['tasks', 'timezone', 'tick_sec'])
/** 表单中以文本输入、保存时需要还原为数字的数值字段。 */
const NUMERIC_TASK_FIELDS = ['catchup_window_sec', 'timeout_sec', 'retries'] as const

function normalizeNum(v: unknown): unknown {
  return typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v
}

/** 把「根 + 任务草稿」规范化成保存形状（数字字段还原），供保存与脏检查共用。 */
function canonicalSystem(root: FileRoot, tasks: TaskDraft[]): FileRoot {
  const r: FileRoot = { ...root }
  if ('tick_sec' in r) r.tick_sec = normalizeNum(r.tick_sec)
  const list = tasks.map(task => {
    const draft: TaskDraft = { ...task }
    for (const field of NUMERIC_TASK_FIELDS) {
      if (field in draft) draft[field] = normalizeNum(draft[field])
    }
    return draft
  })
  return { ...r, tasks: list }
}

function extractSystem(system: FileRoot | undefined): { root: FileRoot; tasks: TaskDraft[] } {
  const obj = system && typeof system === 'object' && !Array.isArray(system) ? system : {}
  const { tasks, ...root } = obj
  return {
    root,
    tasks: Array.isArray(tasks)
      ? tasks.map(item => (item && typeof item === 'object' && !Array.isArray(item) ? { ...(item as TaskDraft) } : {}))
      : [],
  }
}

function taskStatusVariant(status: string): 'default' | 'destructive' | 'info' | 'warning' {
  if (/^(ok|success|done|completed)$/i.test(status)) return 'default'
  if (/^(fail|failed|error|timeout)$/i.test(status)) return 'destructive'
  if (/^(running|pending|in_progress)$/i.test(status)) return 'info'
  return 'warning'
}

/** 保存前校验：与后端 loadTaskFile 同语义（id 非空且唯一、cron 合法、action 非空、agent 必填 instruction）。 */
function validateSystem(tasks: TaskDraft[]): string | null {
  const seen = new Set<string>()
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]
    const id = String(task.id ?? '').trim()
    if (!id) return `第 ${i + 1} 个任务缺少 id`
    if (seen.has(id)) return `任务 id 重复：${id}`
    seen.add(id)
    const cron = String(task.cron ?? '').trim()
    if (!isValidCron(cron)) return `任务 ${id} 的 cron 非法：“${cron}”`
    const action = String(task.action ?? '').trim()
    if (!action) return `任务 ${id} 缺少 action`
    if (action === 'agent' && !String(task.instruction ?? '').trim()) return `任务 ${id} 是 agent 类型但缺少 instruction`
  }
  return null
}

export interface SystemEditor {
  root: FileRoot
  tasks: TaskDraft[]
  jsonText: string
  setJsonText: (value: string) => void
  dirty: boolean
  saving: boolean
  saveError: string
  jsonError: string
  updateRoot: (key: string, value: unknown) => void
  updateTask: (index: number, patch: TaskDraft) => void
  save: () => Promise<void>
  reset: () => void
  applyJson: () => void
  restoreJson: () => void
}

/**
 * 系统任务编辑器状态。刷新页面数据会以服务端文件为准重置草稿；
 * 用户任务的增删改不会修改系统任务文件，但为避免覆盖未保存修改，页面在这些操作后也会刷新。
 */
export function useSystemEditor(
  resp: ScheduleResp | null,
  canWriteSystem: boolean,
  disabledReason: string,
  onSaved: () => Promise<void>,
): SystemEditor {
  const [root, setRoot] = useState<FileRoot>({})
  const [tasks, setTasks] = useState<TaskDraft[]>([])
  const [origJson, setOrigJson] = useState('')
  const [jsonText, setJsonText] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [jsonError, setJsonError] = useState('')

  const sync = useCallback((system: FileRoot | undefined) => {
    const next = extractSystem(system)
    setRoot(next.root)
    setTasks(next.tasks)
    setOrigJson(JSON.stringify(canonicalSystem(next.root, next.tasks)))
    setJsonText(JSON.stringify(system ?? {}, null, 2))
    setSaveError('')
    setJsonError('')
  }, [])

  useEffect(() => {
    if (!resp) return
    sync(resp.system)
  }, [resp, sync])

  const systemNow = useMemo(() => canonicalSystem(root, tasks), [root, tasks])
  const dirty = JSON.stringify(systemNow) !== origJson

  const updateRoot = useCallback((key: string, value: unknown) => {
    setRoot(prev => ({ ...prev, [key]: value }))
  }, [])

  const updateTask = useCallback((index: number, patch: TaskDraft) => {
    setTasks(prev => prev.map((task, i) => (i === index ? { ...task, ...patch } : task)))
  }, [])

  const save = async () => {
    if (!canWriteSystem) {
      setSaveError(disabledReason || '系统任务当前不可写')
      return
    }
    const error = validateSystem(tasks)
    if (error) {
      setSaveError(error)
      toast.error(error)
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      await saveSystemSchedule(systemNow)
      toast.success('系统任务已保存')
      await onSaved()
    } catch (e) {
      const message = errorMessage(e)
      setSaveError(message)
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  const reset = () => {
    sync(resp?.system)
  }

  const applyJson = () => {
    setJsonError('')
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      const message = '源码 JSON 不是合法 JSON'
      setJsonError(message)
      toast.error(message)
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const message = '根必须是 JSON 对象'
      setJsonError(message)
      toast.error(message)
      return
    }
    const obj = parsed as FileRoot
    if (obj.tasks !== undefined && !Array.isArray(obj.tasks)) {
      const message = 'tasks 必须是数组'
      setJsonError(message)
      toast.error(message)
      return
    }
    const { tasks: list, ...rest } = obj
    const nextTasks = Array.isArray(list)
      ? list.map(item => (item && typeof item === 'object' && !Array.isArray(item) ? { ...(item as TaskDraft) } : {}))
      : []
    setRoot(rest)
    setTasks(nextTasks)
    setJsonError('')
    toast.success('已应用到表单（尚未保存，请检查后点「保存系统任务」）')
  }

  const restoreJson = () => {
    setJsonText(JSON.stringify(resp?.system ?? {}, null, 2))
    setJsonError('')
  }

  return {
    root,
    tasks,
    jsonText,
    setJsonText,
    dirty,
    saving,
    saveError,
    jsonError,
    updateRoot,
    updateTask,
    save,
    reset,
    applyJson,
    restoreJson,
  }
}

function Field({ label, children, error }: { label: string; children: ReactNode; error?: string }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  )
}

/** tasks.json 根配置：timezone / tick_sec 可编辑，其余根级字段（_comment_* 等）只读保留。 */
function RootCard({ root, onChange, disabled }: { root: FileRoot; onChange: (key: string, value: unknown) => void; disabled?: boolean }) {
  const s = (key: string) => (root[key] == null ? '' : String(root[key]))
  const others = Object.keys(root).filter(key => !KNOWN_ROOT_FIELDS.has(key))
  return (
    <Card>
      <CardHeader className="py-3"><CardTitle className="text-base">调度基础设置</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="时区（timezone）">
            <Input value={s('timezone')} disabled={disabled} onChange={e => onChange('timezone', e.target.value)} placeholder="Asia/Shanghai" />
          </Field>
          <Field label="调度间隔秒（tick_sec）">
            <Input value={s('tick_sec')} disabled={disabled} onChange={e => onChange('tick_sec', e.target.value)} placeholder="30" />
          </Field>
        </div>
        {others.length > 0 && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">其它根级字段（{others.length} 个，保存时原样保留）：{others.join('、')}</summary>
            <div className="mt-2 space-y-1">
              {others.map(key => <div key={key} className="break-all">{key}：{String(root[key])}</div>)}
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  )
}

/** 单个系统任务的表单卡片：已知字段可编辑，未知字段折叠展示并原样保留。 */
function TaskCard({ index, task, status, disabled, onChange }: {
  index: number
  task: TaskDraft
  status?: Record<string, unknown>
  disabled?: boolean
  onChange: (patch: TaskDraft) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const s = (key: string) => (task[key] == null ? '' : String(task[key]))
  const receiver = task.receiver && typeof task.receiver === 'object' && !Array.isArray(task.receiver)
    ? task.receiver as Record<string, unknown>
    : {}
  const setReceiver = (key: 'type' | 'id', value: string) => onChange({ receiver: { ...receiver, [key]: value } })
  const cron = s('cron')
  const cronError = !isValidCron(cron) ? 'cron 非法（分 时 日 月 周，如 5 0 * * *）' : undefined
  const extra = Object.keys(task).filter(key => !KNOWN_TASK_FIELDS.has(key))
  const lastStatus = typeof status?.last_status === 'string' ? status.last_status : ''
  return (
    <Card>
      <CardHeader className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="shrink-0 text-xs text-muted-foreground">#{index + 1}</span>
          <Input className="h-8 w-40 rounded-md font-mono text-sm" aria-label="任务 id" disabled={disabled}
            value={s('id')} onChange={e => onChange({ id: e.target.value })} />
          <Input className="h-8 w-48 rounded-md text-sm" aria-label="任务名称（label）" placeholder="名称（label）" disabled={disabled}
            value={s('label')} onChange={e => onChange({ label: e.target.value })} />
          {lastStatus && <Badge variant={taskStatusVariant(lastStatus)}>{lastStatus}</Badge>}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
            {expanded ? <ChevronDown /> : <ChevronRight />}配置
          </Button>
          <span className="h-4 w-px bg-border" />
          <Switch checked={task.enabled !== false} disabled={disabled} onCheckedChange={value => onChange({ enabled: value })} aria-label="启用开关" />
          <span className="w-8 text-xs text-muted-foreground">{task.enabled !== false ? '启用' : '停用'}</span>
        </div>
      </CardHeader>
      {expanded && (
        <CardContent className="space-y-4 border-t bg-muted/15 pt-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="cron 时间表达式" error={cronError}>
              <Input className="font-mono" value={cron} disabled={disabled} onChange={e => onChange({ cron: e.target.value })} placeholder="5 0 * * *" />
            </Field>
            <Field label="动作（action）">
              <Input value={s('action')} disabled={disabled} onChange={e => onChange({ action: e.target.value })} placeholder="faq_merge / agent" />
            </Field>
            <Field label="发送通道（send_via）">
              <Input value={s('send_via')} disabled={disabled} onChange={e => onChange({ send_via: e.target.value })} placeholder="bot / gateway" />
            </Field>
            <Field label="通知时机（notify_on）">
              <Input value={s('notify_on')} disabled={disabled} onChange={e => onChange({ notify_on: e.target.value })} placeholder="always / failure / never" />
            </Field>
            <Field label="接收人类型（receiver.type）">
              <Input value={String(receiver.type ?? '')} disabled={disabled} onChange={e => setReceiver('type', e.target.value)} placeholder="private / group" />
            </Field>
            <Field label="接收人 ID（receiver.id）">
              <Input value={String(receiver.id ?? '')} disabled={disabled} onChange={e => setReceiver('id', e.target.value)} />
            </Field>
            <Field label="超时秒（timeout_sec）">
              <Input value={s('timeout_sec')} disabled={disabled} onChange={e => onChange({ timeout_sec: e.target.value })} placeholder="300" />
            </Field>
            <Field label="重试次数（retries）">
              <Input value={s('retries')} disabled={disabled} onChange={e => onChange({ retries: e.target.value })} placeholder="0" />
            </Field>
            <Field label="补跑窗口秒（catchup_window_sec）">
              <Input value={s('catchup_window_sec')} disabled={disabled} onChange={e => onChange({ catchup_window_sec: e.target.value })} placeholder="21600" />
            </Field>
            <Field label="会话键（chat_key）">
              <Input value={s('chat_key')} disabled={disabled} onChange={e => onChange({ chat_key: e.target.value })} />
            </Field>
            <div className="flex items-end gap-2 pb-2">
              <Switch checked={task.catchup === true} disabled={disabled} onCheckedChange={value => onChange({ catchup: value })} aria-label="漏跑补跑（catchup）" />
              <span className="text-xs text-muted-foreground">漏跑补跑（catchup）</span>
            </div>
            <div className="flex items-end gap-2 pb-2">
              <Switch checked={task.raw_notify === true} disabled={disabled} onCheckedChange={value => onChange({ raw_notify: value })} aria-label="结果原文直发（raw_notify）" />
              <span className="text-xs text-muted-foreground">结果原文直发（raw_notify）</span>
            </div>
          </div>
          <Field label="指令（instruction，agent 任务必填）">
            <Textarea className="min-h-16 font-mono text-xs" value={s('instruction')} disabled={disabled}
              onChange={e => onChange({ instruction: e.target.value })} placeholder="agent 任务的执行指令" />
          </Field>
          {extra.length > 0 && (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">未提供表单编辑的字段（{extra.length} 个，保存时原样保留）：{extra.join('、')}</summary>
              <pre className="mt-2 overflow-auto rounded-md border bg-code p-2">
                {JSON.stringify(Object.fromEntries(extra.map(key => [key, task[key]])), null, 2)}
              </pre>
            </details>
          )}
        </CardContent>
      )}
    </Card>
  )
}

interface SystemTasksTabProps {
  editor: SystemEditor
  canWriteSystem: boolean
  disabledReason: string
  stateTasks: Record<string, Record<string, unknown>>
  systemPath: string
}

/** 系统任务（tasks_system.json）编辑页签；只读模式下整个编辑器禁用并显示原因。 */
export function SystemTasksTab({ editor, canWriteSystem, disabledReason, stateTasks, systemPath }: SystemTasksTabProps) {
  const [query, setQuery] = useState('')
  const normalizedQuery = query.trim().toLowerCase()
  const visibleTasks = editor.tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task }) => !normalizedQuery || `${String(task.id ?? '')} ${String(task.label ?? '')} ${String(task.action ?? '')}`.toLowerCase().includes(normalizedQuery))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-bold">系统任务 <span className="ml-1 font-numeric text-xs font-medium text-muted-foreground">{editor.tasks.length} 项</span></h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            文件：<span className="font-mono">{systemPath || '—'}</span>。系统任务仅在共享模式（SMBOT_SCHEDULER=1）下被调度器加载执行；隔离模式下本页只读。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {editor.dirty && <Badge variant="warning">未保存修改</Badge>}
          <Button type="button" variant="outline" size="sm" onClick={editor.reset} disabled={!editor.dirty || editor.saving}>
            放弃修改
          </Button>
          <Button type="button" size="sm" onClick={() => void editor.save()} disabled={!canWriteSystem || !editor.dirty || editor.saving}>
            {editor.saving ? '保存中…' : '保存系统任务'}
          </Button>
        </div>
      </div>

      {!canWriteSystem && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>系统任务当前只读</AlertTitle>
          <AlertDescription>{disabledReason || '服务端返回 canWriteSystem=false。'}</AlertDescription>
        </Alert>
      )}

      {editor.saveError && (
        <Alert variant="destructive">
          <AlertTitle>系统任务保存失败</AlertTitle>
          <AlertDescription>{editor.saveError}</AlertDescription>
        </Alert>
      )}

      <div className="min-w-0 space-y-4">
        <RootCard root={editor.root} disabled={!canWriteSystem} onChange={editor.updateRoot} />

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <p className="text-xs text-muted-foreground">仅编辑系统任务文件；用户任务请到「任务」页签管理。</p>
          <div className="relative w-full sm:w-64">
            <Search className="absolute top-2.5 left-3 size-4 text-muted-foreground" />
            <Input className="pl-9" placeholder="搜索任务名称、ID 或动作" value={query} onChange={e => setQuery(e.target.value)} />
          </div>
        </div>

        {visibleTasks.length === 0 && (
          <EmptyState
            title={editor.tasks.length ? '没有匹配的系统任务' : '暂无系统任务'}
            desc={editor.tasks.length ? '请调整搜索关键词。' : '当前系统任务文件为空。'}
          />
        )}
        {visibleTasks.map(({ task, index }) => (
          <TaskCard
            key={index}
            index={index}
            task={task}
            status={stateTasks[String(task.id ?? '').trim()]}
            disabled={!canWriteSystem}
            onChange={patch => editor.updateTask(index, patch)}
          />
        ))}
      </div>
    </div>
  )
}

interface RawJsonTabProps {
  editor: SystemEditor
  canWriteSystem: boolean
  disabledReason: string
  systemPath: string
}

/** 源码 JSON：只展示/保存系统任务文件，绝不把用户任务写进系统文件。 */
export function RawJsonTab({ editor, canWriteSystem, disabledReason, systemPath }: RawJsonTabProps) {
  return (
    <div className="space-y-3">
      <Alert>
        <FileJson2 />
        <AlertTitle>高级编辑：系统任务 JSON</AlertTitle>
        <AlertDescription>
          直接编辑系统任务文件（含根级 _comment_* 等字段）。修改后需先「应用到表单」，再点「保存系统任务」写入。
          本页只操作 <span className="font-mono">{systemPath || 'tasks_system.json'}</span>，不会展示或保存用户任务。
        </AlertDescription>
      </Alert>

      {!canWriteSystem && (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertTitle>系统任务当前只读</AlertTitle>
          <AlertDescription>{disabledReason || '服务端返回 canWriteSystem=false。'}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">修改后需先应用到表单，再保存；关闭/刷新会丢失未应用内容。</span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={editor.restoreJson} disabled={!canWriteSystem || editor.saving}>还原为已保存版本</Button>
          <Button size="sm" onClick={editor.applyJson} disabled={!canWriteSystem || editor.saving}>应用到表单</Button>
        </div>
      </div>

      {editor.jsonError && (
        <Alert variant="destructive">
          <AlertTitle>JSON 无法应用</AlertTitle>
          <AlertDescription>{editor.jsonError}</AlertDescription>
        </Alert>
      )}

      <Textarea
        className="min-h-[55vh] font-mono text-xs"
        value={editor.jsonText}
        onChange={e => editor.setJsonText(e.target.value)}
        disabled={!canWriteSystem}
        spellCheck={false}
        aria-label="系统任务 JSON"
      />
      <p className="text-xs text-muted-foreground">保存前请确认 tasks 为数组、cron 合法；保存失败会显示在「系统任务」页签。</p>
    </div>
  )
}
