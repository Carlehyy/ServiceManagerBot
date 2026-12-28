import { useEffect, useState } from 'react'
import { Simulation } from './RulePreview'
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
import { emptyRuleDraft, ruleDraftError, type RuleDraft } from './smartRoutingFlow'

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
  const [form, setForm] = useState<RuleDraft>(() => draft ?? emptyRuleDraft(agents[0]?.id ?? ''))
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState('')

  // 每次打开都用最新的草稿重置表单，关闭时清掉上次的错误。
  useEffect(() => {
    if (!open) {
      setError('')
      setPreview(false)
      return
    }
    setForm(
      draft?.eventTypes?.length
        ? { ...draft, eventType: draft.eventTypes.join(', ') }
        : (draft ?? emptyRuleDraft(agents[0]?.id ?? '')),
    )
    setError('')
  }, [open, draft, agents])

  const channel = channels.find(c => c.id === form.channelId)
  const autoName = [channel?.name || '所有通道', form.eventType || form.keyword || '全部消息'].join(' · ').slice(0, 64)
  const submit = (publish: boolean, test = false) => {
    if (!form.id && !channel) return setError('请先选择事件通道')
    const types = [
      ...new Set(
        form.eventType
          .split(/[,，]/)
          .map(t => t.trim())
          .filter(Boolean),
      ),
    ]
    const normalized = {
      ...form,
      name: form.name.trim() || autoName,
      source: form.source.trim(),
      keyword: form.keyword.trim(),
      eventType: types.length === 1 ? types[0]! : '',
      eventTypes: types.length > 1 ? types : undefined,
    }
    const problem = ruleDraftError(normalized)
    setError(problem ?? '')
    if (!problem) {
      if (test) setPreview(true)
      else onSubmit(normalized, publish)
    }
  }

  const types = form.eventType
    .split(/[,，]/)
    .map(t => t.trim())
    .filter(Boolean)
  const current = { ...form, name: form.name || autoName, eventType: '', eventTypes: types }
  const simulation = position < 0 ? [...rules, current] : rules.map((r, i) => (i === position ? current : r))
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent returnFocusTo={returnFocusTo} className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl">
        <DialogHeader className="shrink-0">
          <DialogTitle>{note !== undefined ? '核对草稿' : draft?.id ? '编辑规则' : '新建规则'}</DialogTitle>
          <DialogDescription>选定通道后，留空条件即可接收全部消息。多项条件需要同时满足。</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
          {preview ? (
            <Simulation
              key={form.channelId}
              rules={simulation}
              agents={agents}
              assistant={assistant}
              channels={channels}
              channel={form.channelId}
              initialSource={channel?.sample?.source ?? form.source}
              prefix="edit-preview-"
            />
          ) : (
            <>
              {note && <p className="text-sm break-all text-muted-foreground">{note}</p>}
              <Field>
                <FieldLabel htmlFor="rule-channel">
                  哪些消息
                  <RequiredMark />
                </FieldLabel>
                <Select value={form.channelId ?? ''} onValueChange={channelId => setForm({ ...form, channelId })}>
                  <SelectTrigger id="rule-channel">
                    <SelectValue placeholder={form.id ? '所有通道（原规则）' : '选择事件通道'} />
                  </SelectTrigger>
                  <SelectContent>
                    {channels
                      .filter(c => !c.expired)
                      .map(c => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                {channel?.sample && (
                  <Button variant="outline" size="sm" onClick={() => setForm({ ...form, eventType: channel.sample!.type })}>
                    使用样本类型 · {channel.sample.type}
                  </Button>
                )}
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="rule-source">来源代码（可选）</FieldLabel>
                  <Input
                    id="rule-source"
                    value={form.source}
                    maxLength={64}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="例如：tickets"
                    onChange={event => setForm({ ...form, source: event.target.value })}
                  />
                  <FieldDescription>匹配所有通道的相同来源，留空不限。</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="rule-type">类型</FieldLabel>
                  <Input
                    id="rule-type"
                    value={form.eventType}
                    maxLength={3030}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="例如：created"
                    onChange={event => setForm({ ...form, eventType: event.target.value })}
                  />
                  <FieldDescription>多个类型用逗号隔开。</FieldDescription>
                </Field>
              </div>
              <Field>
                <FieldLabel htmlFor="rule-keyword">关键词</FieldLabel>
                <Input
                  id="rule-keyword"
                  value={form.keyword}
                  maxLength={100}
                  autoComplete="off"
                  placeholder="例如：无法登录"
                  onChange={event => setForm({ ...form, keyword: event.target.value })}
                />
                <FieldDescription>标题、摘要或正文里包含它就算命中，不区分大小写。</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="rule-action">交给谁处理</FieldLabel>
                <Select
                  value={form.action ?? 'direct'}
                  onValueChange={value =>
                    setForm({
                      ...form,
                      action: value as RuleDraft['action'],
                      agentId: value === 'direct' ? (agents[0]?.id ?? '') : '',
                      projectId: undefined,
                      publicTitle: undefined,
                      goal: undefined,
                    })
                  }
                >
                  <SelectTrigger id="rule-action">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="direct">指定助手</SelectItem>
                    <SelectItem value="assistant">超级助理判断</SelectItem>
                    <SelectItem value="archive">仅归档，不创建任务</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {form.action !== 'archive' && (
                <>
                  {(!form.action || form.action === 'direct') && (
                    <Field data-invalid={!form.agentId}>
                      <FieldLabel htmlFor="rule-agent">
                        交给哪个助手
                        <RequiredMark />
                      </FieldLabel>
                      {agents.length ? (
                        <Select value={form.agentId} onValueChange={value => setForm({ ...form, agentId: value })}>
                          <SelectTrigger id="rule-agent" aria-label="交给哪个助手">
                            <SelectValue placeholder="选择一个助手" />
                          </SelectTrigger>
                          <SelectContent position="popper">
                            <SelectGroup>
                              {agents.map(agent => (
                                <SelectItem key={agent.id} value={agent.id}>
                                  {agent.name}
                                  {agent.online ? '' : '（电脑未连接）'}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      ) : (
                        <p className="text-xs text-muted-foreground">还没有已启用的助手，请先到助手管理启用一个。</p>
                      )}
                    </Field>
                  )}
                  <Field>
                    <FieldLabel htmlFor="rule-project">任务记在哪里</FieldLabel>
                    <Select
                      value={form.projectId ?? 'private'}
                      onValueChange={value =>
                        setForm({ ...form, projectId: value === 'private' ? undefined : value, publicTitle: undefined })
                      }
                    >
                      <SelectTrigger id="rule-project">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="private">事件收件箱 · 仅自己</SelectItem>
                        {projects.map(p => (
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
                          onChange={e => setForm({ ...form, publicTitle: e.target.value })}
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
                        onValueChange={value => setForm({ ...form, goal: value as RuleDraft['goal'] })}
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
                  <Field>
                    <FieldLabel htmlFor="rule-instruction">处理要求</FieldLabel>
                    <Textarea
                      id="rule-instruction"
                      value={form.instruction ?? ''}
                      maxLength={1000}
                      placeholder="分析工单并拟好回复。需要对客户作出承诺时，先给我几个方案。"
                      onChange={event => setForm({ ...form, instruction: event.target.value })}
                    />
                    <FieldDescription>写清助手要做什么、何时复查，以及哪些情况需要你决定。</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-completion">完成条件</FieldLabel>
                    <Textarea
                      id="rule-completion"
                      value={form.completion ?? ''}
                      maxLength={300}
                      placeholder="给出原因、处理建议和一份回复草稿"
                      onChange={event => setForm({ ...form, completion: event.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-attention">提醒方式</FieldLabel>
                    <Select
                      value={form.attention}
                      onValueChange={value => setForm({ ...form, attention: value as SmartRoutingAttentionPolicy })}
                    >
                      <SelectTrigger id="rule-attention" aria-label="提醒方式">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectGroup>
                          <SelectItem value="needed">需要我处理时才提醒</SelectItem>
                          <SelectItem value="silent">静默，不主动提醒</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <FieldDescription>
                      {form.attention === 'silent'
                        ? '需要决定或处理受阻时，仍会在总览生成待办。'
                        : '正常完成不提醒，需要你决定或处理受阻时生成待办。'}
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
                  onChange={e => setForm({ ...form, name: e.target.value })}
                />
              </Field>
              {dirty && <p className="text-sm text-muted-foreground">已有未发布改动。本次可存入草稿，核对顺序后统一发布。</p>}
              <div className="flex items-center gap-2">
                <Switch id="rule-enabled" checked={form.enabled} onCheckedChange={checked => setForm({ ...form, enabled: checked })} />
                <Label htmlFor="rule-enabled" className="text-sm">
                  启用这条规则
                </Label>
              </div>
            </>
          )}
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
              {form.enabled ? '保存启用' : '保存停用规则'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
