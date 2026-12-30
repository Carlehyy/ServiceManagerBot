import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Field, FieldLabel, FieldError, FieldDescription } from '@/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  SMART_ROUTING_PATH,
  getSmartRouting,
  smartRoutingErrorMessage,
  type SmartRoutingRule,
  type SmartRoutingView,
} from './smartRoutingApi'
import { WebhookPanel } from './WebhookPanel'
import { isChannelIntent, coverageWarning, describeConditions, agentNameOf, attentionLabel, sameRules } from './smartRoutingFlow'
import { RuleDialog } from './RuleDialog'
import { Simulation, SampleCheck } from './RulePreview'

const path = SMART_ROUTING_PATH + '/strategy'
type Plan = Pick<SmartRoutingView, 'rules' | 'assistant' | 'enabled'>

function explain(rule: SmartRoutingRule, view: SmartRoutingView) {
  const channel = view.keys.find((k) => k.id === rule.channelId)
  const target =
    rule.action === 'archive' ? '仅归档' : rule.action === 'assistant' ? '超级助理' : agentNameOf(view.agents, rule.agentId)
  return [
    rule.enabled ? '启用' : '暂停',
    rule.startsAt && new Date(rule.startsAt).toLocaleString() + ' 起',
    rule.channelId ? (channel?.name ?? '通道已撤销') : '所有通道',
    channel && !channel.active && '通道已暂停',
    describeConditions(rule),
    rule.eventTypes?.join('、'),
    target,
    rule.action !== 'archive' &&
      (rule.projectId ? (view.projects?.find((p) => p.id === rule.projectId)?.name ?? '不可用项目') : '事件收件箱'),
    rule.action !== 'archive' && (rule.goal === 'draft' ? '草稿' : '跟进'),
    rule.action !== 'archive' && (rule.useDefaultReminder ? '遵循默认提醒' : attentionLabel(rule.attention)),
    rule.action !== 'archive' && (rule.notifyResult ?? !!rule.goal) && '交稿后主动提醒',
    rule.instruction,
    rule.completion,
    rule.publicTitle,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function StrategyPlan({
  initial = '',
  channelId: fixedChannel,
  onClose,
  sendChat,
}: {
  initial?: string
  channelId?: string
  onClose: (published?: boolean) => void
  sendChat?: () => void
}) {
  const [channelId, selectChannel] = useState(fixedChannel)
  const [connecting, connect] = useState(false)
  const [view, setView] = useState<SmartRoutingView>()
  const [description, setDescription] = useState(initial)
  const [agent, setAgent] = useState('')
  const [plan, setPlan] = useState<Plan>()
  const [edit, setEdit] = useState<number>()
  const trigger = useRef<HTMLButtonElement | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [question, setQuestion] = useState('')
  const [preview, setPreview] = useState(false)
  const request = useRef<AbortController | null>(null)
  const [attempt, reload] = useState(0)

  async function generate(base: SmartRoutingView, agentId: string, text: string) {
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    setQuestion('')
    try {
      const result = await api<Omit<Plan, 'enabled'> | { question: string }>(
        'POST',
        path,
        {
          description: text,
          memberId: base.memberId,
          channelId: channelId || undefined,
          agentId,
          revision: base.revision,
          assistantRevision: base.assistant.revision,
        },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      if ('question' in result) setQuestion(result.question)
      else setPlan({ ...result, enabled: base.enabled })
    } catch (e) {
      if (!controller.signal.aborted) setError(smartRoutingErrorMessage(e, '生成失败，请重试'))
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    setView(undefined)
    setError('')
    setPlan(undefined)
    setQuestion('')
    setPreview(false)
    getSmartRouting(controller.signal)
      .then((base) => {
        if (controller.signal.aborted) return
        setView(base)
        const id = base.personal?.ready ? '@personal' : ''
        setAgent(id)
        if (!attempt && !fixedChannel && (!base.keys.some(k => !k.expired) || isChannelIntent(initial))) connect(true)
        else if (initial && !attempt && id && !(base.savedDraft?.rules.length && base.savedDraft.base === base.revision))
          void generate(base, id, initial)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(smartRoutingErrorMessage(e, '无法读取事件中枢'))
      })
    return () => {
      controller.abort()
      request.current?.abort()
    }
  }, [attempt, initial])

  async function checkChannels() {
    if (!view || pending) return
    setPending(true)
    try {
      const next = await getSmartRouting()
      if (
        next.memberId !== view.memberId ||
        next.revision !== view.revision ||
        next.assistant.revision !== view.assistant.revision
      ) {
        setError('规则或策略已更改，请按最新配置重新生成方案')
        return
      }
      setView(next)
      setError('')
    } catch {
      setError('无法读取最新通道，请重试')
    } finally {
      setPending(false)
    }
  }

  async function publish() {
    if (!plan || !view || pending) return
    setPending(true)
    setError('')
    try {
      await api('PUT', path, {
        ...plan,
        rules: plan.rules.map((r, i) => (paused.has(i) ? { ...r, enabled: false } : r)),
        memberId: view.memberId,
        revision: view.revision,
        expectedEnabled: view.enabled,
      })
      window.dispatchEvent(new Event('smbot:strategy-saved'))
      toast.success(paused.size ? '暂停通道上的新规则已停用保存' : plan.enabled ? '处理方案已生效' : '方案已保存，自动处理仍关闭')
      if (changes?.length)
        toast.message(
          changes
            .map(
              (c) =>
                c.rule.name +
                ' · ' +
                (paused.has(c.index) || !c.rule.enabled
                  ? '已停用'
                  : c.rule.action === 'assistant'
                    ? '超级助理'
                    : c.rule.action === 'archive'
                      ? '仅归档'
                      : agentNameOf(view.agents, c.rule.agentId)),
            )
            .join('，'),
          {
            action: {
              label: '修改规则',
              onClick: () => {
                location.href = '/smart-routing#rules'
              },
            },
          },
        )
      onClose(true)
    } catch (e) {
      setError(smartRoutingErrorMessage(e, '保存失败，请核对版本与草稿'))
    } finally {
      setPending(false)
    }
  }

  const changes = plan?.rules
    .map((rule, index) => ({ rule, index, old: view?.rules.find((r) => r.id && r.id === rule.id) }))
    .filter(({ rule, old }) => !old || !sameRules([rule], [old]))
  const target =
    changes?.find((c) => !c.old && c.rule.enabled)?.rule ?? changes?.find((c) => c.rule.enabled)?.rule ?? changes?.[0]?.rule
  const paused = new Set(
    changes
      ?.filter(
        ({ rule, old }) =>
          rule.enabled &&
          (!old?.enabled || old.channelId !== rule.channelId) &&
          view?.keys.some((k) => k.id === rule.channelId && !k.active && !k.expired),
      )
      .map((c) => c.index),
  )
  const assistant = plan?.assistant
  const blocked = !!view?.savedDraft?.rules.length && view.savedDraft.base === view.revision
  const channel = view?.keys.find((k) => k.id === channelId)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !(plan && pending)) onClose()
      }}
    >
      <DialogContent className="flex max-h-[88dvh] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{plan ? '核对处理方案' : '管理事件中枢'}</DialogTitle>
          <DialogDescription>
            {plan
              ? '按顺序命中第一条规则。更改处理原则、经办人或停用规则可能影响在办任务，确认后生效。'
              : channel
                ? '仅调整「' + channel.name + '」的规则。处理原则和本人必决条件对所有通道生效。'
                : '描述要分派、归档或暂停的消息，以及何时需要你决定。核对后再生效。'}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-1 py-1">
          {blocked ? (
            <p role="status">路由规则有未发布的草稿，请先保存或撤销，再重新读取。</p>
          ) : !view ? (
            !error && <p role="status">正在读取规则…</p>
          ) : !plan || !assistant ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {!fixedChannel && <Select value={channelId || '*'} disabled={pending} onValueChange={id => selectChannel(id === '*' ? '' : id)}>
                  <SelectTrigger aria-label="方案适用通道" className="max-w-full"><SelectValue placeholder="全部通道" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="*">全部通道</SelectItem>
                    {view.keys.filter(k => !k.expired).map(k => <SelectItem key={k.id} value={k.id}>{k.name}</SelectItem>)}
                  </SelectContent>
                </Select>}
                {!fixedChannel && <Button type="button" variant="outline" disabled={pending} onClick={() => connect(!connecting)}>
                  {connecting ? '返回配置' : '接入通道'}
                </Button>}
              </div>
              {connecting && <WebhookPanel endpoint={view.endpoint} keys={view.keys} rules={view.rules}
                fallback={view.assistant.enabled} autoEnabled={view.enabled}
                onChanged={() => {
                  window.dispatchEvent(new Event('smbot:channels-changed'))
                  void checkChannels()
                }}
                onRules={id => {
                  selectChannel(id)
                  connect(false)
                  setError('')
                  setQuestion('')
                }} />}
              <Field>
                <FieldLabel htmlFor="plan-request">你希望我怎么处理事件？</FieldLabel>
                <Textarea
                  id="plan-request"
                  value={description}
                  disabled={pending}
                  maxLength={1500}
                  className="min-h-28"
                  placeholder="从明天开始，GitHub 新建的 Issue 交给研发助手，涉及架构调整必须问我。"
                  onChange={(e) => setDescription(e.target.value)}
                />
                {question && <FieldDescription role="status">{question} 请在原描述中补充后再生成。</FieldDescription>}
                {channel?.sample && (
                  <FieldDescription>
                    最近样例 · {channel.sample.source} / {channel.sample.type} · {channel.sample.title}
                  </FieldDescription>
                )}
              </Field>
              <Field>
                <FieldLabel htmlFor="plan-agent">生成方案的助手</FieldLabel>
                <Select value={agent} onValueChange={setAgent} disabled={pending}>
                  <SelectTrigger id="plan-agent">
                    <SelectValue placeholder="请选择助手" />
                  </SelectTrigger>
                  <SelectContent>
                    {view.personal?.ready && <SelectItem value="@personal">超级助理 · {view.personal.name}</SelectItem>}
                    {view.agents.map((a) => (
                      <SelectItem key={a.id} value={a.id} disabled={!a.online}>
                        {a.name}
                        {!a.online && '（离线）'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>将使用需求、通道类型、规则和助手目录。委派权限请在工作策略中单独设置。</FieldDescription>
              </Field>
            </>
          ) : (
            <>
              <p className="whitespace-pre-wrap wrap-anywhere text-sm">{description}</p>
              {changes?.map(({ rule, index, old }) => (
                <div key={index} className="flex flex-col items-start gap-1 border-t pt-3">
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="wrap-anywhere font-medium">
                      第 {index + 1} 条 · {old ? '修改' : '新增'}「{rule.name}」
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={(e) => {
                        trigger.current = e.currentTarget
                        setEdit(index)
                        setPreview(false)
                      }}
                    >
                      编辑
                    </Button>
                  </div>
                  {old && (
                    <p className="wrap-anywhere text-xs text-muted-foreground">
                      原规则 · {old.name} · {explain(old, view)}
                    </p>
                  )}
                  <p className="wrap-anywhere text-sm">{explain(rule, view)}</p>
                  {rule.enabled ? (
                    <SampleCheck
                      target={rule}
                      channels={view.keys}
                      rules={plan.rules}
                      agents={view.agents}
                      assistant={assistant}
                    />
                  ) : (
                    <p className="text-sm">新消息会继续匹配后续规则。已有任务保留，续办时重新核对授权。</p>
                  )}
                  {coverageWarning(plan.rules, index) && <p role="status" className="wrap-anywhere text-sm">{coverageWarning(plan.rules, index)}</p>}
                </div>
              ))}
              {(['principles', 'askWhen'] as const).map((key) => (
                <Field key={key}>
                  <FieldLabel htmlFor={'plan-' + key}>
                    {key === 'principles' ? '超级助理处理原则' : '所有通道必须先问我的情况'}
                  </FieldLabel>
                  {assistant[key] !== view.assistant[key] && view.assistant[key] && (
                    <FieldDescription>原设置 · {view.assistant[key]}</FieldDescription>
                  )}
                  <Textarea
                    id={'plan-' + key}
                    maxLength={key === 'principles' ? 4000 : 1000}
                    value={assistant[key] ?? ''}
                    disabled={pending}
                    onChange={(e) => {
                      setPlan({ ...plan, assistant: { ...assistant, [key]: e.target.value } })
                      setPreview(false)
                    }}
                  />
                </Field>
              ))}
              <Field>
                <FieldLabel htmlFor="plan-reminder">未匹配消息的提醒方式</FieldLabel>
                <Select
                  value={assistant.reminder ?? 'first'}
                  disabled={pending}
                  onValueChange={(value) =>
                    setPlan({ ...plan, assistant: { ...assistant, reminder: value as SmartRoutingRule['attention'] } })
                  }
                >
                  <SelectTrigger id="plan-reminder">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="first">首条立即，后续合并</SelectItem>
                  <SelectItem value="needed">五分钟后提醒</SelectItem>
                    <SelectItem value="urgent">有待办立即提醒</SelectItem>
                    <SelectItem value="silent">静默，保留待办</SelectItem>
                  </SelectContent>
                </Select>
                {view.assistant.reminder !== assistant.reminder && (
                  <FieldDescription>原设置 · {attentionLabel(view.assistant.reminder ?? 'first')}</FieldDescription>
                )}
              </Field>
              <Field>
                <FieldLabel htmlFor="plan-urgent">立即提醒的关键词</FieldLabel>
                <Textarea
                  id="plan-urgent"
                  value={assistant.urgentKeywords ?? ''}
                  disabled={pending}
                  maxLength={300}
                  placeholder="每行一个。静默规则始终静默。"
                  onChange={(e) => setPlan({ ...plan, assistant: { ...assistant, urgentKeywords: e.target.value } })}
                />
              </Field>
              <Label>
                <Switch
                  checked={assistant.enabled}
                  disabled={pending || (!assistant.agentId && !view.personal?.ready)}
                  onCheckedChange={(enabled) => {
                    setPlan({ ...plan, assistant: { ...assistant, enabled, agentId: assistant.agentId || '@personal' } })
                    setPreview(false)
                  }}
                />
                未匹配时交给
                {!assistant.agentId || assistant.agentId === '@personal'
                  ? '超级助理'
                  : agentNameOf(view.agents, assistant.agentId)}
                {view.assistant.enabled !== assistant.enabled ? '（将更改）' : ''}
              </Label>
              <Label>
                <Switch checked={plan.enabled} disabled={pending} onCheckedChange={(enabled) => setPlan({ ...plan, enabled })} />
                自动处理所有通道{view.enabled !== plan.enabled ? '（将更改）' : ''}
              </Label>
              {!plan.enabled && <p className="text-sm text-muted-foreground">自动处理已关闭，保存后不会开始分派。</p>}
              {paused.size > 0 && (
                <Button type="button" variant="outline" disabled={pending} onClick={() => void checkChannels()}>
                  已恢复，重新检查通道
                </Button>
              )}
              <Button type="button" variant="outline" onClick={() => setPreview(!preview)}>
                {preview ? '收起试跑' : '用样例试跑'}
              </Button>
              {preview && (
                <Simulation
                  channels={view.keys}
                  target={target}
                  channel={target?.channelId || channelId}
                  rules={plan.rules}
                  agents={view.agents}
                  assistant={assistant}
                  prefix="strategy"
                />
              )}
              {edit !== undefined && (
                <RuleDialog
                  open
                  dirty
                  position={edit}
                  draft={plan.rules[edit] ?? null}
                  agents={view.agents}
                  channels={view.keys}
                  projects={view.projects}
                  rules={plan.rules}
                  assistant={assistant}
                  returnFocusTo={() => trigger.current}
                  onOpenChange={(open) => {
                    if (!open) setEdit(undefined)
                  }}
                  onSubmit={(draft) => {
                    setPlan({ ...plan, rules: plan.rules.map((r, i) => (i === edit ? draft : r)) })
                    setEdit(undefined)
                  }}
                />
              )}
            </>
          )}
          {error && <FieldError>{error}</FieldError>}
        </div>
        <DialogFooter>
          {(blocked || error) && (
            <Button type="button" variant="ghost" disabled={pending} onClick={() => reload((n) => n + 1)}>
              重新读取
            </Button>
          )}
          {plan ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setPlan(undefined)
                  setError('')
                  setPreview(false)
                }}
              >
                重新描述
              </Button>
              <Button type="button" disabled={pending} onClick={() => void publish()}>
                {pending ? '保存中' : paused.size ? '保存为停用规则' : '确认并保存方案'}
              </Button>
            </>
          ) : (
            <>
              {sendChat && (
                <Button type="button" variant="ghost" onClick={sendChat}>
                  按普通消息发送
                </Button>
              )}
              <Button
                type="button"
                disabled={blocked || !view || pending || !description.trim() || !agent || description.length > 1500}
                onClick={() => view && void generate(view, agent, description)}
              >
                {pending ? '正在生成' : '生成处理方案'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
