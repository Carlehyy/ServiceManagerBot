import { Bot, Plus, X } from 'lucide-react'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type { AssistantSettings, SmartRoutingAgent, SmartRoutingRule, SmartRoutingView } from './smartRoutingApi'
import { assistantError, legacyPrinciple } from './smartRoutingFlow'
import { RulePreview } from './RulePreview'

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

export function AssistantPanel({ view, rules, draft, pending, saving, onChange, onSave, onAppend }: {
  view: SmartRoutingView; rules: SmartRoutingRule[]; draft: AssistantSettings
  pending: boolean; saving: boolean
  onChange: (next: AssistantSettings) => void; onSave: () => void; onAppend: (text: string) => void
}) {
  const { agents, legacyRules, assistant } = view
  const { delegates } = draft
  const dirty = JSON.stringify(draft) !== JSON.stringify(assistant)
  const error = assistantError(draft)
  const available = agents.filter(agent => !delegates.some(d => d.agentId === agent.id))
  const first = available.find(agent => agent.id !== draft.agentId)
  const update = (index: number, patch: Partial<AssistantSettings['delegates'][number]>) =>
    onChange({ ...draft, delegates: delegates.map((item, i) => index === i ? { ...item, ...patch } : item) })
  return <div className="flex min-w-0 flex-col gap-4">
    <Frame spacing="sm">
      <FrameHeader className="gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          <IconTile variant="frame" size="sm" aria-hidden><Bot /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-h-8 flex-wrap items-center gap-2">
              <FrameTitle role="heading" aria-level={2}>超级助理</FrameTitle>
              <Badge variant={assistant.enabled && view.enabled ? 'success-light' : 'outline'}>
                {assistant.enabled ? view.enabled ? '已启用' : '自动处理已暂停' : '未启用'}
              </Badge>
              {dirty && <Badge variant="warning-light">未保存</Badge>}
            </div>
            <FrameDescription>未命中规则时由它判断，规则任务受阻时由它协助跟进。</FrameDescription>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <RulePreview rules={rules} agents={agents} assistantId={assistant.enabled ? assistant.agentId : undefined} />
          {dirty && <Button type="button" variant="ghost" disabled={pending} onClick={() => onChange(assistant)}>重置</Button>}
          <Button type="button" disabled={pending || !dirty || !!error} onClick={onSave}>
            {saving && <Spinner data-icon="inline-start" />}保存设置
          </Button>
        </div>
      </FrameHeader>
      <FramePanel className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <section aria-labelledby="assistant-on-label" className="flex min-w-0 flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <Label id="assistant-on-label" htmlFor="assistant-enabled">启用超级助理</Label>
            <Switch id="assistant-enabled" checked={draft.enabled} disabled={pending}
              onCheckedChange={enabled => onChange({ ...draft, enabled })} />
          </div>
          <AgentChoice id="super-agent" label="选择超级助理" agents={available} value={draft.agentId}
            change={agentId => onChange({ ...draft, agentId })} disabled={pending} />
          {draft.agentId && !agents.some(agent => agent.id === draft.agentId) &&
            <Button type="button" variant="outline" size="sm" disabled={pending}
              onClick={() => onChange({ ...draft, agentId: '', enabled: false })}>解除失效绑定</Button>}
          <p className="text-xs text-muted-foreground">启用后，它可以忽略消息、自行处理、委派协作助手或请你决定。你的回复会交给助手继续处理。</p>
          <p className="text-xs text-muted-foreground">保存后只对新事项生效。处理外部消息还需开启页面上方的自动处理。</p>
        </section>
        <Field>
          <FieldLabel htmlFor="assistant-principles">处理原则</FieldLabel>
          <Textarea id="assistant-principles" className="min-h-40" value={draft.principles} maxLength={4000} disabled={pending}
            placeholder="忽略例行通知。客户明确投诉时，请工单助手调查原因并起草回复。如果涉及赔偿或对外承诺，列出方案让我决定。"
            onChange={event => onChange({ ...draft, principles: event.target.value })} />
          <FieldDescription>说明什么值得跟进、交给谁，以及什么时候必须问你。已填写 {draft.principles.length} / 4000 字</FieldDescription>
        </Field>
      </FramePanel>
      <FramePanel className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-1">
            <h3 className="text-sm font-medium">可委派的助手</h3>
            <p className="text-xs text-muted-foreground">{delegates.length ? '仅能委派给下面的助手，按擅长事项选择。' : '尚未授权协作助手。超级助理仍可自行处理或请你决定。'}</p>
          </div>
          <Button type="button" variant="outline" size="sm" disabled={pending || !first || !draft.agentId || delegates.length >= 30}
            onClick={() => first && onChange({ ...draft, delegates: [...delegates, { agentId: first.id, capability: '' }] })}>
            <Plus data-icon="inline-start" aria-hidden />添加助手
          </Button>
        </div>
        {!first && draft.agentId && !delegates.length && <p className="text-xs text-muted-foreground">在助手管理中启用另一位自己的助手后，即可添加协作助手。</p>}
        {delegates.map((delegate, index) => <div key={index} className="flex min-w-0 items-start gap-2">
          <div className="grid min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <AgentChoice id={`delegate-${index}`} label={`协作助手 ${index + 1}`} value={delegate.agentId} disabled={pending}
              agents={agents.filter(agent => agent.id !== draft.agentId && !delegates.some((d, i) => i !== index && d.agentId === agent.id))}
              change={agentId => update(index, { agentId, capability: '' })} />
            <Field>
              <FieldLabel htmlFor={`capability-${index}`}>擅长事项 {index + 1}<RequiredMark /></FieldLabel>
              <Textarea id={`capability-${index}`} value={delegate.capability} maxLength={300} disabled={pending}
                placeholder="例如，排查网络故障，给出修复建议" onChange={event => update(index, { capability: event.target.value })} />
            </Field>
          </div>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`移除协作助手 ${index + 1}`} disabled={pending}
            onClick={() => onChange({ ...draft, delegates: delegates.filter((_, i) => index !== i) })}><X aria-hidden /></Button>
        </div>)}
        {error && <FieldError>{error}</FieldError>}
      </FramePanel>
    </Frame>
    {legacyRules.length > 0 && <Frame spacing="sm">
      <FrameHeader>
        <FrameTitle role="heading" aria-level={2}>旧规则 · 已停用</FrameTitle>
        <FrameDescription>可将旧语义规则加入处理原则后核对。此操作不会自动授权助手或启用超级助理。</FrameDescription>
      </FrameHeader>
      {legacyRules.map((rule, index) => <FramePanel key={rule.id ?? index} className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1 break-all">
          <span className="font-medium">{rule.name}</span>
          <p className="whitespace-pre-wrap text-muted-foreground">{legacyPrinciple(rule, agents)}</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={pending}
          onClick={() => onAppend(legacyPrinciple(rule, agents))}>加入原则</Button>
      </FramePanel>)}
    </Frame>}
  </div>
}
