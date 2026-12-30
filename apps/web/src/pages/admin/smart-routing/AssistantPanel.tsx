import { Bot, Plus, X } from 'lucide-react'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type { AssistantSettings, SmartRoutingAgent, SmartRoutingRule, SmartRoutingView } from './smartRoutingApi'
import { assistantError, legacyPrinciple } from './smartRoutingFlow'
import { Simulation } from './RulePreview'
import { StrategyEditor } from './StrategyEditor'

function AgentChoice({ id, label, agents, value, change, disabled }: {
  id: string; label: string; agents: SmartRoutingAgent[]; value: string; change: (value: string) => void; disabled: boolean
}) {
  return <Field className="min-w-0">
    <FieldLabel htmlFor={id}>{label}<RequiredMark /></FieldLabel>
    <Select value={value} onValueChange={change} disabled={disabled || !agents.length}>
      <SelectTrigger id={id} aria-label={label} className="w-full min-w-0">
        <SelectValue placeholder="选择助手">{value ? agents.find(agent => agent.id === value)?.name ?? '助手已不可用' : undefined}</SelectValue>
      </SelectTrigger>
      <SelectContent position="popper"><SelectGroup>
        {agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}{agent.online ? '' : '（电脑未连接）'}</SelectItem>)}
      </SelectGroup></SelectContent>
    </Select>
  </Field>
}

export function AssistantPanel({ focusTest, embedded, view, rules, draft, pending, saving, onChange, onSave, onAppend }: {
  focusTest?: boolean; embedded?: boolean; view: SmartRoutingView; rules: SmartRoutingRule[]; draft: AssistantSettings
  pending: boolean; saving: boolean
  onChange: (next: AssistantSettings) => void; onSave: () => void; onAppend: (text: string) => void
}) {
  const prefix = embedded ? 'personal-' : ''
  const { agents, legacyRules, assistant } = view
  const { delegates } = draft
  const dirty = JSON.stringify(draft) !== JSON.stringify(assistant)
  const personal = draft.agentId === '@personal' || (!!view.personal && !draft.agentId)
  const original = agents.find(a => a.id === view.previousAgentId)
  const switching = draft.agentId !== assistant.agentId && !!assistant.agentId && (personal || assistant.agentId === '@personal')
  const changeLead = (id: string) => onChange({
    ...draft, agentId: id,
    delegates: delegates.filter(d => d.agentId !== id && agents.some(a => a.id === d.agentId)),
  })
  const removed = switching ? assistant.delegates.filter(d => !delegates.some(a => a.agentId === d.agentId)).length : 0
  const keepOpen = draft.enabled && assistant.enabled && draft.principles === assistant.principles && draft.askWhen===assistant.askWhen &&
    delegates.every(d => assistant.delegates.some(a => a.agentId === d.agentId && a.capability === d.capability))
  const error = draft.enabled && personal && !view.personal?.ready ? '请先在超级助理设置中选择可用模型' : assistantError(draft)
  const available = agents.filter(agent => !delegates.some(d => d.agentId === agent.id))
  const first = available.find(agent => agent.id !== draft.agentId)
  const update = (index: number, patch: Partial<AssistantSettings['delegates'][number]>) =>
    onChange({ ...draft, delegates: delegates.map((item, i) => index === i ? { ...item, ...patch } : item) })
  return (
    <div className="@container flex min-w-0 flex-col gap-4">
      <Frame spacing="sm">
        <FrameHeader className="sticky top-0 z-10 flex-row flex-wrap items-center justify-between gap-2 bg-muted">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <IconTile variant="frame" size="sm" className="hidden @xl:flex" aria-hidden>
              <Bot />
            </IconTile>
            <FrameTitle role="heading" aria-level={2}>
              {embedded ? '超级助理处理策略' : '处理策略'}
            </FrameTitle>
            {dirty ? (
              <Badge variant="warning-light">草稿未保存</Badge>
            ) : (
              <Badge variant={assistant.enabled && view.enabled ? 'success-light' : 'outline'}>
                {assistant.enabled ? (view.enabled ? '已启用' : '自动处理已暂停') : '未启用'}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {dirty && (
              <Button type="button" variant="ghost" disabled={pending} onClick={() => onChange(assistant)}>
                重置
              </Button>
            )}
            <Button type="button" disabled={pending || !dirty || !!error} onClick={onSave}>
              {saving && <Spinner data-icon="inline-start" />}保存设置
            </Button>
          </div>
        </FrameHeader>
        <div className="grid min-w-0 gap-1 @3xl:grid-cols-2">
          <FramePanel className="flex min-w-0 flex-col gap-4">
            <section aria-labelledby={prefix + 'assistant-on-label'} className="flex min-w-0 flex-col gap-4">
              <div className="flex items-center justify-between gap-2">
                <Label id={prefix + 'assistant-on-label'} htmlFor={prefix + 'assistant-enabled'}>
                  {personal ? '交给我的超级助理' : '启用超级助理'}
                </Label>
                <Switch
                  id={prefix + 'assistant-enabled'}
                  checked={draft.enabled}
                  disabled={pending}
                  onCheckedChange={enabled => onChange({ ...draft, enabled, agentId: personal ? '@personal' : draft.agentId })}
                />
              </div>
              {personal ? (
                <>
                  <p className="text-muted-foreground">
                    {draft.enabled
                      ? '规则优先，其余交给' + (view.personal?.name || '我的超级助理') + '，沿用你的模型和记忆。'
                      : '仅按规则处理，未匹配的消息只留记录。'}
                  </p>
                  {view.previousAgentId &&
                    !switching &&
                    (original ? (
                      <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => changeLead(original.id)}>
                        改回原助手
                      </Button>
                    ) : (
                      <p className="text-muted-foreground">原助手不可用，可先到助手管理核对。</p>
                    ))}
                </>
              ) : (
                <>
                  <AgentChoice
                    id={prefix + 'super-agent'}
                    label="选择超级助理"
                    agents={available}
                    value={draft.agentId}
                    change={agentId => onChange({ ...draft, agentId })}
                    disabled={pending}
                  />
                  {view.personal && !switching && (
                    <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => changeLead('@personal')}>
                      改用我的超级助理
                    </Button>
                  )}
                  {draft.agentId && !agents.some(agent => agent.id === draft.agentId) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={() => onChange({ ...draft, agentId: '', enabled: false })}
                    >
                      解除失效绑定
                    </Button>
                  )}
                </>
              )}
              {switching && (
                <p role="status" className="text-muted-foreground">
                  {keepOpen ? '保存后新事项交给所选助理，在办事项仍由原助手跟进。' : '同时调整原则或授权可能中止旧事项。'}
                  {removed > 0 && '委派名单将移除 ' + removed + ' 位不可用或已接手的助手。'}
                </p>
              )}
              {!view.enabled && <p className="text-xs text-muted-foreground">接收新消息还需在事件中枢开启自动处理。</p>}
              {personal && !view.personal && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => onChange({ ...draft, agentId: '', enabled: false })}
                >
                  解除失效绑定
                </Button>
              )}
            </section>
            <StrategyEditor
              id={prefix + 'assistant-principles'}
              draft={draft}
              disabled={pending}
              canOptimize={!!draft.agentId && !error}
              onEdit={principles => onChange({ ...draft, principles })}
            />
            <Field>
              <FieldLabel htmlFor={prefix + 'ask-when'}>哪些情况必须问我</FieldLabel>
              <div className="flex flex-wrap gap-3">
                {['改变项目方向','涉及费用或退款','新增对外承诺','生产环境变更'].map(condition => {
                  const lines = draft.askWhen ? draft.askWhen.split('\n') : []
                  const selected = lines.includes(condition)
                  const askWhen = (selected ? lines.filter(line => line !== condition) : [...lines, condition]).join('\n')
                  return <Label key={condition}><Checkbox checked={selected} disabled={pending || askWhen.length > 1000}
                    onCheckedChange={() => onChange({ ...draft, askWhen })} />{condition}</Label>
                })}
              </div>
              <Textarea
                id={prefix + 'ask-when'}
                maxLength={1000}
                disabled={pending}
                value={draft.askWhen ?? ''}
                placeholder="例如涉及费用减免、承诺时间或扩大处理范围时，请先给我方案。"
                onChange={e => onChange({ ...draft, askWhen: e.target.value })}
              />
              <p className="text-xs text-muted-foreground">指定助手和超级助理都会收到这些要求。仅用于分析与起草，不授予外发权限。</p>
            </Field>
            <Field>
              <FieldLabel htmlFor={prefix+'reminder'}>默认提醒方式（未匹配消息与遵循默认策略的规则）</FieldLabel>
              <Select value={draft.reminder??'first'} onValueChange={value=>onChange({...draft,reminder:value as AssistantSettings['reminder']})} disabled={pending}>
                <SelectTrigger id={prefix+'reminder'}><SelectValue/></SelectTrigger>
                <SelectContent>
                  <SelectItem value="first">首条立即，后续合并</SelectItem>
                  <SelectItem value="needed">五分钟后提醒</SelectItem>
                  <SelectItem value="urgent">有待办立即提醒</SelectItem>
                  <SelectItem value="silent">静默，保留待办</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor={prefix+'urgent'}>需要立即提醒的关键词</FieldLabel>
              <Textarea id={prefix+'urgent'} value={draft.urgentKeywords??''} maxLength={300} disabled={pending} placeholder="例如生产中断、客户升级，每行一个"
                onChange={e=>onChange({...draft,urgentKeywords:e.target.value})}/>
              <p className="text-xs text-muted-foreground">标题、摘要或正文包含任一关键词时，普通待办优先显示。静默规则保持静默。</p>
            </Field>
            {error && <FieldError>{error}</FieldError>}
            {!switching && assistant.enabled && dirty && !keepOpen && (
              <p className="text-xs text-muted-foreground">更改原则或权限可能中止在办事项，请先核对。</p>
            )}
          </FramePanel>
          <FramePanel className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-col gap-0.5">
              <FrameTitle role="heading" aria-level={2}>
                模拟测试
              </FrameTitle>
              <FrameDescription>按当前草稿判断，忽略总开关。不派发任务，不产生待办或记录。</FrameDescription>
            </div>
            <Simulation
              channels={view.keys}
              rules={rules}
              agents={agents}
              assistant={draft}
              prefix={prefix + 'test-'}
              focus={focusTest && draft.enabled}
              disabled={pending || !!error}
            />
          </FramePanel>
        </div>
        <FramePanel className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-medium">可委派的助手</h3>
              <p className="text-xs text-muted-foreground">
                {delegates.length ? '仅能委派给下面的助手，按擅长事项选择。' : '尚未授权协作助手。超级助理仍可自行处理或请你决定。'}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending || !first || !draft.agentId || delegates.length >= 30}
              onClick={() => first && onChange({ ...draft, delegates: [...delegates, { agentId: first.id, capability: '' }] })}
            >
              <Plus data-icon="inline-start" aria-hidden />
              添加助手
            </Button>
          </div>
          {!first && draft.agentId && !delegates.length && (
            <p className="text-xs text-muted-foreground">在助手管理中启用另一位自己的助手后，即可添加协作助手。</p>
          )}
          {delegates.map((delegate, index) => (
            <div key={index} className="flex min-w-0 items-start gap-2">
              <div className="grid min-w-0 flex-1 gap-3 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                <AgentChoice
                  id={`${prefix}delegate-${index}`}
                  label={`协作助手 ${index + 1}`}
                  value={delegate.agentId}
                  disabled={pending}
                  agents={agents.filter(
                    agent => agent.id !== draft.agentId && !delegates.some((d, i) => i !== index && d.agentId === agent.id),
                  )}
                  change={agentId => update(index, { agentId, capability: '' })}
                />
                <Field>
                  <FieldLabel htmlFor={`${prefix}capability-${index}`}>
                    擅长事项 {index + 1}
                    <RequiredMark />
                  </FieldLabel>
                  <Textarea
                    id={`${prefix}capability-${index}`}
                    value={delegate.capability}
                    maxLength={300}
                    disabled={pending}
                    placeholder="例如，排查网络故障，给出修复建议"
                    onChange={event => update(index, { capability: event.target.value })}
                  />
                </Field>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`移除协作助手 ${index + 1}`}
                disabled={pending}
                onClick={() => onChange({ ...draft, delegates: delegates.filter((_, i) => index !== i) })}
              >
                <X aria-hidden />
              </Button>
            </div>
          ))}
        </FramePanel>
      </Frame>
      {legacyRules.length > 0 && (
        <Frame spacing="sm">
          <FrameHeader>
            <FrameTitle role="heading" aria-level={2}>
              旧规则 · 已停用
            </FrameTitle>
            <FrameDescription>可将旧语义规则加入处理原则后核对。此操作不会自动授权助手或启用超级助理。</FrameDescription>
          </FrameHeader>
          {legacyRules.map((rule, index) => (
            <FramePanel key={rule.id ?? index} className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1 break-all">
                <span className="font-medium">{rule.name}</span>
                <p className="whitespace-pre-wrap text-muted-foreground">{legacyPrinciple(rule, agents)}</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => onAppend(legacyPrinciple(rule, agents))}
              >
                加入原则
              </Button>
            </FramePanel>
          ))}
        </Frame>
      )}
    </div>
  )
}
