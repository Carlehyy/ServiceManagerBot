import { useEffect, useRef, useState } from 'react'
import { WandSparkles } from 'lucide-react'
import { DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { generateRoutingDraft, smartRoutingErrorMessage, type SmartRoutingAgent, type SmartRoutingRule } from './smartRoutingApi'

export function DescribeRule({ agents, onClose, onReview, onPrinciple }: {
  agents: readonly SmartRoutingAgent[]
  onPrinciple?: (text: string) => void
  onClose: () => void
  onReview: (draft: { rule: SmartRoutingRule; note: string }) => void
}) {
  const [agent, setAgent] = useState(agents.find(item => item.online)?.id ?? agents[0]?.id ?? '')
  const [description, setDescription] = useState('')
  const [review, setReview] = useState<{ principle: string; note: string }>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  async function generate() {
    if (pending || !description.trim() || !agent) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    try {
      const result = await generateRoutingDraft(agent, description.trim(), controller.signal)
      if (controller.signal.aborted) return
      if ('rule' in result) onReview(result)
      else {
        setReview(result)
        setPending(false)
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setPending(false)
        setError(smartRoutingErrorMessage(caught, '生成失败，请检查助手连接后重试'))
      }
    }
  }

  if (review) return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>核对原则</DialogTitle>
        <DialogDescription>这项需求需要结合消息内容判断。加入超级助理的草稿后，可继续调整，不会自动启用。</DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor="principle-draft">建议原则</FieldLabel>
        <Textarea id="principle-draft" className="min-h-32" value={review.principle} maxLength={4000}
          onChange={event => setReview({ ...review, principle: event.target.value })} />
        <FieldDescription className="break-all">{review.note}</FieldDescription>
      </Field>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={() => setReview(undefined)}>返回</Button>
        <Button type="button" disabled={!review.principle.trim()} onClick={() => {
          onPrinciple?.(review.principle.trim())
          onClose()
        }}>加入原则</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>描述需求</DialogTitle>
        <DialogDescription>助手会把你的描述整理成直接规则或超级助理的处理原则。下一步可以调整，保存规则后才生效。</DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor="generate-agent">生成助手<RequiredMark /></FieldLabel>
        <Select value={agent} onValueChange={setAgent} disabled={pending}>
          <SelectTrigger id="generate-agent" aria-label="生成助手"><SelectValue /></SelectTrigger>
          <SelectContent position="popper"><SelectGroup>
            {agents.map(item => <SelectItem key={item.id} value={item.id}>{item.name}{item.online ? '' : '（电脑未连接）'}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <FieldDescription>这位助手只负责生成草稿，下一步可核对结果。</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="generate-description">需求描述<RequiredMark /></FieldLabel>
        <Textarea id="generate-description" className="min-h-32" value={description} maxLength={1500} disabled={pending}
          placeholder="收到 tickets 的工单时，只关注客户明确表达不满的反馈。整理投诉原因和回复草稿，涉及赔偿时先问我。"
          onChange={event => setDescription(event.target.value)} />
        <FieldDescription>说明消息来源、触发条件、处理目标和需要你决定的情况。</FieldDescription>
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
        <Button type="button" disabled={pending || !description.trim() || !agent} onClick={() => void generate()}>
          {pending ? <Spinner data-icon="inline-start" /> : <WandSparkles data-icon="inline-start" aria-hidden />}
          {pending ? '生成中' : error ? '重试' : '生成草稿'}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
