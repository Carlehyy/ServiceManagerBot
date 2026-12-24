import { useEffect, useRef, useState } from 'react'
import { FlaskConical } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { smartRoutingErrorMessage, testRoutingSample, type RoutingPreview, type SmartRoutingAgent, type SmartRoutingRule } from './smartRoutingApi'
import { agentNameOf, attentionLabel, previewRule } from './smartRoutingFlow'

export function RulePreview({ rules, agents, assistantId }: { assistantId?: string; rules: readonly SmartRoutingRule[]; agents: readonly SmartRoutingAgent[] }) {
  const [sample, setSample] = useState({ source: 'tickets', type: 'created', title: '客户反馈无法登录', body: '' })
  const [result, setResult] = useState<RoutingPreview | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const { source, type, title, body } = sample
  const complete = source.trim() && type.trim() && title.trim()
  const direct = previewRule(rules, source, type, title, body)
  const match = direct
  function reset() {
    request.current?.abort()
    setPending(false)
    setError('')
    setResult(null)
  }
  function change(key: keyof typeof sample, value: string) {
    reset()
    setSample({ ...sample, [key]: value })
  }
  async function test() {
    reset()
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    try {
      const response = await testRoutingSample(rules, { ...sample, source: source.trim(), type: type.trim() }, controller.signal)
      if (!controller.signal.aborted) setResult(response)
    } catch (caught) {
      if (!controller.signal.aborted) setError(smartRoutingErrorMessage(caught, '助理测试失败，请检查连接后重试'))
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }

  return <Dialog onOpenChange={reset}>
    <DialogTrigger asChild><Button type="button" variant="outline"><FlaskConical aria-hidden data-icon="inline-start" />预览匹配</Button></DialogTrigger>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>预览匹配</DialogTitle>
        <DialogDescription>先按当前规则草稿本地匹配，忽略总开关。测试助理使用已保存的助理设置，不执行任务。</DialogDescription>
      </DialogHeader>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field><FieldLabel htmlFor="sample-source">来源</FieldLabel>
          <Input id="sample-source" value={source} maxLength={64} onChange={event => change('source', event.target.value)} /></Field>
        <Field><FieldLabel htmlFor="sample-type">类型</FieldLabel>
          <Input id="sample-type" value={type} maxLength={100} onChange={event => change('type', event.target.value)} /></Field>
      </div>
      <Field><FieldLabel htmlFor="sample-title">标题</FieldLabel>
        <Input id="sample-title" maxLength={160} value={title} onChange={event => change('title', event.target.value)} /></Field>
      <Field><FieldLabel htmlFor="sample-body">正文</FieldLabel>
        <Textarea id="sample-body" maxLength={8000} value={body} onChange={event => change('body', event.target.value)} /></Field>
      <div className="flex flex-col gap-2 text-sm break-all" role="status">
        {!complete ? '请填全来源、类型和标题' : match ? <>
          <span className="font-medium">命中第 {rules.indexOf(match) + 1} 条规则「{match.name}」</span>
          <span>{agentNameOf(agents, match.agentId)} · {attentionLabel(match.attention)}</span>
          {match.instruction && <p>处理要求：{match.instruction}</p>}
          {match.completion && <p>完成条件：{match.completion}</p>}
        </> : !assistantId ? '未命中规则，超级助理未启用，仅保留记录。' : result ? <>
          <span className="font-medium">
            {result.action ? { handle: '自行处理', delegate: '委派助手', ask: '请你决定', ignore: '忽略' }[result.action] : '未派发'}
            {result.agentName && ` · ${result.agentName}`}
          </span>
          <p>{result.reason}</p>
          {result.options?.map((option, index) => <p key={index}>{index + 1}. {option}</p>)}
        </> : '未命中规则，可测试超级助理的判断。'}
        {complete && !direct && assistantId && <div className="flex flex-wrap items-center justify-between gap-2">
          <span>超级助理 · {agentNameOf(agents, assistantId)}</span>
          <Button type="button" disabled={pending} onClick={() => void test()}>
            {pending && <Spinner data-icon="inline-start" />}测试助理
          </Button>
        </div>}
        {error && <FieldError>{error}</FieldError>}
      </div>
    </DialogContent>
  </Dialog>
}
