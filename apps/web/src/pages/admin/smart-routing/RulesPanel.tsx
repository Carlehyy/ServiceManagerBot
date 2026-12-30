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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { AssistantSettings, SmartRoutingAgent, SmartRoutingKey, SmartRoutingRule } from './smartRoutingApi'
import { coverageWarning, MAX_RULES, agentNameOf, attentionLabel, conditionParts, describeConditions, emptyRuleDraft, moveRule, type RuleDraft } from './smartRoutingFlow'
import { StrategyPlan } from './StrategyPlan'
import { DescribeRule } from './DescribeRule'
import { RulePreview } from './RulePreview'
import { RuleDialog } from './RuleDialog'

/** 规则列表：顺序即优先级；改动先留在草稿里，点保存才写回服务端。 */
export function RulesPanel({ unsavedPolicy,projects,rules, channels = [], initialSource = '', agents, assistant, onPrinciple, dirty, pending, onChange, onSave, onReset }: {
  unsavedPolicy?:boolean
  projects?:{id:string;name:string}[]
  channels?: readonly SmartRoutingKey[]
  initialSource?: string
  rules: readonly SmartRoutingRule[]
  agents: readonly SmartRoutingAgent[]
  assistant?: AssistantSettings
  onPrinciple?: (text: string) => void
  dirty: boolean
  pending: boolean
  onChange: (next: SmartRoutingRule[]) => void
  onSave: (rules?:SmartRoutingRule[]) => void
  onReset: () => void
}) {
  const [planning,setPlanning]=useState(false)
  const [describing, setDescribing] = useState(false)
  const [editing, setEditing] = useState<{ index: number; draft: RuleDraft; note?: string } | null>(null)
  const [deleting, setDeleting] = useState<number | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const [source, setSource] = useState(initialSource)
  const sources = channels.map(c=>c.id)
  const channelsFor=(id:string)=>channels.find(c=>c.id===id)?.name
  const selected=channels.find(c=>c.id===source)
  // Keep original indexes for edit, delete and first-match precedence, including cross-source rules.
  const visible = rules.map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => !source || !rule.channelId || rule.channelId === source)
  const hasChannel = channels.some(channel => !channel.expired)
  const canCreate = hasChannel && rules.length < MAX_RULES

  const openEditor = (index: number | null, element: HTMLElement) => {
    trigger.current = element
    if (index !== null) return setEditing({ index, draft: { ...rules[index]! } })
    const available = channels.filter(channel => !channel.expired)
    setEditing({ index: -1, draft: {
      ...emptyRuleDraft(agents.length === 1 ? agents[0]!.id : ''),
      channelId: source || (available.length === 1 ? available[0]?.id : undefined),
      source: selected?.sample?.source ?? '',
      eventType: selected?.sample?.type ?? '',
      ...(!agents.length ? { action: 'assistant' as const } : {}),
    } })
  }

  const submit = (next: RuleDraft,publish:boolean) => {
    if (!editing) return
    if (source && next.channelId !== source) setSource('')
    const updated = editing.index < 0 ? [...rules, next] : rules.map((item, index) => (index === editing.index ? next : item))
    if (publish) onSave(updated)
    else onChange(updated)
    setEditing(null)
  }

  return <>
    <Frame spacing="sm">
      <FrameHeader className="gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          <IconTile variant="frame" size="sm" aria-hidden><ListChecks /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <FrameTitle role="heading" aria-level={2}>分派顺序</FrameTitle>
            <FrameDescription>每条消息使用首条匹配规则。通用规则放在最后。</FrameDescription>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {sources.length > 0 && <Select value={source || '*'} onValueChange={value => setSource(value === '*' ? '' : value)}>
            <SelectTrigger aria-label="按通道查看规则" className="max-w-full sm:max-w-56">
              <SelectValue>{selected?.name || '全部通道'}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="*">全部通道</SelectItem>
              {sources.map(value => <SelectItem value={value} key={value}>
                <span className="break-all">{channelsFor(value)}</span>
              </SelectItem>)}
            </SelectContent>
          </Select>}
          {(rules.length > 0 || assistant?.enabled) && <RulePreview channels={channels} channel={source} key={source} initialSource={selected?.sample?.source??""} rules={rules} agents={agents} assistant={assistant} />}
          <Button type="button" variant={canCreate || dirty ? 'outline' : 'default'} disabled={dirty || pending || unsavedPolicy} onClick={()=>setPlanning(true)}>
            <WandSparkles data-icon="inline-start" aria-hidden />生成处理方案
          </Button>
          <Button type="button" variant="outline" disabled={!canCreate || pending || !agents.length}
            onClick={event => { trigger.current = event.currentTarget; setDescribing(true) }}>
            描述需求（单条）
          </Button>
          {visible.length > 0 && <Button type="button" variant={dirty ? 'outline' : 'default'} disabled={!canCreate || pending}
            onClick={event => openEditor(null, event.currentTarget)}>
            <Plus data-icon="inline-start" aria-hidden />新建规则
          </Button>}
          {dirty && <>
            <Button type="button" variant="ghost" disabled={pending} onClick={onReset}>撤销改动</Button>
            <Button type="button" disabled={pending} onClick={()=>onSave()}>
              {pending && <Spinner data-icon="inline-start" />}保存规则
            </Button>
          </>}
        </div>
      </FrameHeader>
      <FramePanel className="p-0">
        {source && <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
          <span className="text-xs text-muted-foreground">显示 {visible.length} 条相关规则，包含不限通道的规则。查看全部后可调整顺序。</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSource('')}>查看全部</Button>
        </div>}
        {visible.length === 0
          ? <EmptyState icon={<Waypoints />} title={source ? '该通道还没有规则' : '还没有规则'}
            desc={rules.length >= MAX_RULES ? '规则已达上限，请查看全部并整理现有规则。'
              : !hasChannel ? (agents.length || assistant?.enabled
                ? '接入工单、告警等来源后，可用规则指定处理方式。'
                : '请先接入事件通道。分派给电脑助手前，先到助手管理启用一个助手。')
              : assistant?.enabled ? '启用自动处理后，未匹配的消息交给超级助理判断。'
              : '选定通道和消息后，可交给助手、请超级助理判断或仅归档。'}
            action={canCreate ? <Button type="button" disabled={pending} onClick={event => openEditor(null, event.currentTarget)}>
              <Plus data-icon="inline-start" aria-hidden />新建第一条规则
            </Button> : !hasChannel ? <Button asChild variant="outline"><a href="/smart-routing#channels">接入通道</a></Button> : undefined} />
          : <div className="@container min-w-0">
            <Table className="@max-[52rem]:block">
              <TableHeader className="@max-[52rem]:sr-only">
                <TableRow>
                  <TableHead>顺序</TableHead>
                  <TableHead>信息来源</TableHead>
                  <TableHead>规则与条件</TableHead>
                  <TableHead>交给谁</TableHead>
                  <TableHead>提醒方式</TableHead>
                  <TableHead>启用</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="@max-[52rem]:block">
                {visible.map(({ rule, index }) => <TableRow className="@max-[52rem]:grid @max-[52rem]:grid-cols-[auto_minmax(0,1fr)] @max-[52rem]:items-center" key={rule.id ?? `draft-${index}`}>
                  <TableCell className="@max-[52rem]:col-span-2">
                    <div className="flex items-center gap-1">
                      <Badge variant="outline" radius="full" className="tabular-nums" aria-label={`第 ${index + 1} 条`}>{index + 1}</Badge>
                      <Button type="button" variant="ghost" size="icon-xs" aria-label={`上移规则：${rule.name}`} disabled={pending || index === 0 || !!source}
                        onClick={() => onChange(moveRule(rules, index, -1))}><ChevronUp aria-hidden /></Button>
                      <Button type="button" variant="ghost" size="icon-xs" aria-label={`下移规则：${rule.name}`} disabled={pending || index === rules.length - 1 || !!source}
                        onClick={() => onChange(moveRule(rules, index, 1))}><ChevronDown aria-hidden /></Button>
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-normal @max-[52rem]:col-span-2 @min-[52rem]:w-44">
                    <div className="flex min-w-0 flex-col gap-1">
                      <span className="break-all font-medium">{rule.channelId?channelsFor(rule.channelId)||'通道已撤销':'全部通道'}</span>
                      {rule.source && <span className="break-all text-xs text-muted-foreground">
                        来源 · {rule.source}
                      </span>}
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-normal @max-[52rem]:col-span-2 @min-[52rem]:min-w-52">
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <span className="font-medium break-all">{rule.name}</span>
                      {coverageWarning(rules, index) && <span className="wrap-anywhere text-xs">{coverageWarning(rules, index)}</span>}
                      {rule.startsAt && <span className="text-xs text-muted-foreground">{new Date(rule.startsAt).toLocaleString()} 起</span>}
                      {rule.instruction && <span className="line-clamp-2 max-w-md text-xs break-all text-muted-foreground">{rule.instruction}</span>}
                      <div className="flex flex-wrap items-center gap-1.5" aria-label={describeConditions(rule)}>
                        {!rule.source && !rule.eventType && !rule.eventTypes?.length && !rule.keyword && <Badge variant="outline">全部消息</Badge>}
                        {rule.eventTypes?.join('、')}{conditionParts({ ...rule, source: '' }).map(part => <Badge key={part} variant="outline" className="max-w-full"><span className="truncate" title={part}>{part}</span></Badge>)}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-normal @max-[52rem]:col-span-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <IconTile variant="outline" size="xs" aria-hidden><Bot /></IconTile>
                      <span className="text-sm break-words">{rule.action==='archive'?'仅归档':(rule.action==='assistant'?'超级助理':agentNameOf(agents,rule.agentId))+' · '+(rule.goal==='draft'?'草稿':'跟进')+' · '+(rule.projectId?(projects?.find(p=>p.id===rule.projectId)?.name??'项目不可写'):'事件收件箱')}</span>
                    </div>
                  </TableCell>
                  <TableCell className="@max-[52rem]:col-span-2">
                    <Badge variant="outline">
                      {rule.attention !== 'silent' ? <BellRing aria-hidden /> : <BellOff aria-hidden />}
                      {rule.useDefaultReminder ? '默认 · ' + attentionLabel(assistant?.reminder ?? 'first') : attentionLabel(rule.attention)}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="@min-[52rem]:hidden">启用</span>
                      <Switch checked={rule.enabled} disabled={pending} aria-label={`启用规则：${rule.name}`}
                        onCheckedChange={checked => onChange(rules.map((item, position) => position === index ? { ...item, enabled: checked } : item))} />
                    </div>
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
      {dirty ? '草稿尚未生效，请点击「保存规则」。' : `全部规则中已启用 ${rules.filter(rule => rule.enabled).length} 条，最多可建 ${MAX_RULES} 条。`}
    </p>
    {planning && <StrategyPlan channelId={source} onClose={()=>setPlanning(false)}/>}
    {describing && <DescribeRule agents={agents} onPrinciple={onPrinciple} onClose={() => setDescribing(false)}
      onReview={({ rule, note }) => { setDescribing(false); setEditing({ index: -1, draft: rule, note }) }} />}
    <RuleDialog position={editing?.index} rules={rules} assistant={assistant} dirty={dirty} projects={projects} channels={channels} open={editing !== null} draft={editing?.draft ?? null} agents={agents}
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
