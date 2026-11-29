import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { EmptyState, PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { isValidCron } from './cron'
import { fetchSchedule, saveSystemSchedule, type ScheduleResp, type TaskDraft } from './api'

/** scheduler.ts Task 接口已认识的字段；表单之外的（params、created_by 等）原样保留。 */
const KNOWN_TASK_FIELDS = new Set([
  'id', 'label', 'cron', 'action', 'enabled', 'send_via', 'receiver', 'params', 'catchup',
  'catchup_window_sec', 'timeout_sec', 'retries', 'notify_on', 'raw_notify', 'instruction',
  'chat_key', 'created_by', 'creator_role', 'created_at',
])
const KNOWN_ROOT_FIELDS = new Set(['tasks', 'timezone', 'tick_sec'])
/** 表单中以文本输入、保存时需要还原为数字的数值字段。 */
const NUMERIC_TASK_FIELDS = ['catchup_window_sec', 'timeout_sec', 'retries'] as const

/** 表单里的纯数字串还原为数字，其余原样（保留原值类型，未知字段不动）。 */
function normalizeNum(v: unknown): unknown {
  return typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v
}

/** 把「根 + 任务草稿」规范化成保存形状（数字字段还原），供保存与脏检查共用。 */
function canonicalSystem(root: Record<string, unknown>, tasks: TaskDraft[]): Record<string, unknown> {
  const r: Record<string, unknown> = { ...root }
  if ('tick_sec' in r) r.tick_sec = normalizeNum(r.tick_sec)
  const t = tasks.map(x => {
    const o: TaskDraft = { ...x }
    for (const f of NUMERIC_TASK_FIELDS) if (f in o) o[f] = normalizeNum(o[f])
    return o
  })
  return { ...r, tasks: t }
}

function taskStatusVariant(status: string): 'default' | 'destructive' | 'info' | 'warning' {
  if (/^(ok|success|done|completed)$/i.test(status)) return 'default'
  if (/^(fail|failed|error|timeout)$/i.test(status)) return 'destructive'
  if (/^(running|pending|in_progress)$/i.test(status)) return 'info'
  return 'warning'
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
function RootCard({ root, onChange }: { root: Record<string, unknown>; onChange: (k: string, v: unknown) => void }) {
  const s = (k: string) => (root[k] == null ? '' : String(root[k]))
  const others = Object.keys(root).filter(k => !KNOWN_ROOT_FIELDS.has(k))
  return (
    <Card>
      <CardHeader className="py-3"><CardTitle className="text-base">调度基础设置</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="时区（timezone）">
            <Input value={s('timezone')} onChange={e => onChange('timezone', e.target.value)} placeholder="Asia/Shanghai" />
          </Field>
          <Field label="调度间隔秒（tick_sec）">
            <Input value={s('tick_sec')} onChange={e => onChange('tick_sec', e.target.value)} placeholder="30" />
          </Field>
        </div>
        {others.length > 0 && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">其它根级字段（{others.length} 个，保存时原样保留）：{others.join('、')}</summary>
            <div className="mt-2 space-y-1">
              {others.map(k => <div key={k} className="break-all">{k}：{String(root[k])}</div>)}
            </div>
          </details>
        )}
      </CardContent>
    </Card>
  )
}

/** 单个系统任务的表单卡片：已知字段可编辑，未知字段折叠展示并原样保留。 */
function TaskCard({ index, task, status, onChange }: {
  index: number
  task: TaskDraft
  status?: Record<string, unknown>
  onChange: (patch: Record<string, unknown>) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const s = (k: string) => (task[k] == null ? '' : String(task[k]))
  const rec = task.receiver && typeof task.receiver === 'object' && !Array.isArray(task.receiver)
    ? (task.receiver as Record<string, unknown>) : {}
  const setReceiver = (k: 'type' | 'id', v: string) => onChange({ receiver: { ...rec, [k]: v } })
  const cron = s('cron')
  const cronError = !isValidCron(cron) ? 'cron 非法（分 时 日 月 周，如 5 0 * * *）' : undefined
  const extra = Object.keys(task).filter(k => !KNOWN_TASK_FIELDS.has(k))
  return (
    <Card>
      <CardHeader className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="shrink-0 text-xs text-muted-foreground">#{index + 1}</span>
          <Input className="h-8 w-40 rounded-md font-mono text-sm" aria-label="任务 id"
            value={s('id')} onChange={e => onChange({ id: e.target.value })} />
          <Input className="h-8 w-48 rounded-md text-sm" aria-label="任务名称（label）" placeholder="名称（label）"
            value={s('label')} onChange={e => onChange({ label: e.target.value })} />
          {typeof status?.last_status === 'string' && <Badge variant={taskStatusVariant(status.last_status)}>{status.last_status}</Badge>}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}>
            {expanded ? <ChevronDown /> : <ChevronRight />}配置
          </Button>
          <span className="h-4 w-px bg-border" />
          <Switch checked={task.enabled !== false} onCheckedChange={v => onChange({ enabled: v })} aria-label="启用开关" />
          <span className="w-8 text-xs text-muted-foreground">{task.enabled !== false ? '启用' : '停用'}</span>
        </div>
      </CardHeader>
      {expanded && <CardContent className="space-y-4 border-t bg-muted/15 pt-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="cron 时间表达式" error={cronError}>
            <Input className="font-mono" value={cron} onChange={e => onChange({ cron: e.target.value })} placeholder="5 0 * * *" />
          </Field>
          <Field label="动作（action）">
            <Input value={s('action')} onChange={e => onChange({ action: e.target.value })} placeholder="faq_merge / agent" />
          </Field>
          <Field label="发送通道（send_via）">
            <Input value={s('send_via')} onChange={e => onChange({ send_via: e.target.value })} placeholder="bot / gateway" />
          </Field>
          <Field label="通知时机（notify_on）">
            <Input value={s('notify_on')} onChange={e => onChange({ notify_on: e.target.value })} placeholder="always / failure / never" />
          </Field>
          <Field label="接收人类型（receiver.type）">
            <Input value={String(rec.type ?? '')} onChange={e => setReceiver('type', e.target.value)} placeholder="private / group" />
          </Field>
          <Field label="接收人 ID（receiver.id）">
            <Input value={String(rec.id ?? '')} onChange={e => setReceiver('id', e.target.value)} />
          </Field>
          <Field label="超时秒（timeout_sec）">
            <Input value={s('timeout_sec')} onChange={e => onChange({ timeout_sec: e.target.value })} placeholder="300" />
          </Field>
          <Field label="重试次数（retries）">
            <Input value={s('retries')} onChange={e => onChange({ retries: e.target.value })} placeholder="0" />
          </Field>
          <Field label="补跑窗口秒（catchup_window_sec）">
            <Input value={s('catchup_window_sec')} onChange={e => onChange({ catchup_window_sec: e.target.value })} placeholder="21600" />
          </Field>
          <Field label="会话键（chat_key）">
            <Input value={s('chat_key')} onChange={e => onChange({ chat_key: e.target.value })} />
          </Field>
          <div className="flex items-end gap-2 pb-2">
            <Switch checked={task.catchup === true} onCheckedChange={v => onChange({ catchup: v })} aria-label="漏跑补跑（catchup）" />
            <span className="text-xs text-muted-foreground">漏跑补跑（catchup）</span>
          </div>
          <div className="flex items-end gap-2 pb-2">
            <Switch checked={task.raw_notify === true} onCheckedChange={v => onChange({ raw_notify: v })} aria-label="结果原文直发（raw_notify）" />
            <span className="text-xs text-muted-foreground">结果原文直发（raw_notify）</span>
          </div>
        </div>
        <Field label="指令（instruction，agent 任务必填）">
          <Textarea className="min-h-16 font-mono text-xs" value={s('instruction')}
            onChange={e => onChange({ instruction: e.target.value })} placeholder="agent 任务的执行指令" />
        </Field>
        {extra.length > 0 && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">未提供表单编辑的字段（{extra.length} 个，保存时原样保留）：{extra.join('、')}</summary>
            <pre className="mt-2 overflow-auto rounded-md border bg-code p-2">
              {JSON.stringify(Object.fromEntries(extra.map(k => [k, task[k]])), null, 2)}
            </pre>
          </details>
        )}
      </CardContent>}
    </Card>
  )
}

/** 运行状态卡片：原样展示调度器记录的字段（next_run / last_fired_at / last_status / last_report 等）。 */
function StateCard({ id, st }: { id: string; st: Record<string, unknown> }) {
  const status = typeof st.last_status === 'string' ? st.last_status : undefined
  const report = typeof st.last_report === 'string' ? st.last_report : undefined
  const rows = Object.entries(st).filter(([k]) => k !== 'last_report')
  return (
    <Card>
      <CardHeader className="py-3"><CardTitle className="flex items-center gap-2 text-base">
        <span className="font-mono text-sm">{id}</span>
        {status && <Badge variant={taskStatusVariant(status)}>{status}</Badge>}
      </CardTitle></CardHeader>
      <CardContent className="space-y-2">
        {rows.length === 0 && !report && <p className="text-sm text-muted-foreground">暂无记录。</p>}
        <div className="space-y-1">
          {rows.map(([k, v]) => (
            <div key={k} className="text-sm"><span className="text-muted-foreground">{k}：</span>
              <span className="font-mono">{v == null ? '—' : String(v)}</span></div>
          ))}
        </div>
        {report && <pre className="overflow-auto rounded-md border bg-code p-2 text-xs whitespace-pre-wrap">{report || '（空）'}</pre>}
      </CardContent>
    </Card>
  )
}

/** 用户任务只读卡片。 */
function UserTaskCard({ task }: { task: TaskDraft }) {
  const s = (k: string, ph = '—') => (task[k] == null || task[k] === '' ? ph : String(task[k]))
  const meta = [task.created_by, task.created_at].filter(Boolean).join(' · ')
  return (
    <Card>
      <CardHeader className="py-3"><CardTitle className="flex flex-wrap items-center gap-2 text-base">
        <span className="font-mono text-sm">{s('id')}</span>
        {task.label ? <span className="text-sm text-muted-foreground">{String(task.label)}</span> : null}
        <Badge variant={task.enabled === false ? 'outline' : 'default'}>{task.enabled === false ? '停用' : '启用'}</Badge>
      </CardTitle></CardHeader>
      <CardContent className="space-y-1 text-sm">
        <div><span className="text-muted-foreground">cron：</span><span className="font-mono">{s('cron')}</span></div>
        <div><span className="text-muted-foreground">action：</span>{s('action')}</div>
        <div><span className="text-muted-foreground">通知：</span>{s('notify_on')}</div>
        {meta && <div className="text-xs text-muted-foreground">{meta}</div>}
      </CardContent>
    </Card>
  )
}

export function BotSchedulePage() {
  const [loading, setLoading] = useState(true)
  const [resp, setResp] = useState<ScheduleResp | null>(null)
  const [root, setRoot] = useState<Record<string, unknown>>({}) // system 根（不含 tasks）
  const [tasks, setTasks] = useState<TaskDraft[]>([])
  const [origJson, setOrigJson] = useState('')
  const [jsonText, setJsonText] = useState('')
  const [saving, setSaving] = useState(false)
  const [taskQuery, setTaskQuery] = useState('')

  const load = () => fetchSchedule().then(d => {
    setResp(d)
    const system = d.system && typeof d.system === 'object' ? d.system : {}
    const { tasks: t, ...rest } = system
    const list: TaskDraft[] = Array.isArray(t) ? (t as TaskDraft[]).map(x => ({ ...x })) : []
    setRoot(rest)
    setTasks(list)
    setOrigJson(JSON.stringify(canonicalSystem(rest, list)))
    setJsonText(JSON.stringify(system, null, 2))
  }).catch((e: any) => toast.error(e.message)).finally(() => setLoading(false))
  useEffect(() => { load() }, [])

  const updTask = (i: number, patch: Record<string, unknown>) =>
    setTasks(ts => ts.map((t, idx) => (idx === i ? { ...t, ...patch } : t)))

  const systemNow = useMemo(() => canonicalSystem(root, tasks), [root, tasks])
  const dirty = JSON.stringify(systemNow) !== origJson

  /** 保存前校验：与后端 loadTaskFile 同语义（id 非空且唯一、cron 合法、action 非空、agent 必填 instruction）。 */
  const validate = (): string | null => {
    const seen = new Set<string>()
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]
      const id = String(t.id ?? '').trim()
      if (!id) return `第 ${i + 1} 个任务缺少 id`
      if (seen.has(id)) return `任务 id 重复：${id}`
      seen.add(id)
      const cron = String(t.cron ?? '').trim()
      if (!isValidCron(cron)) return `任务 ${id} 的 cron 非法：“${cron}”`
      const action = String(t.action ?? '').trim()
      if (!action) return `任务 ${id} 缺少 action`
      if (action === 'agent' && !String(t.instruction ?? '').trim()) return `任务 ${id} 是 agent 类型但缺少 instruction`
    }
    return null
  }

  const save = async () => {
    const err = validate()
    if (err) { toast.error(err); return }
    setSaving(true)
    try {
      await saveSystemSchedule(systemNow)
      toast.success('系统任务已保存')
      await load()
    } catch (e: any) { toast.error(e.message) } finally { setSaving(false) }
  }

  /** 源码 JSON 视图 → 表单草稿（根级未知字段、任务未知字段一并进入草稿）。 */
  const applyJson = () => {
    let parsed: unknown
    try { parsed = JSON.parse(jsonText) } catch { toast.error('源码 JSON 不是合法 JSON'); return }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { toast.error('根必须是 JSON 对象'); return }
    const obj = parsed as Record<string, unknown>
    if (obj.tasks !== undefined && !Array.isArray(obj.tasks)) { toast.error('tasks 必须是数组'); return }
    const { tasks: t, ...rest } = obj
    const list: TaskDraft[] = Array.isArray(t) ? (t as TaskDraft[]).map(x => ({ ...x })) : []
    setRoot(rest)
    setTasks(list)
    toast.success('已应用到表单（尚未保存，请检查后点「保存系统任务」）')
  }

  const stateObj = resp?.state
  const stateTasks = stateObj && typeof stateObj === 'object' && !Array.isArray(stateObj)
    && (stateObj as Record<string, unknown>).tasks && typeof (stateObj as Record<string, unknown>).tasks === 'object'
    ? (stateObj as { tasks: Record<string, Record<string, unknown>> }).tasks : {}
  const stOf = (id: string): Record<string, unknown> | undefined => stateTasks[String(id).trim()]
  const userTasks: TaskDraft[] = Array.isArray((resp?.user as Record<string, unknown> | undefined)?.tasks)
    ? (resp!.user.tasks as TaskDraft[]) : []
  const query = taskQuery.trim().toLowerCase()
  const visibleTasks = tasks.map((task, index) => ({ task, index })).filter(({ task }) =>
    !query || `${String(task.id ?? '')} ${String(task.label ?? '')} ${String(task.action ?? '')}`.toLowerCase().includes(query))

  if (loading) return <Skeleton className="h-64" />
  return <>
    <PageHead title="定时任务"
      right={<div className="flex gap-2">
        <Button variant="outline" onClick={() => load()}>刷新</Button>
        <Button onClick={() => save()} disabled={!dirty || saving}>{saving ? '保存中…' : '保存系统任务'}</Button>
      </div>} />

    <Tabs defaultValue="system">
      <TabsList className="grid w-full grid-cols-2 overflow-visible sm:inline-flex sm:w-fit">
        <TabsTrigger value="system">系统任务（{tasks.length}）</TabsTrigger>
        <TabsTrigger value="state">运行状态（{Object.keys(stateTasks).length}）</TabsTrigger>
        <TabsTrigger value="user">用户任务（只读）</TabsTrigger>
        <TabsTrigger value="json">源码 JSON</TabsTrigger>
      </TabsList>

      <TabsContent value="system" className="space-y-4">
        {resp?.userTasksPresent && (
          <Alert><AlertDescription>已检测到用户任务文件（tasks_user.json）。用户任务默认不编辑，由 /定时 命令管理，见「用户任务」页签。</AlertDescription></Alert>
        )}
        <RootCard root={root} onChange={(k, v) => setRoot(r => ({ ...r, [k]: v }))} />
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <div>
            <h2 className="text-base font-bold">系统任务 <span className="ml-1 font-numeric text-xs font-medium text-muted-foreground">{tasks.length} 项</span></h2>
          </div>
          <div className="relative w-full sm:w-64"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input className="pl-9" placeholder="搜索任务名称、ID 或动作" value={taskQuery} onChange={e => setTaskQuery(e.target.value)} /></div>
        </div>
        {visibleTasks.length === 0 && <EmptyState title={tasks.length ? '没有匹配的系统任务' : '暂无系统任务'} desc={tasks.length ? '请调整搜索关键词。' : '当前 tasks 为空。'} />}
        {visibleTasks.map(({ task, index }) => (
          <TaskCard key={index} index={index} task={task} status={stOf(String(task.id ?? ''))} onChange={patch => updTask(index, patch)} />
        ))}
      </TabsContent>

      <TabsContent value="state" className="space-y-3">
        <p className="text-xs text-muted-foreground">状态文件：{resp?.paths?.schedulerState ?? '—'}（只读，由调度器维护）</p>
        {Object.keys(stateTasks).length === 0
          ? <p className="text-sm text-muted-foreground">暂无 scheduler_state 记录（状态文件不存在或没有任务记录）。</p>
          : Object.entries(stateTasks).map(([id, st]) => <StateCard key={id} id={id} st={st} />)}
      </TabsContent>

      <TabsContent value="user" className="space-y-3">
        {!resp?.userTasksPresent
          ? <p className="text-sm text-muted-foreground">未检测到用户任务文件（tasks_user.json）。用户可通过对话中的 /定时 命令创建。</p>
          : <>
            <Alert><AlertDescription>用户任务默认不编辑，由 /定时 命令管理（谁能使用由「用户配置」的 schedule_allowed 控制）。本页只读，不提供编辑或保存入口。</AlertDescription></Alert>
            {userTasks.length === 0
              ? <p className="text-sm text-muted-foreground">用户任务文件存在，但 tasks 为空。</p>
              : <div className="grid gap-3 md:grid-cols-2">{userTasks.map((t, i) => <UserTaskCard key={i} task={t} />)}</div>}
            <details className="rounded-md border bg-code p-3 text-xs">
              <summary className="cursor-pointer text-muted-foreground">查看用户任务原始 JSON（只读）</summary>
              <pre className="mt-2 overflow-auto">{JSON.stringify(resp?.user, null, 2)}</pre>
            </details>
          </>}
      </TabsContent>

      <TabsContent value="json" className="space-y-3">
        <Alert><AlertDescription>高级编辑：直接编辑系统任务 JSON（含根级 _comment_* 等字段）。修改后需先「应用到表单」，再点上方「保存系统任务」。</AlertDescription></Alert>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => setJsonText(JSON.stringify(resp?.system ?? {}, null, 2))}>还原为已保存版本</Button>
          <Button size="sm" onClick={applyJson}>应用到表单</Button>
        </div>
        <Textarea className="min-h-[55vh] font-mono text-xs" value={jsonText} onChange={e => setJsonText(e.target.value)} />
      </TabsContent>
    </Tabs>
  </>
}
