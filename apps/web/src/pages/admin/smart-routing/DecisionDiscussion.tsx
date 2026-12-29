import { useEffect, useId, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/spinner'
import { SMART_ROUTING_PATH, smartRoutingErrorMessage } from './smartRoutingApi'

export function DecisionDiscussion({
  id,
  locked,
  confirm,
}: {
  id: string
  locked: boolean
  confirm: (decision: string) => void
}) {
  const field = useId()
  const [messages, setMessages] = useState<{ question: string; reply: string }[]>([])
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [decision, setDecision] = useState('')
  const [pending, setPending] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const latest = useRef<HTMLDivElement>(null)
  useEffect(() => () => abort.current?.abort(), [])
  useEffect(() => {
    if (messages.length) latest.current?.scrollIntoView({ block: 'nearest' })
  }, [messages])
  async function ask() {
    const question = text.trim()
    if (locked || abort.current || !question) return
    const request = new AbortController()
    abort.current = request
    setPending(true)
    setError('')
    try {
      const result = await api<{ reply: string; decision: string }>(
        'POST',
        SMART_ROUTING_PATH + '/attention/' + id + '/discuss',
        { text: question, history: messages.slice(-5) },
        { signal: request.signal },
      )
      if (request.signal.aborted) return
      setMessages(previous => [...previous, { question, reply: result.reply }])
      setDecision(result.decision)
      setText('')
    } catch (error) {
      if (!request.signal.aborted) setError(smartRoutingErrorMessage(error, '讨论暂不可用，请重试或直接填写决定'))
    } finally {
      abort.current = null
      setPending(false)
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-3" aria-label="讨论当前决定">
      <div className="flex flex-col gap-3" role="log">
        {messages.map((turn, i) => (
          <div
            key={i}
            ref={i === messages.length - 1 ? latest : undefined}
            className="flex flex-col gap-1 whitespace-pre-wrap wrap-anywhere"
          >
            <p className="text-muted-foreground">我 · {turn.question}</p>
            <p>{turn.reply}</p>
          </div>
        ))}
      </div>
      {decision && (
        <Field>
          <FieldLabel htmlFor={field + '-scope'}>本次决定范围</FieldLabel>
          <Textarea
            id={field + '-scope'}
            value={decision}
            disabled={locked || pending}
            maxLength={1000}
            onChange={e => setDecision(e.target.value)}
          />
          <Button
            type="button"
            className="self-start"
            disabled={locked || pending || !decision.trim()}
            onClick={() => confirm(decision.trim())}
          >
            确认决定并续办
          </Button>
        </Field>
      )}
      <Field>
        <FieldLabel htmlFor={field}>与超级助理讨论</FieldLabel>
        <Textarea
          id={field}
          placeholder="追问依据，或告诉我你想怎么处理。确认后才会续办。"
          maxLength={1500}
          disabled={locked || pending}
          value={text}
          onChange={e => {
            setText(e.target.value)
            setDecision('')
          }}
        />
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <Button
        className="self-end"
        type="button"
        variant="outline"
        disabled={locked || pending || !text.trim()}
        onClick={() => void ask()}
      >
        {pending && <Spinner data-icon="inline-start" />}
        {error ? '重试' : '发送讨论'}
      </Button>
    </div>
  )
}
