import { useRef, useState } from 'react'
import { BellOff, BellRing, Bot, ChevronDown, ChevronUp, ListChecks, Pencil, Plus, Trash2, WandSparkles, Waypoints } from 'lucide-react'
import { AlertDialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { SmartRoutingAgent, SmartRoutingRule } from './smartRoutingApi'
import { MAX_RULES, agentNameOf, attentionLabel, conditionParts, describeConditions, emptyRuleDraft, moveRule, type RuleDraft } from './smartRoutingFlow'
import { DescribeRule } from './DescribeRule'
import { RulePreview } from './RulePreview'
import { RuleDialog } from './RuleDialog'

/** 规则列表：顺序即优先级；改动先留在草稿里，点保存才写回服务端。 */
export function RulesPanel({ rules, agents, assistantId, onPrinciple, dirty, pending, onChange, onSave, onReset }: {
  rules: readonly SmartRoutingRule[]
  agents: readonly SmartRoutingAgent[]
  assistantId?: string
  onPrinciple?: (text: string) => void
  dirty: boolean
  pending: boolean
  onChange: (next: SmartRoutingRule[]) => void
  onSave: () => void
  onReset: () => void
}) {
  const [describing, setDescribing] = useState(false)
  const [editing, setEditing] = useState<{ index: number; draft: RuleDraft; note?: string } | null>(null)
  const [deleting, setDeleting] = useState<number | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const canCreate = agents.length > 0 && rules.length < MAX_RULES

  const openEditor = (index: number | null, element: HTMLElement) => {
    trigger.current = element
    setEditing(index === null ? { index: -1, draft: emptyRuleDraft(agents[0]?.id ?? '') } : { index, draft: { ...rules[index]! } })
  }

  const submit = (next: RuleDraft) => {
    if (!editing) return
    onChange(editing.index < 0 ? [...rules, next] : rules.map((item, index) => index === editing.index ? next : item))
    setEditing(null)
  }

  return <>
    <Frame spacing="sm">
      <FrameHeader className="gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          <IconTile variant="frame" size="sm" aria-hidden><ListChecks /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-h-8 items-center"><FrameTitle role="heading" aria-level={2}>规则</FrameTitle></div>
            <FrameDescription>按顺序匹配第一条启用的规则，未命中时由已启用的超级助理判断。</FrameDescription>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(rules.length > 0 || assistantId) && <RulePreview rules={rules} agents={agents} assistantId={assistantId} />}
          <Button type="button" variant="outline" disabled={!canCreate || pending}
            onClick={event => { trigger.current = event.currentTarget; setDescribing(true) }}>
            <WandSparkles data-icon="inline-start" aria-hidden />描述需求
          </Button>
          <Button type="button" variant={dirty || !rules.length ? 'outline' : 'default'} disabled={!canCreate || pending}
            onClick={event => openEditor(null, event.currentTarget)}>
            <Plus data-icon="inline-start" aria-hidden />新建规则
          </Button>
          {dirty && <>
            <Button type="button" variant="ghost" disabled={pending} onClick={onReset}>撤销改动</Button>
            <Button type="button" disabled={pending} onClick={onSave}>
              {pending && <Spinner data-icon="inline-start" />}保存规则
            </Button>
          </>}
        </div>
      </FrameHeader>
      <FramePanel className="p-0">
        {rules.length === 0
          ? <EmptyState icon={<Waypoints />} title="还没有规则"
            desc={agents.length ? '建一条规则，外部事件就会按它交给你的助手处理。' : '先到助手管理启用一个助手，再回来建规则。'}
            action={agents.length ? <Button type="button" disabled={pending} onClick={event => openEditor(null, event.currentTarget)}>
              <Plus data-icon="inline-start" aria-hidden />新建第一条规则
            </Button> : undefined} />
          : <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>顺序</TableHead>
                  <TableHead>规则与条件</TableHead>
                  <TableHead>助手</TableHead>
                  <TableHead>提醒方式</TableHead>
                  <TableHead>启用</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rules.map((rule, index) => <TableRow key={rule.id ?? `draft-${index}`}>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <Badge variant="outline" radius="full" className="tabular-nums" aria-label={`第 ${index + 1} 条`}>{index + 1}</Badge>
                      <Button type="button" variant="ghost" size="icon-xs" aria-label={`上移规则：${rule.name}`} disabled={pending || index === 0}
                        onClick={() => onChange(moveRule(rules, index, -1))}><ChevronUp aria-hidden /></Button>
                      <Button type="button" variant="ghost" size="icon-xs" aria-label={`下移规则：${rule.name}`} disabled={pending || index === rules.length - 1}
                        onClick={() => onChange(moveRule(rules, index, 1))}><ChevronDown aria-hidden /></Button>
                    </div>
                  </TableCell>
                  <TableCell className="min-w-64 whitespace-normal">
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <span className="font-medium break-words">{rule.name}</span>
                      {rule.instruction && <span className="line-clamp-2 max-w-md text-xs break-all text-muted-foreground">{rule.instruction}</span>}
                      <div className="flex flex-wrap items-center gap-1.5" aria-label={describeConditions(rule)}>
                        {conditionParts(rule).map(part => <Badge key={part} variant="outline">{part}</Badge>)}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <div className="flex min-w-0 items-center gap-2">
                      <IconTile variant="outline" size="xs" aria-hidden><Bot /></IconTile>
                      <span className="text-sm break-words">{agentNameOf(agents, rule.agentId)}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">
                      {rule.attention === 'needed' ? <BellRing aria-hidden /> : <BellOff aria-hidden />}
                      {attentionLabel(rule.attention)}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Switch checked={rule.enabled} disabled={pending} aria-label={`启用规则：${rule.name}`}
                      onCheckedChange={checked => onChange(rules.map((item, position) => position === index ? { ...item, enabled: checked } : item))} />
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button type="button" variant="ghost" size="sm" disabled={pending} aria-label={`编辑规则：${rule.name}`}
                        onClick={event => openEditor(index, event.currentTarget)}><Pencil data-icon="inline-start" aria-hidden />编辑</Button>
                      <Button type="button" variant="ghost" size="sm" disabled={pending} aria-label={`删除规则：${rule.name}`}
                        onClick={() => setDeleting(index)}><Trash2 data-icon="inline-start" aria-hidden />删除</Button>
                    </div>
                  </TableCell>
                </TableRow>)}
              </TableBody>
            </Table>
          </div>}
      </FramePanel>
    </Frame>
    <p className="text-xs text-muted-foreground">
      最多 {MAX_RULES} 条规则；改完点「保存规则」才会生效，停用的规则不会接手任何事件。
    </p>
    {describing && <DescribeRule agents={agents} onPrinciple={onPrinciple} onClose={() => setDescribing(false)}
      onReview={({ rule, note }) => { setDescribing(false); setEditing({ index: -1, draft: rule, note }) }} />}
    <RuleDialog open={editing !== null} draft={editing?.draft ?? null} agents={agents}
      note={editing?.note}
      returnFocusTo={() => trigger.current} onOpenChange={open => { if (!open) setEditing(null) }} onSubmit={submit} />
    <AlertDialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>删除这条规则？</AlertDialogTitle>
          <AlertDialogDescription>删除后保存就不会再接手事件；已经处理过的执行记录不受影响。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => {
            if (deleting !== null) onChange(rules.filter((_item, index) => index !== deleting))
            setDeleting(null)
          }}>删除</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
