import { useEffect, useState } from 'react'
import { DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import type { SmartRoutingAgent, SmartRoutingAttentionPolicy } from './smartRoutingApi'
import { emptyRuleDraft, ruleDraftError, type RuleDraft } from './smartRoutingFlow'

/** 规则编辑弹窗：只收结构化条件，不让用户写自然语言规则，命中与否才能在执行记录里解释。 */
export function RuleDialog({ open, draft, agents, returnFocusTo, onOpenChange, onSubmit }: {
  open: boolean
  /** null 表示新建；打开时用它初始化表单。 */
  draft: RuleDraft | null
  agents: readonly SmartRoutingAgent[]
  returnFocusTo: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onSubmit: (draft: RuleDraft) => void
}) {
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
    <DialogContent returnFocusTo={returnFocusTo} className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg">
      <DialogHeader className="shrink-0">
        <DialogTitle>{draft ? '编辑规则' : '新建规则'}</DialogTitle>
        <DialogDescription>按顺序匹配，第一条命中的规则把事件交给它的助手。</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        <Field data-invalid={Boolean(error) && !form.name.trim()}>
          <FieldLabel htmlFor="rule-name">规则名称<RequiredMark /></FieldLabel>
          <Input id="rule-name" value={form.name} maxLength={64} autoComplete="off"
            placeholder="例如：新工单先让助手看一眼" onChange={event => setForm({ ...form, name: event.target.value })} />
          <FieldDescription>只给你自己看，执行记录里会显示它。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-source">来源</FieldLabel>
          <Input id="rule-source" value={form.source} maxLength={64} autoComplete="off" spellCheck={false}
            placeholder="例如：tickets" onChange={event => setForm({ ...form, source: event.target.value })} />
          <FieldDescription>事件的 source 字段；留空表示不限来源。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-type">类型</FieldLabel>
          <Input id="rule-type" value={form.eventType} maxLength={100} autoComplete="off" spellCheck={false}
            placeholder="例如：created" onChange={event => setForm({ ...form, eventType: event.target.value })} />
          <FieldDescription>事件的 type 字段；留空表示不限类型。</FieldDescription>
        </Field>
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
          <FieldDescription>只能选你名下已启用的助手。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="rule-attention">完成后怎么办</FieldLabel>
          <Select value={form.attention} onValueChange={value => setForm({ ...form, attention: value as SmartRoutingAttentionPolicy })}>
            <SelectTrigger id="rule-attention" aria-label="完成后怎么办"><SelectValue /></SelectTrigger>
            <SelectContent position="popper"><SelectGroup>
              <SelectItem value="needed">需要我处理时才提醒</SelectItem>
              <SelectItem value="silent">只留记录，不提醒</SelectItem>
            </SelectGroup></SelectContent>
          </Select>
          <FieldDescription>助手顺利完成时两种都不打扰你；只有它需要你决定或运行失败时，第一种才会生成待办。</FieldDescription>
        </Field>
        <div className="flex items-center gap-2">
          <Switch id="rule-enabled" checked={form.enabled} onCheckedChange={checked => setForm({ ...form, enabled: checked })} />
          <Label htmlFor="rule-enabled" className="text-sm">启用这条规则</Label>
        </div>
        {error && <FieldError>{error}</FieldError>}
      </div>
      <DialogFooter className="shrink-0">
        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" onClick={submit}>确定</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
