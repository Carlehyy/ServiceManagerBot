import { useEffect, useMemo, useState } from 'react'
import { CalendarClock, Loader2, Send, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ADMIN_PERMISSION_LINKS } from '@/lib/router'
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
import { asString, declaredRecipientIds, errorMessage, previewDenied, type ScheduleAccessView, type ScheduleIdentityView } from './format'
import { composeRecipientsLine, normId, splitInstructionRecipients } from '../users/policyFlow'
import { taskActionGate } from './gate'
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
  /** GET /schedule 的收件治理视图：governed 时收件人只能从角色推送范围内勾选，无自由输入。 */
  access: ScheduleAccessView
  /** 按任务 id 的归属/暂停信息（identity 映射；新建或无信息时缺省）。 */
  identity?: ScheduleIdentityView
  onOpenChange: (open: boolean) => void
  /** 保存成功后由父级刷新列表并关闭。 */
  onSaved: () => void
}

export function TaskDialog({ open, task, access, identity, onOpenChange, onSaved }: TaskDialogProps) {
  const editing = Boolean(task)
  const [label, setLabel] = useState('')
  const [instruction, setInstruction] = useState('')
  const [spec, setSpec] = useState<ScheduleSpec>(defaultScheduleSpec)
  const [enabled, setEnabled] = useState(true)
  const [timeoutSec, setTimeoutSec] = useState('')
  const [retries, setRetries] = useState('')
  const [recipients, setRecipients] = useState<string[]>([])
  /** 旧任务声明过、但不在当前推送范围内的收件人（保存后不再通知，不自动扩大范围）。 */
  const [outOfScope, setOutOfScope] = useState<string[]>([])
  const [preview, setPreview] = useState<SchedulePreviewResp | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)

  // 动作门禁（对齐 admin/schedule.ts 合同）：查看/编辑执行内容/暂停/启用/删除分级；
  // 非可信 owner 编辑旧任务一律只读查看（不发送 execution patch；暂停/删除在列表操作）。
  const gate = useMemo(() => taskActionGate(access, task ?? {}, identity), [access, task, identity])
  const viewMode = editing && !gate.editExecution

  // 打开对话框（或切换编辑对象）时重置表单；收件治理启用且收件人可编辑时，才把「收件人：」行从任务内容里拆出来改勾选。
  useEffect(() => {
    if (!open) return
    setLabel(asString(task?.label))
    const rawInstruction = asString(task?.instruction)
    const parsed = splitInstructionRecipients(rawInstruction)
    const allowed = new Set(access.candidates.map(id => id.trim().toLowerCase()))
    const editable = !editing || gate.editExecution
    setInstruction(access.governed && editable ? parsed.body : rawInstruction)
    if (access.governed && editable) {
      const declared = [...declaredRecipientIds(task?.recipients), ...parsed.recipients]
      const inScope: string[] = []
      const out: string[] = []
      for (const id of declared) {
        const norm = id.trim().toLowerCase()
        if (allowed.has(norm)) {
          if (!inScope.some(x => x.trim().toLowerCase() === norm)) inScope.push(id)
        } else if (!out.some(x => x.trim().toLowerCase() === norm)) {
          out.push(id)
        }
      }
      setRecipients(inScope)
      setOutOfScope(out)
    } else {
      setRecipients([])
      setOutOfScope([])
    }
    setSpec(task ? scheduleSpecFromCron(task.cron) : defaultScheduleSpec())
    setEnabled(task?.enabled !== false)
    setTimeoutSec(typeof task?.timeout_sec === 'number' ? String(task.timeout_sec) : '')
    setRetries(typeof task?.retries === 'number' ? String(task.retries) : '')
    setPreview(null)
    setPreviewError('')
    setPreviewLoading(false)
    setFormError('')
    setSaving(false)
  }, [open, task, access, identity, editing, gate])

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

  // 收件人可编辑性以任务归属为唯一依据（gate.editExecution）：编辑账号的推送范围 ≠ 任务所有者的范围；
  // 旧任务（含无归属信息的）一律只读，绝不改绑到当前编辑者；新建任务默认当前账号即所有者。
  const recipientEditable = !editing || gate.editExecution
  // 只读展示时该任务当前声明的收件人（结构化 recipients + 任务内容里的收件人行，合并去重）。
  const taskRecipients = useMemo(() => {
    if (!editing) return []
    const out: string[] = []
    for (const id of [...declaredRecipientIds(task?.recipients), ...splitInstructionRecipients(asString(task?.instruction)).recipients]) {
      if (!out.some(x => normId(x) === normId(id))) out.push(id)
    }
    return out
  }, [editing, task])

  // 收件治理启用且收件人可编辑时：任务内容里手动敲的「收件人：」行不生效，保存时移除（收件人无自由输入）。
  const manualRecipientLines = useMemo(
    () => (access.governed && recipientEditable ? splitInstructionRecipients(instruction).recipients : []),
    [access.governed, recipientEditable, instruction],
  )
  // 保存/预览用的任务内容：governed 且可编辑时正文去掉手动收件人行，收件人由勾选结果合成独立一行（仅用于预览解析）。
  const effectiveInstruction = useMemo(() => {
    if (!access.governed || !recipientEditable) return instruction
    const body = splitInstructionRecipients(instruction).body
    const line = composeRecipientsLine(recipients)
    return line ? (body ? `${body}\n${line}` : line) : body
  }, [access.governed, recipientEditable, instruction, recipients])

  const toggleRecipient = (id: string, checked: boolean) => {
    setRecipients(current => {
      const norm = id.trim().toLowerCase()
      if (checked) return current.some(x => x.trim().toLowerCase() === norm) ? current : [...current, id]
      return current.filter(x => x.trim().toLowerCase() !== norm)
    })
  }

  // 预览返回的「被推送范围拒绝的收件人」：非空时阻止保存（严格校验，不自动扩大范围）。
  const denied = useMemo(() => previewDenied(preview?.denied), [preview])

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
        ...(effectiveInstruction.trim() ? { instruction: effectiveInstruction } : {}),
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
  }, [open, cronValid, cronState.cron, effectiveInstruction])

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
    if (access.governed && recipientEditable && !splitInstructionRecipients(instruction).body.trim()) {
      return { error: '请填写任务内容（收件人由下方勾选生成，不写进任务内容）' }
    }
    if (!effectiveInstruction.trim()) return { error: '请填写任务内容（指令）' }
    if (charCount(effectiveInstruction) > 20000) return { error: '任务内容不能超过 20000 个字符' }
    if (cronState.error || !cronState.cron) return { error: cronState.error || '请填写有效的 cron 表达式' }
    if (denied.length > 0) {
      return { error: `收件人 ${denied.map(d => d.id).join('、')} 不在允许的推送范围内${denied[0]!.reason ? `：${denied[0]!.reason}` : ''}` }
    }

    // 收件治理启用且收件人可编辑时：instruction 只留正文（手动收件人行一并移除），收件人走结构化 recipients。
    // 非所有者编辑旧任务：任务内容（含原收件人行）原样保存，不提交 recipients，绝不改绑到当前编辑者。
    const governedBody = splitInstructionRecipients(instruction).body
    const payload: ScheduleTaskInput = {
      label: trimmedLabel,
      instruction: access.governed && recipientEditable ? governedBody : instruction,
      cron: cronState.cron,
      enabled,
    }
    // 空数组 = 只执行不通知；显式提交，避免编辑任务时残留旧收件人。
    if (access.governed && recipientEditable) payload.recipients = recipients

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
          <DialogTitle>{viewMode ? '查看定时任务' : editing ? '编辑定时任务' : '新建定时任务'}</DialogTitle>
          <DialogDescription>
            {viewMode
              ? '当前仅可查看执行配置。编辑须为任务可信所有者，且具备定时任务与 Agent 能力。已绑定工号的账号可在任务列表暂停或删除。'
              : editing
                ? <>任务 <span className="font-mono">{task?.id}</span>：修改后按新频率重新计算下次执行时间。</>
                : '定时任务由 ServiceManagerBot 调度执行。执行成功后可向允许的收件人发送私聊通知。'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {editing && identity && (
            <div className="space-y-1.5 rounded-lg border bg-muted/15 p-3 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">任务归属</span>
                {identity.owner && <Badge variant="outline" className="font-mono">{identity.owner}</Badge>}
                {identity.origin && <Badge variant="secondary">{identity.origin}</Badge>}
                {identity.paused && <Badge variant="destructive">已暂停</Badge>}
              </div>
              {identity.reason && <p>{identity.reason}</p>}
              {identity.paused && <p>该任务当前被标记为暂停：请先按原因处理后再继续编辑。</p>}
            </div>
          )}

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
              disabled={viewMode}
            />
            <p className="text-xs text-muted-foreground">用于列表与执行记录展示，最多 80 个字符。</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="schedule-task-instruction">任务内容 <span className="text-destructive">*</span></Label>
            <Textarea
              id="schedule-task-instruction"
              value={instruction}
              onChange={e => setInstruction(e.target.value)}
              placeholder={access.governed
                ? '描述要执行的任务，例如：\n汇总昨天的构建结果，列出失败流水线。'
                : '描述要执行的任务，例如：\n汇总昨天的构建结果，列出失败流水线。\n收件人：h00914276, z00804913'}
              className="min-h-28 font-mono text-xs"
              disabled={viewMode}
            />
            {access.governed ? (
              recipientEditable ? (
                <p className="text-xs text-muted-foreground">
                  只写任务内容本身：执行成功后私聊谁由下方「收件人」勾选决定（无自由输入），任务内容里手动写的「收件人：」行保存时会被移除。
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  任务内容保持原样（含原收件人行）：该任务收件人归任务所有者管理，当前编辑账号不能改绑，保存不会改动收件人。
                </p>
              )
            ) : (
              <p className="text-xs text-muted-foreground">
                执行成功后私聊谁：在任务内容里<strong>单独一行</strong>写
                <code className="mx-1 rounded bg-muted px-1 py-0.5">收件人：h00914276, z00804913</code>
                （仅支持工号，不支持群）。没有这一行时任务只执行、不发送私聊。
              </p>
            )}
          </div>

          {access.governed && recipientEditable && (
            <div className="space-y-2 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Send className="size-4 text-muted-foreground" />
                <Label className="text-sm font-bold">收件人</Label>
                {access.ownerLabel && <Badge variant="outline" className="font-mono">当前账号 {access.ownerLabel}</Badge>}
                <span className="ml-auto text-[11px] text-muted-foreground">按当前登录账号角色的推送范围勾选</span>
              </div>
              {!access.schedule ? (
                <p className="text-xs text-muted-foreground">
                  当前角色缺少定时任务能力（schedule）。请查看
                  <a href={ADMIN_PERMISSION_LINKS.roleCapabilities} className="text-green-strong underline">权限配置 · 角色能力</a>。
                </p>
              ) : access.candidates.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  当前角色没有可用的定时推送收件人。请在
                  <a href={ADMIN_PERMISSION_LINKS.push} className="text-green-strong underline">权限配置 · 主动推送</a>
                  查看定时推送开关和范围。指定收件人需先加入
                  <a href={ADMIN_PERMISSION_LINKS.people} className="text-green-strong underline">权限配置 · 人员与角色</a>
                  中的人员白名单并保存。
                </p>
              ) : (
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  {access.candidates.map(id => (
                    <label key={id} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={recipients.some(x => x.trim().toLowerCase() === id.trim().toLowerCase())}
                        onCheckedChange={checked => toggleRecipient(id, checked === true)}
                        aria-label={`收件人 ${id}`}
                      />
                      <span className="font-mono text-xs">{id}</span>
                    </label>
                  ))}
                </div>
              )}
              {outOfScope.length > 0 && (
                <Alert variant="warning">
                  <TriangleAlert />
                  <AlertDescription>
                    原任务收件人 {outOfScope.join('、')} 不在当前角色推送范围内，保存后将不再向其通知（不自动扩大范围）。
                  </AlertDescription>
                </Alert>
              )}
              {manualRecipientLines.length > 0 && (
                <Alert variant="warning">
                  <TriangleAlert />
                  <AlertDescription>
                    任务内容中检测到手动输入的「收件人：」行（{manualRecipientLines.join('、')}）：收件人只能勾选，这些行保存时会被移除。
                  </AlertDescription>
                </Alert>
              )}
              <p className="text-xs text-muted-foreground">未勾选收件人时不会发送私聊通知。</p>
            </div>
          )}

          {access.governed && !recipientEditable && (
            <div className="space-y-2 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Send className="size-4 text-muted-foreground" />
                <Label className="text-sm font-bold">收件人（只读）</Label>
                {identity?.owner
                  ? <Badge variant="outline" className="font-mono">任务归属 {identity.owner}</Badge>
                  : <Badge variant="warning">旧任务无归属信息</Badge>}
                <span className="ml-auto text-[11px] text-muted-foreground">收件人归任务所有者管理</span>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                当前编辑账号的推送范围不代表任务所有者的范围：为避免把旧任务改绑到当前编辑者，收件人在此只读，保存不会改动收件人。
                {identity?.reason ? <>（{identity.reason}）</> : null}
              </p>
              <div className="flex flex-wrap gap-1">
                {taskRecipients.length > 0
                  ? taskRecipients.map(id => <Badge key={id} variant="info" className="font-mono">{id}</Badge>)
                  : <span className="text-xs text-muted-foreground">未声明收件人：只执行、不发送私聊。</span>}
              </div>
            </div>
          )}

          <div className="space-y-2 rounded-lg border bg-muted/15 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <CalendarClock className="size-4 text-muted-foreground" />
              <Label className="text-sm font-bold">执行频率</Label>
              <span className="ml-auto font-mono text-xs text-muted-foreground">{cronState.cron || '—'}</span>
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <Select value={spec.preset} onValueChange={value => switchPreset(value as FrequencyPreset)} disabled={viewMode}>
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
                  <Select value={String(spec.hour)} onValueChange={value => setSpec(prev => ({ ...prev, hour: Number(value) }))} disabled={viewMode}>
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
                  <Select value={String(spec.minute)} onValueChange={value => setSpec(prev => ({ ...prev, minute: Number(value) }))} disabled={viewMode}>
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
                  <Select value={String(spec.weekday)} onValueChange={value => setSpec(prev => ({ ...prev, weekday: Number(value) }))} disabled={viewMode}>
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
                    disabled={viewMode}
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
                    disabled={viewMode}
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
            {denied.length > 0 && (
              <Alert variant="destructive" className="mt-3">
                <TriangleAlert />
                <AlertTitle>有收件人被推送范围拒绝</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {denied.map(item => <li key={item.id}><span className="font-mono">{item.id}</span>{item.reason ? `：${item.reason}` : ''}</li>)}
                  </ul>
                  <p className="mt-1">收件人只能从当前登录账号角色的推送范围内勾选；请移除被拒绝的收件人后再保存。</p>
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
              <Switch id="schedule-task-enabled" checked={enabled} onCheckedChange={setEnabled} disabled={viewMode} />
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
                  disabled={viewMode}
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
                  disabled={viewMode}
                />
              </div>
              <p className="col-span-2 text-[11px] text-muted-foreground">留空使用后端默认值（超时 600 秒、重试 1 次）；超时 60–3600 秒，重试 0–3 次，超时不重试。</p>
            </div>
          </div>

          {formError && !viewMode && (
            <Alert variant="destructive">
              <AlertTitle>保存失败</AlertTitle>
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={saving}>{viewMode ? '关闭' : '取消'}</Button>
          </DialogClose>
          {!viewMode && (
            <Button type="button" onClick={() => void save()} disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {saving ? '保存中…' : editing ? '保存修改' : '创建任务'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
