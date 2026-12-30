import { useEffect, useState } from 'react'
import { Simulation, SampleCheck } from './RulePreview'
import { DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import type { SmartRoutingAgent, SmartRoutingKey, SmartRoutingAttentionPolicy } from './smartRoutingApi'
import { agentNameOf, attentionLabel, coverageWarning, describeConditions, emptyRuleDraft, ruleDraftError, type RuleDraft } from './smartRoutingFlow'

const eventLabels = new Map([
  ['issues.opened', '新建 Issue'],
  ['issues.closed', '关闭 Issue'],
  ['issues.reopened', '重新打开 Issue'],
  ['issue_comment.created', '新增评论'],
  ['pull_request.opened', '新建合并请求'],
  ['created', '新建'],
  ['updated', '更新'],
  ['closed', '关闭'],
  ['notice', '通知'],
])

function eventName(type: string) {
  return eventLabels.get(type) ?? type
}

function scopeOf(rule: RuleDraft) {
  if (rule.keyword || rule.eventTypes?.length || !!rule.source !== !!rule.eventType) return 'custom'
  return rule.eventType ? 'kind' : 'all'
}

/** 规则编辑弹窗：结构化条件用于匹配，处理要求与完成条件交给命中的助手。 */
export function RuleDialog({
  open,
  projects = [],
  dirty,
  rules = [],
  position = -1,
  assistant,
  channels = [],
  draft,
  agents,
  note,
  returnFocusTo,
  onOpenChange,
  onSubmit,
}: {
  rules?: readonly RuleDraft[]
  position?: number
  assistant?: import('./smartRoutingApi').AssistantSettings
  projects?: { id: string; name: string }[]
  dirty?: boolean
  channels?: readonly SmartRoutingKey[]
  open: boolean
  note?: string
  draft: RuleDraft | null
  agents: readonly SmartRoutingAgent[]
  returnFocusTo: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onSubmit: (draft: RuleDraft, publish: boolean) => void
}) {
  const [form, setForm] = useState<RuleDraft>(() => draft ?? emptyRuleDraft(''))
  const [scope, setScope] = useState<'all' | 'custom' | 'kind' | ''>(() => scopeOf(form))
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState('')

  // 每次打开都用最新的草稿重置表单，关闭时清掉上次的错误。
  useEffect(() => {
    if (!open) {
      setError('')
      setPreview(false)
      return
    }
    setScope(draft ? scopeOf(draft) : 'all')
    setForm(draft?.eventTypes?.length ? { ...draft, eventType: draft.eventTypes.join(', ') } : (draft ?? emptyRuleDraft('')))
    setError('')
  }, [open, draft])

  const channel = channels.find((c) => c.id === form.channelId)
  const kinds = new Map<string, { source: string; type: string }>()
  const addKind = (source: string, type: string) => kinds.set(JSON.stringify([source, type]), { source, type })
  if (channel?.sample) addKind(channel.sample.source, channel.sample.type)
  for (const kind of channel?.kinds ?? []) addKind(kind.source, kind.type)
  // Saved conditions remain selectable even after the sample and recent activity expire.
  if (scope === 'kind') addKind(form.source, form.eventType)
  const scopeValue = scope === 'kind' ? JSON.stringify([form.source, form.eventType]) : scope
  const autoName = [channel?.name || '所有通道', eventName(form.eventType) || form.keyword || form.source || '全部消息']
    .join(' · ')
    .slice(0, 64)
  function changeScope(value: string) {
    setError('')
    if (value === 'custom') {
      setScope('custom')
      return
    }
    const kind = kinds.get(value)
    if (value !== 'all' && !kind) return
    setScope(kind ? 'kind' : 'all')
    setForm({ ...form, source: kind?.source ?? '', eventType: kind?.type ?? '', eventTypes: undefined, keyword: '' })
  }
  const types = [
    ...new Set(
      form.eventType
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ]
  const current = {
    ...form,
    name: form.name.trim() || autoName,
    source: form.source.trim(),
    keyword: form.keyword.trim(),
    eventType: types.length === 1 ? types[0]! : '',
    eventTypes: types.length > 1 ? types : undefined,
  }
  const paused = form.enabled&&channel&&!channel.active&&(!draft?.enabled||draft.channelId!==form.channelId)
  const submit = (publish: boolean, test = false) => {
    if ((!form.id || form.channelId) && (!channel || channel.expired)) return setError('请先选择事件通道')
    if (!scope) return setError('请选择要处理的消息')
    if (scope === 'custom' && !types.length && !form.source.trim() && !form.keyword.trim())
      return setError('请添加筛选条件，或选择「全部消息」')
    const problem = ruleDraftError(current)
    setError(problem ?? '')
    if (!problem) {
      if (test) setPreview(true)
      else onSubmit(paused ? {...current,enabled:false} : current, publish)
    }
  }

  const simulation = position < 0 ? [...rules, current] : rules.map((r, i) => (i === position ? current : r))
  const warning = coverageWarning(simulation, position < 0 ? rules.length : position)
  const destination = current.projectId ? projects.find(p => p.id === current.projectId)?.name ?? '不可用项目' : '我的事件收件箱'
  const who = current.action === 'assistant' ? '超级助理判断' : agentNameOf(agents, current.agentId)
  const conditions = [describeConditions(current), current.eventTypes?.join('、')].filter(Boolean).join('，类型为 ')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent returnFocusTo={returnFocusTo} className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{note !== undefined ? '核对草稿' : draft?.id ? '编辑规则' : '新建规则'}</DialogTitle>
          <DialogDescription>选择要处理的消息，再安排谁来处理、做什么。</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
          {form.startsAt && <Label><Switch checked onCheckedChange={()=>setForm({...form,startsAt:undefined})}/>保留生效时间 · {new Date(form.startsAt).toLocaleString()}</Label>}
          {preview ? (
            <Simulation
              key={form.channelId} target={current}
              rules={simulation}
              agents={agents}
              assistant={assistant}
              channels={channels}
              channel={form.channelId}
              initialSource={form.source || channel?.sample?.source || ''}
              initialType={types[0]}
              prefix="edit-preview-"
            />
          ) : (
            <>
              {note && <p className="text-sm break-all text-muted-foreground">{note}</p>}
              <Field>
                <FieldLabel htmlFor="rule-channel">
                  事件通道
                  <RequiredMark />
                </FieldLabel>
                <Select
                  value={form.channelId ?? ''}
                  onValueChange={(channelId) => {
                    if (channelId === form.channelId) return
                    setError('')
                    if (scope !== 'all' && form.channelId) {
                      setScope('')
                      setForm({ ...form, channelId, source: '', eventType: '', keyword: '', eventTypes: undefined })
                    } else setForm({ ...form, channelId })
                  }}
                >
                  <SelectTrigger id="rule-channel" className="w-full">
                    <SelectValue placeholder={form.id ? '所有通道（原规则）' : '选择事件通道'} />
                  </SelectTrigger>
                  <SelectContent>
                    {channels
                      .filter((c) => !c.expired)
                      .map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="rule-scope">哪些消息</FieldLabel>
                <Select value={scopeValue} onValueChange={changeScope} disabled={!form.channelId && !form.id}>
                  <SelectTrigger id="rule-scope" className="w-full min-w-0">
                    <SelectValue placeholder="选择要处理的消息" />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {form.channelId && <SelectItem value="all">全部消息</SelectItem>}
                    {Array.from(kinds, ([id, kind]) => (
                      <SelectItem key={id} value={id}>
                        <span className="truncate">
                          {eventName(kind.type)} · {kind.source}
                          {channel?.sample?.type === kind.type && channel.sample.source === kind.source ? '（与样本同类）' : ''}
                        </span>
                      </SelectItem>
                    ))}
                    <SelectItem value="custom">自定义筛选</SelectItem>
                  </SelectContent>
                </Select>
                {scope === 'kind' && (
                  <FieldDescription className="wrap-anywhere">
                    {channel?.sample?.source === form.source && channel.sample.type === form.eventType
                      ? '与「' + channel.sample.title + '」同类的消息，标题和内容可以不同。'
                      : '仅处理来源为 ' + form.source + '、事件为 ' + form.eventType + ' 的消息。'}
                  </FieldDescription>
                )}
                {scope === 'all' && channel && (
                  <FieldDescription>
                    {kinds.size ? '需要分开处理时，可以从收到过的消息中选一类。' : '收到样本或正式消息后，可以直接选择其中一类。'}
                  </FieldDescription>
                )}
              </Field>
              {scope === 'custom' && (
                <>
                  <Field>
                    <FieldLabel htmlFor="rule-keyword">内容包含</FieldLabel>
                    <Input
                      id="rule-keyword"
                      value={form.keyword}
                      maxLength={100}
                      autoComplete="off"
                      placeholder="例如：无法登录"
                      onChange={(event) => setForm({ ...form, keyword: event.target.value })}
                    />
                    <FieldDescription>在标题、摘要或正文中查找这段文字。需要理解语义时，可交给超级助理判断。</FieldDescription>
                  </Field>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="rule-source">限定来源（可选）</FieldLabel>
                      <Input
                        id="rule-source"
                        value={form.source}
                        maxLength={64}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="例如：github"
                        onChange={(event) => setForm({ ...form, source: event.target.value })}
                      />
                      <FieldDescription>一个通道接入多个系统时，用消息里的 source 区分。</FieldDescription>
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="rule-type">限定事件（可选）</FieldLabel>
                      <Input
                        id="rule-type"
                        value={form.eventType}
                        maxLength={3030}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="例如：issues.opened"
                        onChange={(event) => setForm({ ...form, eventType: event.target.value })}
                      />
                      <FieldDescription>填写消息里的 type，多个值用逗号隔开，命中其一即可。</FieldDescription>
                    </Field>
                  </div>
                  <FieldDescription>只处理同时满足已填条件的消息。</FieldDescription>
                </>
              )}
              <Field>
                <FieldLabel htmlFor="rule-action">
                  交给谁处理
                  <RequiredMark />
                </FieldLabel>
                <Select
                  value={
                    form.action === 'archive' || form.action === 'assistant'
                      ? form.action
                      : form.agentId
                        ? 'agent/' + form.agentId
                        : ''
                  }
                  onValueChange={(value) => {
                    if (value.startsWith('agent/')) {
                      setForm({ ...form, action: 'direct', agentId: value.slice(6) })
                    } else {
                      setForm({
                        ...form,
                        action: value === 'archive' ? 'archive' : 'assistant',
                        agentId: '',
                        goal: undefined,
                        notifyResult: value === 'archive' ? false : form.notifyResult,
                        ...(value === 'archive' && { projectId: undefined, publicTitle: undefined }),
                      })
                    }
                  }}
                >
                  <SelectTrigger id="rule-action" className="w-full">
                    <SelectValue placeholder="选择助手或处理方式" />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {agents.map((agent) => (
                      <SelectItem key={agent.id} value={'agent/' + agent.id}>
                        {agent.name}
                        {agent.online ? '' : '（电脑未连接）'}
                      </SelectItem>
                    ))}
                    <SelectItem value="assistant">超级助理判断</SelectItem>
                    <SelectItem value="archive">仅归档，不创建任务</SelectItem>
                  </SelectContent>
                </Select>
                {form.action === 'assistant' && !assistant?.enabled && (
                  <FieldDescription>请在路由规则的「编辑策略」中启用超级助理。</FieldDescription>
                )}
              </Field>
              {form.action !== 'archive' && (
                <>
                  <Field>
                    <FieldLabel htmlFor="rule-instruction">让助手做什么</FieldLabel>
                    <Textarea
                      id="rule-instruction"
                      value={form.instruction ?? ''}
                      maxLength={1000}
                      placeholder="分析工单并拟好回复。需要对客户作出承诺时，先给我几个方案。"
                      onChange={(event) => setForm({ ...form, instruction: event.target.value })}
                    />
                    <FieldDescription>写清助手要做什么、何时复查，以及哪些情况需要你决定。</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-project">任务记在哪里</FieldLabel>
                    <Select
                      value={form.projectId ?? 'private'}
                      onValueChange={(value) =>
                        setForm({ ...form, projectId: value === 'private' ? undefined : value, publicTitle: undefined })
                      }
                    >
                      <SelectTrigger id="rule-project">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="private">事件收件箱 · 仅自己</SelectItem>
                        {projects.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {form.projectId && (
                      <>
                        <FieldLabel htmlFor="public-title">
                          公开任务标题
                          <RequiredMark />
                        </FieldLabel>
                        <Input
                          id="public-title"
                          value={form.publicTitle ?? ''}
                          maxLength={64}
                          onChange={(e) => setForm({ ...form, publicTitle: e.target.value })}
                        />
                        <FieldDescription>
                          项目成员可见「{form.publicTitle || '任务标题'}」和办理状态。原消息、决定与草稿仅本人可见。
                        </FieldDescription>
                      </>
                    )}
                  </Field>
                  {form.action !== 'assistant' && (
                    <Field>
                      <FieldLabel htmlFor="rule-goal">交付目标</FieldLabel>
                      <Select
                        value={form.goal ?? 'follow'}
                        onValueChange={(value) => setForm({ ...form, goal: value as RuleDraft['goal'], notifyResult: value === 'draft' })}
                      >
                        <SelectTrigger id="rule-goal">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="follow">跟进事项，由我确认完成</SelectItem>
                          <SelectItem value="draft">仅生成草稿，有依据后结束新任务</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>
                  )}
                  <Label>
                    <Switch checked={form.notifyResult ?? !!form.goal}
                      onCheckedChange={notifyResult => setForm({ ...form, notifyResult })} />
                    交稿后主动提醒我
                  </Label>
                  <Field>
                    <FieldLabel htmlFor="rule-completion">完成条件</FieldLabel>
                    <Textarea
                      id="rule-completion"
                      value={form.completion ?? ''}
                      maxLength={300}
                      placeholder="给出原因、处理建议和一份回复草稿"
                      onChange={(event) => setForm({ ...form, completion: event.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-attention">提醒方式</FieldLabel>
                    <Select
                      value={form.useDefaultReminder ? 'default' : form.attention}
                      onValueChange={(value) => setForm({ ...form, useDefaultReminder: value === 'default' || undefined, attention: value === 'default' ? 'first' : value as SmartRoutingAttentionPolicy })}
                    >
                      <SelectTrigger id="rule-attention" aria-label="提醒方式">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectGroup>
                          <SelectItem value="default">遵循默认策略 · {attentionLabel(assistant?.reminder ?? 'first')}</SelectItem>
                          <SelectItem value="first">首条立即，后续合并</SelectItem>
                  <SelectItem value="needed">五分钟后提醒</SelectItem>
                          <SelectItem value="urgent">立即提醒</SelectItem>
                          <SelectItem value="silent">静默，不主动提醒</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <FieldDescription>
                      {(form.useDefaultReminder ? assistant?.reminder : form.attention) === 'silent'
                        ? '需要决定或处理受阻时，仍会在总览生成待办。'
                        : '决定和受阻事项按此方式提醒。本人要求的交稿主动送达。'}
                    </FieldDescription>
                  </Field>
                </>
              )}
              <Field>
                <FieldLabel htmlFor="rule-name">规则名（可选）</FieldLabel>
                <Input
                  id="rule-name"
                  value={form.name}
                  maxLength={64}
                  placeholder={autoName}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </Field>
              {dirty && <p className="text-sm text-muted-foreground">已有未发布改动。本次可存入草稿，核对顺序后统一发布。</p>}
              <div className="flex items-center gap-2">
                <Switch
                  id="rule-enabled"
                  checked={form.enabled}
                  onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
                />
                <Label htmlFor="rule-enabled" className="text-sm">
                  启用这条规则
                </Label>
              </div>
            </>
          )}
          {scope && channel && !ruleDraftError(current) && (
            <p className="wrap-anywhere text-sm" role="status">
              {current.enabled && !paused ? '' : '停用时不接收新工作。'}「{channel.name}」 · {conditions || '所有消息'}，
              {current.action === 'archive' ? '仅归档，不创建任务。' :
                '交给' + who + '。' + (current.action === 'assistant' ? '需要办理时' : '') + '在「' + destination + '」' +
                (current.goal === 'draft' ? '跟踪草稿交付。' : '持续跟进。')}
            </p>
          )}
          {warning && <p role="status" className="wrap-anywhere text-sm">{warning}</p>}
          {form.enabled&&scope&&<SampleCheck target={current} channels={channels} rules={simulation} assistant={assistant} agents={agents}/>}
          {error && <FieldError>{error}</FieldError>}
        </div>
        <DialogFooter className="shrink-0">
          <Button type="button" variant="ghost" onClick={() => (preview ? setPreview(false) : submit(false, true))}>
            {preview ? '返回编辑' : '试一条'}
          </Button>
          <Button type="button" variant="outline" onClick={() => submit(false)}>
            存草稿
          </Button>
          {!dirty && (
            <Button type="button" onClick={() => submit(true)}>
              {paused?'保存为停用规则':form.enabled ? '保存启用' : '保存停用规则'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
