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
import { agentNameOf, assistantError, attentionLabel, describeConditions, previewRule } from './smartRoutingFlow'

const examples = [
  { label: '费用减免', source: 'tickets', type: 'update', title: '客户申请减免服务费', body: '华东园区上周两次断网，客户要求减免本月 20% 的服务费，希望今天答复。故障责任还在核实。' },
  { label: '巡检正常', source: 'ops', type: 'notice', title: '夜间巡检完成', body: '12 个站点全部通过，未发现异常，无需回复。' },
  { label: '交付延期', source: 'delivery', type: 'update', title: '备件未到，交付有延迟', body: '备件预计周五到，原定周四交付。客户询问能否先交付 10 台，剩余 2 台下周补齐，请今天确认。' },
]

type Props = {
  initialSource?: string; assistant?: AssistantSettings; rules: readonly SmartRoutingRule[]; agents: readonly SmartRoutingAgent[]
}

export function Simulation({ rules, agents, assistant, initialSource, prefix, disabled, focus }: Props & {
  prefix: string; disabled?: boolean; focus?: boolean
}) {
  const [sample, setSample] = useState(initialSource !== undefined
    ? { source: initialSource || 'tickets', type: 'created', title: '客户反馈无法登录', body: '' } : examples[0]!)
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
  }, [assistant, rules, sample])
  const { source, type, title, body } = sample
  const complete = source.trim() && type.trim() && title.trim()
  const validId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/
  const valid = validId.test(source.trim()) && validId.test(type.trim())
  const match = previewRule(rules, source, type, title, body)
  const invalid = assistant && assistantError(assistant)
  async function test() {
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    setResult(null)
    try {
      const response = await testRoutingSample(rules, { source: source.trim(), type: type.trim(), title, body }, controller.signal, assistant)
      if (!controller.signal.aborted) setResult(response)
    } catch (caught) {
      if (!controller.signal.aborted) setError(smartRoutingErrorMessage(caught, '模拟失败，请检查连接后重试'))
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }
  return <section ref={section} aria-label="模拟测试" className="flex min-w-0 scroll-my-4 flex-col gap-3">
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-xs text-muted-foreground">样例消息</span>
      {examples.map(example => <Button type="button" key={example.label} size="sm" variant="outline"
        onClick={() => setSample(example)}>{example.label}</Button>)}
    </div>
    <div className="grid min-w-0 grid-cols-2 gap-3">
      <Field><FieldLabel htmlFor={prefix + 'source'}>来源</FieldLabel>
        <Input id={prefix + 'source'} required value={source} maxLength={64} onChange={e => setSample({ ...sample, source: e.target.value })} /></Field>
      <Field><FieldLabel htmlFor={prefix + 'type'}>类型</FieldLabel>
        <Input id={prefix + 'type'} required value={type} maxLength={100} onChange={e => setSample({ ...sample, type: e.target.value })} /></Field>
    </div>
    <Field><FieldLabel htmlFor={prefix + 'title'}>标题</FieldLabel>
      <Input id={prefix + 'title'} required maxLength={160} value={title} onChange={e => setSample({ ...sample, title: e.target.value })} /></Field>
    <Field><FieldLabel htmlFor={prefix + 'body'}>正文</FieldLabel>
      <Textarea id={prefix + 'body'} maxLength={8000} value={body} onChange={e => setSample({ ...sample, body: e.target.value })} /></Field>
    <div ref={output} className="flex scroll-my-4 flex-col gap-2 break-all text-sm" role="status" aria-live="polite">
      {!complete ? '请填全来源、类型和标题' : !valid ? <FieldError>来源和类型请用系统标识，如 tickets 和 update</FieldError> : match ? <>
        <div className="flex flex-wrap items-center gap-2"><Badge variant="outline">规则优先</Badge>
          <span className="font-medium">命中第 {rules.indexOf(match) + 1} 条规则「{match.name}」</span></div>
        <p>{describeConditions(match)}，跳过助理判断。</p>
        <p>{agentNameOf(agents, match.agentId)} · {attentionLabel(match.attention)}</p>
        {match.instruction && <p>处理要求：{match.instruction}</p>}
        {match.completion && <p>完成条件：{match.completion}</p>}
      </> : !assistant?.enabled ? (initialSource !== undefined ? '未命中规则，仅保留记录。可在「编辑策略」中开启助理。' : '未命中规则。先打开助理开关即可模拟，无需保存。') : invalid ? <FieldError>{invalid}</FieldError> : <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">未命中规则 · {agentNameOf(agents, assistant.agentId)}</span>
          <Button type="button" variant="outline" disabled={disabled || pending} onClick={() => void test()}>
            {pending ? <Spinner data-icon="inline-start" /> : <FlaskConical data-icon="inline-start" aria-hidden />}
            {pending ? '判断中' : result ? '再次模拟' : error ? '重试模拟' : '开始模拟'}
          </Button>
        </div>
        {error && <FieldError>{error}</FieldError>}
        {result?.action && <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={result.action === 'ask' ? 'warning-light' : 'success-light'}>
              {result.action === 'ask' ? '需要你决定' : '当前无需决策'}
            </Badge>
            <span className="font-medium">{result.action === 'delegate' ? '交给' + result.agentName
              : { handle: '助理自行处理', ignore: '仅留记录', ask: '可选方案' }[result.action]}</span>
          </div>
          <p>{result.reason}</p>
          {result.instruction && (result.instruction.length <= 100
            ? <p className="whitespace-pre-wrap text-muted-foreground">下一步：{result.instruction}</p>
            : <Collapsible>
              <CollapsibleTrigger asChild><Button type="button" size="sm" variant="ghost">
                查看处理要求<ChevronDown data-icon="inline-end" aria-hidden />
              </Button></CollapsibleTrigger>
              <CollapsibleContent className="whitespace-pre-wrap text-muted-foreground">{result.instruction}</CollapsibleContent>
            </Collapsible>)}
          {result.options?.map((option, index) => <p key={index}>{index + 1}. {option}</p>)}
        </>}
      </>}
    </div>
  </section>
}

export function RulePreview(props: Props) {
  return <Dialog>
    <DialogTrigger asChild><Button type="button" variant="outline"><FlaskConical aria-hidden data-icon="inline-start" />预览匹配</Button></DialogTrigger>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>预览匹配</DialogTitle>
        <DialogDescription>按当前规则和策略草稿判断，忽略总开关。只做模拟，不执行任务。</DialogDescription>
      </DialogHeader>
      <Simulation {...props} prefix="sample-" />
    </DialogContent>
  </Dialog>
}
