import { useEffect, useState } from 'react'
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
export function RuleDialog({ open, channels = [], draft, agents, note, returnFocusTo, onOpenChange, onSubmit }: {
  channels?: readonly SmartRoutingKey[]
  open: boolean
  note?: string
  draft: RuleDraft | null
  agents: readonly SmartRoutingAgent[]
  returnFocusTo: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onSubmit: (draft: RuleDraft) => void
}) {
  const observed = channels.flatMap(key => (key.sources ?? []).map(source => ({ source, key })))
  const [form, setForm] = useState<RuleDraft>(() => draft ?? emptyRuleDraft(agents[0]?.id ?? ''))
  const [error, setError] = useState('')

  // 每次打开都用最新的草稿重置表单，关闭时清掉上次的错误。
  useEffect(() => {
    if (!open) { setError(''); return }
    setForm(draft ?? emptyRuleDraft(agents[0]?.id ?? ''))
    setError('')
  }, [open, draft, agents])

  const submit = () => {
    const problem = ruleDraftError(form)
    setError(problem ?? '')
    if (problem) return
    onSubmit({ ...form, name: form.name.trim(), source: form.source.trim(), eventType: form.eventType.trim(), keyword: form.keyword.trim() })
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent returnFocusTo={returnFocusTo} className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader className="shrink-0">
        <DialogTitle>{note !== undefined ? '核对草稿' : draft?.id ? '编辑规则' : '新建规则'}</DialogTitle>
        <DialogDescription>来源、类型或关键词至少填一项，所有已填条件都满足时才匹配。</DialogDescription>
      </DialogHeader>
      <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
        {note && <p className="text-sm break-all text-muted-foreground">{note}</p>}
        <Field data-invalid={Boolean(error) && !form.name.trim()}>
          <FieldLabel htmlFor="rule-name">规则名称<RequiredMark /></FieldLabel>
          <Input id="rule-name" value={form.name} maxLength={64} autoComplete="off"
            placeholder="例如：新工单先让助手看一眼" onChange={event => setForm({ ...form, name: event.target.value })} />
        </Field>
        {observed.length > 0 && <Field>
          <FieldLabel htmlFor="rule-channel">从通道选择来源</FieldLabel>
          <Select value="" onValueChange={value => {
            const selected = observed[Number(value)]
            if (selected) setForm(current => ({ ...current, source: selected.source }))
          }}>
            <SelectTrigger id="rule-channel" className="w-full"><SelectValue placeholder="选择近期收到的来源，或在下方填写" /></SelectTrigger>
            <SelectContent>
              {observed.map(({ key, source }, index) => <SelectItem key={key.id + source} value={String(index)}>
                <span className="break-all">{key.name} · {source}{key.active ? '' : '（已停收）'}</span>
              </SelectItem>)}
            </SelectContent>
          </Select>
        </Field>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="rule-source">来源</FieldLabel>
            <Input id="rule-source" value={form.source} maxLength={64} autoComplete="off" spellCheck={false}
              placeholder="例如：tickets" onChange={event => setForm({ ...form, source: event.target.value })} />
            <FieldDescription>匹配所有通道的相同来源，留空不限。</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="rule-type">类型</FieldLabel>
            <Input id="rule-type" value={form.eventType} maxLength={100} autoComplete="off" spellCheck={false}
              placeholder="例如：created" onChange={event => setForm({ ...form, eventType: event.target.value })} />
            <FieldDescription>对应 type，留空不限。</FieldDescription>
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor="rule-keyword">关键词</FieldLabel>
          <Input id="rule-keyword" value={form.keyword} maxLength={100} autoComplete="off"
            placeholder="例如：无法登录" onChange={event => setForm({ ...form, keyword: event.target.value })} />
          <FieldDescription>标题、摘要或正文里包含它就算命中，不区分大小写。</FieldDescription>
        </Field>
        <Field data-invalid={!form.agentId}>
          <FieldLabel htmlFor="rule-agent">交给哪个助手<RequiredMark /></FieldLabel>
          {agents.length
            ? <Select value={form.agentId} onValueChange={value => setForm({ ...form, agentId: value })}>
              <SelectTrigger id="rule-agent" aria-label="交给哪个助手"><SelectValue placeholder="选择一个助手" /></SelectTrigger>
              <SelectContent position="popper"><SelectGroup>
                {agents.map(agent => <SelectItem key={agent.id} value={agent.id}>{agent.name}{agent.online ? '' : '（电脑未连接）'}</SelectItem>)}
              </SelectGroup></SelectContent>
            </Select>
            : <p className="text-xs text-muted-foreground">还没有已启用的助手，请先到助手管理启用一个。</p>}
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-instruction">处理要求</FieldLabel>
          <Textarea id="rule-instruction" value={form.instruction ?? ''} maxLength={1000}
            placeholder="分析工单并拟好回复。需要对客户作出承诺时，先给我几个方案。"
            onChange={event => setForm({ ...form, instruction: event.target.value })} />
          <FieldDescription>写清助手要做什么、何时复查，以及哪些情况需要你决定。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-completion">完成条件</FieldLabel>
          <Textarea id="rule-completion" value={form.completion ?? ''} maxLength={300}
            placeholder="给出原因、处理建议和一份回复草稿"
            onChange={event => setForm({ ...form, completion: event.target.value })} />
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-attention">提醒方式</FieldLabel>
          <Select value={form.attention} onValueChange={value => setForm({ ...form, attention: value as SmartRoutingAttentionPolicy })}>
            <SelectTrigger id="rule-attention" aria-label="提醒方式"><SelectValue /></SelectTrigger>
            <SelectContent position="popper"><SelectGroup>
              <SelectItem value="needed">需要我处理时才提醒</SelectItem>
              <SelectItem value="silent">只留记录，不提醒</SelectItem>
            </SelectGroup></SelectContent>
          </Select>
          <FieldDescription>{form.attention === 'silent'
            ? '即使助手受阻也不会生成待办，进展仍可在事件总览查看。'
            : '正常完成不提醒，需要你决定或处理受阻时生成待办。'}</FieldDescription>
        </Field>
        <div className="flex items-center gap-2">
          <Switch id="rule-enabled" checked={form.enabled} onCheckedChange={checked => setForm({ ...form, enabled: checked })} />
          <Label htmlFor="rule-enabled" className="text-sm">启用这条规则</Label>
        </div>
        {error && <FieldError>{error}</FieldError>}
      </div>
      <DialogFooter className="shrink-0">
        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" onClick={submit}>加入草稿</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
