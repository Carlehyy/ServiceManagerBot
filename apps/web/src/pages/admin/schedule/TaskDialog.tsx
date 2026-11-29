import { useEffect, useMemo, useState } from 'react'
import { CalendarClock, Loader2, Send, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import {
  createScheduleTask,
  previewSchedule,
  updateScheduleTask,
  type PreviewRecipient,
  type SchedulePreviewResp,
  type ScheduleTask,
  type ScheduleTaskInput,
} from './api'
import { isValidCron } from './cron'
import { asString, errorMessage } from './format'
import {
  buildCron,
  defaultScheduleSpec,
  describeCron,
  PRESET_LABELS,
  scheduleSpecFromCron,
  WEEKDAY_LABELS,
  type FrequencyPreset,
  type ScheduleSpec,
} from './timeToCron'

const PRESETS: FrequencyPreset[] = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'custom']
const MINUTES = Array.from({ length: 60 }, (_, i) => i)
const HOURS = Array.from({ length: 24 }, (_, i) => i)
const DAYS = Array.from({ length: 31 }, (_, i) => i + 1)

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function previewRecipientIds(recipients: PreviewRecipient[] | undefined): string[] {
  if (!Array.isArray(recipients)) return []
  const ids: string[] = []
  for (const item of recipients) {
    if (typeof item === 'string') {
      if (item.trim()) ids.push(item.trim())
      continue
    }
    const id = asString(item?.id) || asString(item?.recipient)
    if (id) ids.push(id)
  }
  return ids
}

function charCount(value: string): number {
  return Array.from(value).length
}

interface TaskDialogProps {
  open: boolean
  /** null 表示新建。 */
  task: ScheduleTask | null
  onOpenChange: (open: boolean) => void
  /** 保存成功后由父级刷新列表并关闭。 */
  onSaved: () => void
}

export function TaskDialog({ open, task, onOpenChange, onSaved }: TaskDialogProps) {
  const editing = Boolean(task)
  const [label, setLabel] = useState('')
  const [instruction, setInstruction] = useState('')
  const [spec, setSpec] = useState<ScheduleSpec>(defaultScheduleSpec)
  const [enabled, setEnabled] = useState(true)
  const [timeoutSec, setTimeoutSec] = useState('')
  const [retries, setRetries] = useState('')
  const [preview, setPreview] = useState<SchedulePreviewResp | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)

  // 打开对话框（或切换编辑对象）时重置表单。
  useEffect(() => {
    if (!open) return
    setLabel(asString(task?.label))
    setInstruction(asString(task?.instruction))
    setSpec(task ? scheduleSpecFromCron(task.cron) : defaultScheduleSpec())
    setEnabled(task?.enabled !== false)
    setTimeoutSec(typeof task?.timeout_sec === 'number' ? String(task.timeout_sec) : '')
    setRetries(typeof task?.retries === 'number' ? String(task.retries) : '')
    setPreview(null)
    setPreviewError('')
    setPreviewLoading(false)
    setFormError('')
    setSaving(false)
  }, [open, task])

  const cronState = useMemo(() => {
    try {
      const cron = buildCron(spec)
      if (!cron) return { cron: '', error: '请输入 cron 表达式' }
      if (!isValidCron(cron)) {
        return { cron, error: 'cron 表达式不合法：需要 5–6 段（分 时 日 月 周），取值范围 0–59 / 0–23 / 1–31 / 1–12 / 0–7' }
      }
      return { cron, error: '' }
    } catch (e) {
      return { cron: '', error: errorMessage(e) }
    }
  }, [spec])

  const cronValid = Boolean(cronState.cron) && !cronState.error

  // 防抖预览：cron 或任务内容变化 500ms 后请求后端，避免本地推算下次执行时间。
  useEffect(() => {
    if (!open) return
    setPreview(null)
    setPreviewError('')
    if (!cronValid) {
      setPreviewLoading(false)
      return
    }
    setPreviewLoading(true)
    let alive = true
    const timer = window.setTimeout(() => {
      previewSchedule({
        cron: cronState.cron,
        ...(instruction.trim() ? { instruction } : {}),
      })
        .then(resp => {
          if (!alive) return
          setPreview({
            ...resp,
            nextRuns: Array.isArray(resp.nextRuns) ? resp.nextRuns : [],
            recipients: Array.isArray(resp.recipients) ? resp.recipients : [],
            warnings: Array.isArray(resp.warnings) ? resp.warnings : [],
            errors: Array.isArray(resp.errors) ? resp.errors : [],
          })
        })
        .catch(e => {
          if (!alive) return
          setPreviewError(errorMessage(e))
        })
        .finally(() => {
          if (alive) setPreviewLoading(false)
        })
    }, 500)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [open, cronValid, cronState.cron, instruction])

  const labelLength = charCount(label.trim())

  const switchPreset = (next: FrequencyPreset) => {
    setSpec(prev => {
      if (next !== 'custom') return { ...prev, preset: next }
      let current = prev.customCron
      try {
        current = buildCron(prev)
      } catch {
        // 当前预设数值不完整时保留已有自定义表达式。
      }
      return { ...prev, preset: 'custom', customCron: current }
    })
  }

  const validate = (): { payload?: ScheduleTaskInput; error?: string } => {
    const trimmedLabel = label.trim()
    if (!trimmedLabel) return { error: '请填写任务标题' }
    if (charCount(trimmedLabel) > 80) return { error: '任务标题不能超过 80 个字符' }
    if (!instruction.trim()) return { error: '请填写任务内容（指令）' }
    if (charCount(instruction.trim()) > 20000) return { error: '任务内容不能超过 20000 个字符' }
    if (cronState.error || !cronState.cron) return { error: cronState.error || '请填写有效的 cron 表达式' }

    const payload: ScheduleTaskInput = {
      label: trimmedLabel,
      instruction,
      cron: cronState.cron,
      enabled,
    }

    const timeoutRaw = timeoutSec.trim()
    if (timeoutRaw) {
      const n = Number(timeoutRaw)
      if (!Number.isInteger(n) || n < 60 || n > 3600) return { error: '单次超时需为 60–3600 的整数秒' }
      payload.timeout_sec = n
    }

    const retriesRaw = retries.trim()
    if (retriesRaw) {
      const n = Number(retriesRaw)
      if (!Number.isInteger(n) || n < 0 || n > 3) return { error: '失败重试次数需为 0–3 的整数' }
      payload.retries = n
    }

    return { payload }
  }

  const save = async () => {
    const result = validate()
    if (!result.payload) {
      setFormError(result.error || '表单校验失败')
      return
    }
    setFormError('')
    setSaving(true)
    try {
      const saved = task
        ? await updateScheduleTask(task.id, result.payload)
        : await createScheduleTask(result.payload)
      toast.success(task ? '任务已更新' : '任务已创建')
      const savedWarnings = Array.isArray(saved.warnings) ? saved.warnings.filter(Boolean) : []
      if (savedWarnings.length > 0) toast.warning(`已保存，但收件人声明有提醒：${savedWarnings.join('；')}`)
      onSaved()
    } catch (e) {
      const message = errorMessage(e)
      setFormError(message)
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  const recipientIds = previewRecipientIds(preview?.recipients)
  const warnings = preview?.warnings ?? []
  const previewErrors = preview?.errors ?? []

  return (
    <Dialog open={open} onOpenChange={next => { if (!saving) onOpenChange(next) }}>
      <DialogContent className="sm:max-w-2xl" showCloseButton={!saving}>
        <DialogHeader>
          <DialogTitle>{editing ? '编辑定时任务' : '新建定时任务'}</DialogTitle>
          <DialogDescription>
            {editing
              ? <>任务 <span className="font-mono">{task?.id}</span>：修改后按新频率重新计算下次执行时间。</>
              : '管理员创建的任务由 ServiceManagerBot 调度执行；执行成功后可私聊指定收件人。'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="schedule-task-label">任务标题 <span className="text-destructive">*</span></Label>
              <span className={cn('text-xs text-muted-foreground', labelLength > 80 && 'text-destructive')}>
                {labelLength}/80
              </span>
            </div>
            <Input
              id="schedule-task-label"
              value={label}
              maxLength={200}
              onChange={e => setLabel(e.target.value)}
              placeholder="例如：每日构建巡检"
              aria-invalid={labelLength > 80 || undefined}
            />
            <p className="text-xs text-muted-foreground">用于列表与执行记录展示，最多 80 个字符。</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="schedule-task-instruction">任务内容 <span className="text-destructive">*</span></Label>
            <Textarea
              id="schedule-task-instruction"
              value={instruction}
              onChange={e => setInstruction(e.target.value)}
              placeholder={'描述要执行的任务，例如：\n汇总昨天的构建结果，列出失败流水线。\n收件人：h00914276, z00804913'}
              className="min-h-28 font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">
              执行成功后私聊谁：在任务内容里<strong>单独一行</strong>写
              <code className="mx-1 rounded bg-muted px-1 py-0.5">收件人：h00914276, z00804913</code>
              （仅支持工号，不支持群）。没有这一行时任务只执行、不发送私聊。
            </p>
          </div>

          <div className="space-y-2 rounded-lg border bg-muted/15 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <CalendarClock className="size-4 text-muted-foreground" />
              <Label className="text-sm font-bold">执行频率</Label>
              <span className="ml-auto font-mono text-xs text-muted-foreground">{cronState.cron || '—'}</span>
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <Select value={spec.preset} onValueChange={value => switchPreset(value as FrequencyPreset)}>
                <SelectTrigger className="w-32" aria-label="频率预设">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PRESETS.map(preset => (
                    <SelectItem key={preset} value={preset}>{PRESET_LABELS[preset]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {spec.preset !== 'custom' && spec.preset !== 'hourly' && (
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">小时</Label>
                  <Select value={String(spec.hour)} onValueChange={value => setSpec(prev => ({ ...prev, hour: Number(value) }))}>
                    <SelectTrigger className="w-20" aria-label="小时">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {HOURS.map(hour => <SelectItem key={hour} value={String(hour)}>{pad2(hour)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {spec.preset !== 'custom' && (
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">分钟</Label>
                  <Select value={String(spec.minute)} onValueChange={value => setSpec(prev => ({ ...prev, minute: Number(value) }))}>
                    <SelectTrigger className="w-20" aria-label="分钟">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MINUTES.map(minute => <SelectItem key={minute} value={String(minute)}>{pad2(minute)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {spec.preset === 'weekly' && (
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">星期</Label>
                  <Select value={String(spec.weekday)} onValueChange={value => setSpec(prev => ({ ...prev, weekday: Number(value) }))}>
                    <SelectTrigger className="w-24" aria-label="星期">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {WEEKDAY_LABELS.map((name, index) => (
                        <SelectItem key={name} value={String(index)}>{name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {spec.preset === 'monthly' && (
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">日期</Label>
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    value={spec.dayOfMonth}
                    onChange={e => {
                      const n = e.target.valueAsNumber
                      setSpec(prev => ({ ...prev, dayOfMonth: Number.isNaN(n) ? 0 : n }))
                    }}
                    className="w-20"
                    aria-label="每月日期"
                  />
                </div>
              )}

              {spec.preset === 'custom' && (
                <div className="min-w-52 flex-1 space-y-1">
                  <Label className="text-xs text-muted-foreground">cron 表达式</Label>
                  <Input
                    value={spec.customCron}
                    onChange={e => setSpec(prev => ({ ...prev, customCron: e.target.value }))}
                    placeholder="*/10 9-17 * * 1-5"
                    className="font-mono text-xs"
                    aria-invalid={Boolean(cronState.error) || undefined}
                  />
                </div>
              )}
            </div>

            {spec.preset === 'monthly' && (
              <p className="text-xs text-muted-foreground">每月 29–31 日在小月会被跳过（由 croner 规则决定）。</p>
            )}
            {cronState.error ? (
              <p className="text-xs text-destructive">{cronState.error}</p>
            ) : (
              <p className="text-xs text-muted-foreground">
                实际 cron：<span className="font-mono">{cronState.cron}</span>
                {describeCron(cronState.cron) && <span> · {describeCron(cronState.cron)}</span>}
              </p>
            )}
          </div>

          <div className="rounded-lg border bg-card p-3">
            <div className="flex items-center gap-2">
              <Send className="size-4 text-muted-foreground" />
              <span className="text-sm font-bold">执行预览</span>
              {previewLoading && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
              <span className="ml-auto text-xs text-muted-foreground">Asia/Shanghai</span>
            </div>

            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">下次执行</Label>
                {previewLoading && !preview ? (
                  <div className="space-y-1">
                    <div className="h-4 w-32 animate-pulse rounded bg-muted" />
                    <div className="h-4 w-28 animate-pulse rounded bg-muted" />
                  </div>
                ) : previewError ? (
                  <p className="text-xs text-destructive">预览失败：{previewError}</p>
                ) : preview && preview.nextRuns.length > 0 ? (
                  <ol className="space-y-0.5 font-mono text-xs">
                    {preview.nextRuns.slice(0, 3).map((run, index) => (
                      <li key={`${run}-${index}`} className="flex gap-2">
                        <span className="text-muted-foreground">{index + 1}.</span>
                        <span>{run}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="text-xs text-muted-foreground">暂无法计算下次执行时间</p>
                )}
              </div>

              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">执行成功后的私聊收件人</Label>
                {!preview ? (
                  <p className="text-xs text-muted-foreground">{previewLoading ? '正在解析…' : '—'}</p>
                ) : recipientIds.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {recipientIds.map(id => <Badge key={id} variant="info" className="font-mono text-[11px]">{id}</Badge>)}
                  </div>
                ) : previewErrors.length > 0 ? (
                  <p className="text-xs text-destructive">收件人声明有误，请按下方提示修正。</p>
                ) : (
                  <p className="text-xs text-muted-foreground">未声明收件人：只执行，不发送私聊。</p>
                )}
              </div>
            </div>

            {previewErrors.length > 0 && (
              <Alert variant="destructive" className="mt-3">
                <TriangleAlert />
                <AlertTitle>任务内容需要修正</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {previewErrors.map((error, index) => <li key={`${error}-${index}`}>{error}</li>)}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {warnings.length > 0 && (
              <Alert variant="warning" className="mt-3">
                <TriangleAlert />
                <AlertTitle>收件人解析提醒</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {warnings.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {preview?.cleanedInstruction && preview.cleanedInstruction !== instruction.trim() && (
              <p className="mt-2 text-xs text-muted-foreground">
                实际执行时已移除收件人行（预览）：<span className="font-mono">{preview.cleanedInstruction.slice(0, 160)}</span>
              </p>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <div className="space-y-0.5">
                <Label htmlFor="schedule-task-enabled" className="text-sm">启用任务</Label>
                <p className="text-xs text-muted-foreground">关闭后保留任务，但不再自动执行。</p>
              </div>
              <Switch id="schedule-task-enabled" checked={enabled} onCheckedChange={setEnabled} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="schedule-task-timeout" className="text-xs text-muted-foreground">超时（秒）</Label>
                <Input
                  id="schedule-task-timeout"
                  type="number"
                  min={60}
                  max={3600}
                  step={1}
                  value={timeoutSec}
                  onChange={e => setTimeoutSec(e.target.value)}
                  placeholder="默认"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="schedule-task-retries" className="text-xs text-muted-foreground">失败重试</Label>
                <Input
                  id="schedule-task-retries"
                  type="number"
                  min={0}
                  max={3}
                  step={1}
                  value={retries}
                  onChange={e => setRetries(e.target.value)}
                  placeholder="默认"
                />
              </div>
              <p className="col-span-2 text-[11px] text-muted-foreground">留空使用后端默认值（超时 600 秒、重试 1 次）；超时 60–3600 秒，重试 0–3 次，超时不重试。</p>
            </div>
          </div>

          {formError && (
            <Alert variant="destructive">
              <AlertTitle>保存失败</AlertTitle>
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={saving}>取消</Button>
          </DialogClose>
          <Button type="button" onClick={() => void save()} disabled={saving}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {saving ? '保存中…' : editing ? '保存修改' : '创建任务'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
