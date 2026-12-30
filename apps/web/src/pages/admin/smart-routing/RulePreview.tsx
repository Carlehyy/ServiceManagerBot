import {api} from '@/lib/api'
import { Select,SelectTrigger,SelectContent,SelectItem,SelectValue } from '@/components/ui/select'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, FlaskConical } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { Spinner } from '@/components/spinner'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { smartRoutingErrorMessage, testRoutingSample, type AssistantSettings, type RoutingPreview, type SmartRoutingAgent, type SmartRoutingRule } from './smartRoutingApi'
import { agentNameOf, assistantError, attentionLabel, describeConditions, previewTrace,previewRule,ruleSamples } from './smartRoutingFlow'

const examples = [
  { label: '费用减免', source: 'tickets', type: 'update', title: '客户申请减免服务费', body: '华东园区上周两次断网，客户要求减免本月 20% 的服务费，希望今天答复。故障责任还在核实。' },
  { label: '巡检正常', source: 'ops', type: 'notice', title: '夜间巡检完成', body: '12 个站点全部通过，未发现异常，无需回复。' },
  { label: '交付延期', source: 'delivery', type: 'update', title: '备件未到，交付有延迟', body: '备件预计周五到，原定周四交付。客户询问能否先交付 10 台，剩余 2 台下周补齐，请今天确认。' },
]

type Props = {
  target?: SmartRoutingRule
  channels?:readonly import('./smartRoutingApi').SmartRoutingKey[]
  initialType?: string
  channel?:string
  initialSource?: string; assistant?: AssistantSettings; rules: readonly SmartRoutingRule[]; agents: readonly SmartRoutingAgent[]
}

export function Simulation({ target,channels=[],channel,rules, agents, assistant, initialSource, initialType, prefix, disabled, focus }: Props & {
  prefix: string; disabled?: boolean; focus?: boolean
}) {
  const [selected, setSelected] = useState(channel ?? '')
  const received = channels.find(c => c.id === channel)?.sample
  const example = received ?? (target ? {...ruleSamples(target)[0]!,thread_id:undefined} : undefined)
  const initial = example && (!initialType || initialType === example.type) &&
    (target || !initialSource || initialSource === example.source) ? example : undefined
  const [thread, setThread] = useState(initial?.thread_id ?? '')
  const [destination, setDestination] = useState('')
  const [summary, setSummary] = useState(initial?.summary ?? '')
  const [sample, setSample] = useState(
    initial
      ? { source: initial.source, type: initial.type, title: initial.title, body: initial.body ?? '' }
      : initialSource !== undefined || initialType !== undefined
        ? { source: initialSource || 'tickets', type: initialType || 'created', title: '客户反馈无法登录', body: '' }
        : examples[0]!,
  )
  const [result, setResult] = useState<RoutingPreview | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const section = useRef<HTMLElement>(null)
  const output = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focus) section.current?.scrollIntoView({ block: 'nearest' })
  }, [focus])
  useEffect(() => {
    if (result || error) output.current?.scrollIntoView({ block: 'nearest' })
  }, [result, error])
  useEffect(() => {
    setPending(false)
    setError('')
    setResult(null)
    return () => request.current?.abort()
  }, [assistant, rules, sample,summary,selected,thread])
  const { source, type, title, body } = sample
  const complete = source.trim() && type.trim() && title.trim()
  const validId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/
  const valid = validId.test(source.trim()) && validId.test(type.trim())
  const match = previewRule(rules, source, type, title, body,summary,selected)
  const trace=previewTrace(rules,source,type,title,body,summary,selected)
  const invalid = assistant && assistantError(assistant)
  useEffect(() => {
    setDestination('')
    if (!complete || !valid || !selected) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const out = await api<{ task?: string; enabled: boolean; at: number; revision: string; available: boolean; mode: string }>(
          'POST',
          '/api/admin/smart-routing/preview',
          {
            channelId: selected,
            source: source.trim(),
            type: type.trim(),
            title,
            body,
            summary,
            rules,
            assistant,
            thread_id: thread.trim() || undefined,
            explainOnly: true,
          },
          { signal: controller.signal },
        )
        if (!controller.signal.aborted)
          setDestination(
            [
              out.task,
              !out.enabled ? '总开关已关闭' : '',
              !out.available && ['direct', 'assistant'].includes(out.mode) ? '当前助手不可用' : '',
              new Date(out.at).toLocaleTimeString() + ' · 已发布版本 ' + out.revision.slice(0, 8),
            ]
              .filter(Boolean)
              .join(' · '),
          )
      } catch {
        if (!controller.signal.aborted) setDestination('暂时无法核对任务去向，请检查通道和样例。')
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [selected, source, type, title, body, summary, rules, assistant, thread, complete, valid])
  async function test() {
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    setResult(null)
    try {
      const response = await testRoutingSample(rules, { source: source.trim(), type:type.trim(),title,body,summary,channelId:selected||undefined }, controller.signal, assistant)
      if (!controller.signal.aborted) setResult(response)
    } catch (caught) {
      if (!controller.signal.aborted) setError(smartRoutingErrorMessage(caught, '模拟失败，请检查连接后重试'))
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }
  return (
    <section ref={section} aria-label="模拟测试" className="flex min-w-0 scroll-my-4 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-xs text-muted-foreground">样例消息</span>
        {examples.map(example => (
          <Button
            type="button"
            key={example.label}
            size="sm"
            variant="outline"
            onClick={() => {
              setSample(example)
              setSummary('')
              setThread('')
            }}
          >
            {example.label}
          </Button>
        ))}
      </div>
      <div className="grid min-w-0 grid-cols-2 gap-3">
        {channels.length > 0 && (
          <Field>
            <FieldLabel>事件通道</FieldLabel>
            <Select
              value={selected}
              onValueChange={id => {
                setSelected(id)
                const m = channels.find(c => c.id === id)?.sample
                setThread(m?.thread_id ?? '')
                if (m) {
                  setSample({ source: m.source, type: m.type, title: m.title, body: m.body ?? '' })
                  setSummary(m.summary ?? '')
                }
              }}
            >
              <SelectTrigger aria-label="事件通道">
                <SelectValue placeholder="选择通道" />
              </SelectTrigger>
              <SelectContent>
                {channels.map(c => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
        <Field>
          <FieldLabel htmlFor={prefix + 'summary'}>摘要</FieldLabel>
          <Input id={prefix + 'summary'} value={summary} onChange={e => setSummary(e.target.value)} />
        </Field>
      </div>
      <Field>
        <FieldLabel htmlFor={prefix + 'title'}>标题</FieldLabel>
        <Input
          id={prefix + 'title'}
          required
          maxLength={160}
          value={title}
          onChange={e => setSample({ ...sample, title: e.target.value })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={prefix + 'body'}>正文</FieldLabel>
        <Textarea id={prefix + 'body'} maxLength={8000} value={body} onChange={e => setSample({ ...sample, body: e.target.value })} />
      </Field>
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button type="button" size="sm" variant="ghost" className="max-w-full">接入字段<span className="truncate">{source} / {type}</span><ChevronDown aria-hidden /></Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="grid min-w-0 gap-3 sm:grid-cols-3">
          <Field>
            <FieldLabel htmlFor={prefix + 'thread'}>业务编号</FieldLabel>
            <Input id={prefix + 'thread'} value={thread} maxLength={160} onChange={e => setThread(e.target.value)} />
          </Field>
          <Field>
            <FieldLabel htmlFor={prefix + 'source'}>来源</FieldLabel>
            <Input
              id={prefix + 'source'}
              required
              value={source}
              maxLength={64}
              onChange={e => setSample({ ...sample, source: e.target.value })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={prefix + 'type'}>类型</FieldLabel>
            <Input
              id={prefix + 'type'}
              required
              value={type}
              maxLength={100}
              onChange={e => setSample({ ...sample, type: e.target.value })}
            />
          </Field>
        </CollapsibleContent>
      </Collapsible>
      <div ref={output} className="flex scroll-my-4 flex-col gap-2 break-all text-sm" role="status" aria-live="polite">
        {channels.find(c => c.id === selected && !c.active) && <p>此通道已暂停或失效，正式消息将被拒收。</p>}
        {destination && <p>{destination}</p>}
        {trace.steps.map((s, i) => (
          <p className="text-xs text-muted-foreground" key={i}>
            {i + 1} · {s.name} · {s.reason}
          </p>
        ))}
        {!complete ? (
          '请填全来源、类型和标题'
        ) : !valid ? (
          <FieldError>来源和类型请用系统标识，如 tickets 和 update</FieldError>
        ) : match ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">规则优先</Badge>
              <span className="font-medium">
                命中第 {rules.indexOf(match) + 1} 条规则「{match.name}」
              </span>
            </div>
            <p>
              {describeConditions(match)} {match.action === 'archive' ? '仅归档，不创建任务' : match.publicTitle}
            </p>
            {match.action !== 'archive' && (
              <p>
                {match.action === 'assistant' ? '超级助理判断' : agentNameOf(agents, match.agentId)} ·{' '}
                {attentionLabel(match.useDefaultReminder ? assistant?.reminder ?? 'first' : match.attention)}
              </p>
            )}
            {match.instruction && <p>处理要求：{match.instruction}</p>}
            {match.completion && <p>完成条件：{match.completion}</p>}
          </>
        ) : null}
        {complete && valid && (!match || match.action === 'assistant') && (!assistant?.enabled ? (
          match ? '该规则需要先启用超级助理。' :
          initialSource !== undefined ? (
            '未命中规则，仅保留记录。可在「编辑策略」中开启助理。'
          ) : (
            '未命中规则。先打开助理开关即可模拟，无需保存。'
          )
        ) : invalid ? (
          <FieldError>{invalid}</FieldError>
        ) : (
          <>
            {assistant.agentId !== '@personal' && <p>电脑助手仅预览去向，不执行模拟。</p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{match ? '按本条要求判断' : '未命中规则'} · {agentNameOf(agents, assistant.agentId)}</span>
              <Button
                type="button"
                variant="outline"
                disabled={disabled || pending || assistant.agentId !== '@personal'}
                onClick={() => void test()}
              >
                {pending ? <Spinner data-icon="inline-start" /> : <FlaskConical data-icon="inline-start" aria-hidden />}
                {pending ? '判断中' : result ? '再次模拟' : error ? '重试模拟' : '开始模拟'}
              </Button>
            </div>
            {error && <FieldError>{error}</FieldError>}
            {result?.action && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={result.action === 'ask' ? 'warning-light' : 'success-light'}>
                    {result.action === 'ask' ? '需要你决定' : '当前无需决策'}
                  </Badge>
                  <span className="font-medium">
                    {result.action === 'delegate'
                      ? '交给' + result.agentName
                      : { handle: '助理自行处理', ignore: '仅留记录', ask: '可选方案' }[result.action]}
                  </span>
                </div>
                <p>{result.reason}</p>
                {result.instruction &&
                  (result.instruction.length <= 100 ? (
                    <p className="whitespace-pre-wrap text-muted-foreground">下一步：{result.instruction}</p>
                  ) : (
                    <Collapsible>
                      <CollapsibleTrigger asChild>
                        <Button type="button" size="sm" variant="ghost">
                          查看处理要求
                          <ChevronDown data-icon="inline-end" aria-hidden />
                        </Button>
                      </CollapsibleTrigger>
                      <CollapsibleContent className="whitespace-pre-wrap text-muted-foreground">
                        {result.instruction}
                      </CollapsibleContent>
                    </Collapsible>
                  ))}
                {result.options?.map((option, index) => (
                  <p key={index}>
                    {index + 1}. {option}
                  </p>
                ))}
              </>
            )}
          </>
        ))}
      </div>
    </section>
  )
}

export function RulePreview(props: Props) {
  return <Dialog>
    <DialogTrigger asChild><Button type="button" variant="outline"><FlaskConical aria-hidden data-icon="inline-start" />预览匹配</Button></DialogTrigger>
    <DialogContent className="max-h-[85dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>预览匹配</DialogTitle>
        <DialogDescription>按当前规则和策略草稿判断，忽略总开关。只做模拟，不执行任务。</DialogDescription>
      </DialogHeader>
      <Simulation {...props} prefix="sample-" />
    </DialogContent>
  </Dialog>
}

export function SampleCheck({target,channels,rules,assistant,agents}:Props & {target:SmartRoutingRule}){
  const channel=channels?.find(k=>k.id===target.channelId)
  const samples=ruleSamples(target)
  return <div className="flex flex-col gap-1 text-sm wrap-anywhere">
    {target.channelId && <p>{!channel?'通道已撤销':channel.expired?'通道已过期':!channel.active?'通道暂停中，保存不会恢复接收':channel.lastUsedAt?'正在接收 · 最近入站 '+new Date(channel.lastUsedAt).toLocaleString():'正在接收 · 尚未收到来源消息'}
    {(!channel?.active||channel.expired)&& <Button asChild size="sm" variant="link"><a href="/smart-routing#channels" target="_blank" rel="noreferrer">查看通道</a></Button>}</p>}
    {samples.map((s,i)=>{
      const hit=previewRule(rules,s.source,s.type,s.title,s.body,s.summary,target.channelId)
      const fallback=hit?.action==='assistant'||!hit
      const agent=agents.find(a=>a.id===(fallback?assistant?.agentId:hit?.agentId))
      const who=hit?.action==='archive'?'仅归档':fallback?!assistant?.enabled?'未启用兜底':'超级助理':agent?.name||'助手不可用'
      return <p key={i}>{i?'反例':'正例'} · {s.source} / {s.type} / {s.title} → {hit?'「'+hit.name+'」':'未命中'} · {who}
        {agent&&!agent.online&&hit?.action!=='archive'?'（当前离线）':''}{!i&&hit!==target?' · 未到这条规则':''}</p>
    })}
    {samples.length===1&&<p>此规则覆盖整条通道，没有通道内反例。</p>}
  </div>
}
