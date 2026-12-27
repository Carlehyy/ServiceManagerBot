import { useEffect, useRef, useState } from 'react'
import { Sparkles, Undo2 } from 'lucide-react'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { optimizeStrategy, smartRoutingErrorMessage, type AssistantSettings } from './smartRoutingApi'

const templates = [
  ['日常值守', '例行巡检正常、纯抄送的通知只留记录。\n有异常时先整理影响范围、已知事实和待核实项，给出下一步建议。\n涉及费用、对外承诺或交付日期变更时，先列出两种方案请我决定。'],
  ['客户升级', '客户反复催办或明确表达不满时，梳理诉求、时间线和当前阻碍，起草简短回复。\n不要猜测原因。涉及赔偿、减免或升级承诺时，说明影响，先请我决定。'],
  ['交付跟进', '普通进度同步只留记录。遇到交付风险，列出受影响的里程碑、缺少的条件和可行方案。\n变更交期、分批验收或追加资源前先请我决定。意向不能视为已确认。'],
] as const

export function StrategyEditor({ id, draft, disabled, canOptimize, onEdit }: {
  id: string; draft: AssistantSettings; disabled: boolean; canOptimize: boolean; onEdit: (text: string) => void
}) {
  const [suggestion, setSuggestion] = useState<{ title: string; text: string }>()
  const [previous, setPrevious] = useState<{ before: string; after: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => {
    setSuggestion(undefined)
    setError('')
    setBusy(false)
    return () => request.current?.abort()
  }, [draft])
  async function improve() {
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    setSuggestion(undefined)
    try {
      const result = await optimizeStrategy(draft, controller.signal)
      if (!controller.signal.aborted) setSuggestion({ title: 'AI 优化建议', text: result.principles })
    } catch (caught) {
      if (!controller.signal.aborted) setError(smartRoutingErrorMessage(caught, '优化失败，请稍后重试'))
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const value = draft.principles
  return <div className="flex min-w-0 flex-col gap-3">
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-xs text-muted-foreground">场景模板</span>
      {templates.map(([title, text]) => <Button key={title} variant="outline" type="button" size="sm"
        disabled={disabled || busy} onClick={() => { setError(''); setSuggestion({ title, text }) }}>{title}</Button>)}
    </div>
    <Field>
      <FieldLabel htmlFor={id}>处理原则</FieldLabel>
      <Textarea id={id} className="min-h-40" value={value} maxLength={4000} disabled={disabled}
        placeholder="写下你的工作习惯。例如，普通催办先帮我整理进度，涉及费用减免时先问我。"
        onChange={event => { setPrevious(undefined); onEdit(event.target.value) }} />
      <FieldDescription className="flex flex-wrap justify-between gap-1">
        <span>写清何时跟进、交给谁、何时问你</span><span>{value.length} / 4000 字</span>
      </FieldDescription>
    </Field>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" aria-busy={busy} disabled={!canOptimize || disabled || busy || !value.trim()} onClick={() => void improve()}>
        {busy ? <Spinner data-icon="inline-start" /> : <Sparkles data-icon="inline-start" aria-hidden />}
        {busy ? '优化中' : error ? '重试优化' : 'AI 优化'}
      </Button>
      {previous && previous.after === value && <Button type="button" size="sm" variant="ghost" disabled={disabled || busy}
        onClick={() => { onEdit(previous.before); setPrevious(undefined) }}><Undo2 data-icon="inline-start" aria-hidden />撤销替换</Button>}
    </div>
    {error && <FieldError>{error}</FieldError>}
    {suggestion && <section className="flex flex-col gap-2 text-sm" aria-live="polite" aria-label={suggestion.title}>
      <h3 className="font-medium">{suggestion.title}</h3>
      <p className="whitespace-pre-wrap break-all">{suggestion.text}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => {
          setPrevious({ before: value, after: suggestion.text })
          onEdit(suggestion.text)
          setSuggestion(undefined)
        }}>{value ? '替换草稿' : '用此模板'}</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setSuggestion(undefined)}>取消</Button>
      </div>
    </section>}
  </div>
}
