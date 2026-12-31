import { DecisionDiscussion } from './DecisionDiscussion'
import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, ClipboardCheck, FileText, Files, Scale } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { DialogContent } from '@/components/dialog-content'
import { Spinner } from '@/components/spinner'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { getRoutingItem, answerRoutingAttention, smartRoutingErrorMessage, updateSmartRoutingAttention, type SmartRoutingAttention } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'

type Brief = NonNullable<SmartRoutingAttention['brief']>
const letters = ['A', 'B', 'C', 'D', 'E']

function Evidence({ evidence }: Pick<Brief, 'evidence'>) {
  if (!evidence.length) return null
  return <Collapsible className="flex min-w-0 flex-col gap-3">
    <CollapsibleTrigger asChild>
      <Button type="button" variant="outline" size="sm" className="self-start">
        <Files data-icon="inline-start" aria-hidden />依据原文 · {evidence.length} 条<ChevronDown data-icon="inline-end" aria-hidden />
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="flex min-w-0 flex-col gap-3">
        {evidence.map(entry => <li key={entry.quote} className="flex min-w-0 flex-col gap-1 border-s ps-3">
          <p className="text-xs text-muted-foreground">{entry.kind === 'event' ? '收到的消息' : '助手反馈'} · {formatRoutingTime(entry.at)}</p>
          <blockquote className="wrap-anywhere leading-relaxed">{entry.quote}</blockquote>
        </li>)}
      </ul>
    </CollapsibleContent>
  </Collapsible>
}

function DecisionContext({ brief, summary, excerpt }: { brief?: Brief; summary: string; excerpt?: string }) {
  const steps = brief ? [
    ['问题发现', brief.background], ['已做核查', brief.analysis], ['为什么请你决定', brief.whyYou],
  ].filter(([, value]) => value) : []
  return <Frame spacing="sm" className="min-w-0" role="region" aria-label="事项说明">
    <FrameHeader className="flex-row items-center gap-2">
      <IconTile variant="frame" size="xs" aria-hidden><FileText /></IconTile>
      <FrameTitle role="heading" aria-level={3}>事项说明</FrameTitle>
    </FrameHeader>
    <FramePanel className="flex min-w-0 flex-col gap-4">
      {summary !== brief?.question && <section className="flex min-w-0 flex-col gap-1">
        {brief && <h4 className="font-medium">一句话总结</h4>}
        <p className="wrap-anywhere whitespace-pre-wrap leading-relaxed">{summary}</p>
      </section>}
      {!brief && excerpt && <section className="flex min-w-0 flex-col gap-1">
        <h4 className="font-medium">收到的消息摘录</h4>
        <blockquote className="wrap-anywhere whitespace-pre-wrap text-muted-foreground">{excerpt}</blockquote>
      </section>}
      {brief && <>
        <section className="flex min-w-0 flex-col gap-3">
          {brief.background && <h4 className="font-medium">事情的来龙去脉</h4>}
          <ol className="flex min-w-0 flex-col gap-3 border-s ps-3">
            {steps.map(([title, value]) => <li key={title} className="flex min-w-0 flex-col gap-1">
              <span className="font-medium">{title}</span>
              <p className="wrap-anywhere leading-relaxed text-muted-foreground">{value}</p>
            </li>)}
          </ol>
        </section>
        {brief.defer && <>
        <Separator />
        <dl className="flex min-w-0 flex-col gap-1">
          <dt className="font-medium">暂缓影响</dt>
          <dd className="wrap-anywhere leading-relaxed text-muted-foreground">{brief.defer}</dd>
        </dl></>}
        <Evidence evidence={brief.evidence} />
      </>}
    </FramePanel>
  </Frame>
}

type ReviewProps = {
  discuss?: boolean
  item: SmartRoutingAttention
  onChanged: () => void
  onAnswered?: () => void
  onOpen?: (id: string) => void
  reply: string | null
  setReply: (text: string | null) => void
}

function DecisionReview({ item, discuss = false, onChanged, onAnswered, onOpen, reply, setReply, split = false, decisionId }: ReviewProps & { split?: boolean; decisionId?: string }) {
  const fieldId = useId()
  const [discussion,setDiscussion]=useState(discuss)
  const focusCustom = useRef(false)
  const [selected, setSelected] = useState('')
  const [pending, setPending] = useState(false)
  const [changed, setChanged] = useState(false)
  // A second tab or the assistant sidebar can answer the same question.
  useEffect(()=>{
    if(!item.itemId)return
    const controller=new AbortController()
    const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('smbot-routing-answers'):undefined
    if(channel)channel.onmessage=event=>{if(event.data===item.id)setChanged(true)}
    const check=()=>{void getRoutingItem(item.itemId!,controller.signal).then(detail=>{
      if(!controller.signal.aborted && detail.decision?.id!==item.id)setChanged(true)
    }).catch(()=>{})}
    window.addEventListener('focus',check)
    const timer=window.setInterval(()=>{if(!document.hidden)check()},4000)
    return ()=>{window.clearInterval(timer);controller.abort();channel?.close();window.removeEventListener('focus',check)}
  },[item.id,item.itemId])
  const brief = item.brief
  const labels = brief?.options.map(option => option.label) ?? item.options
  const choice = selected === '' ? undefined : Number(selected)
  const scope = choice === undefined ? undefined : brief?.options[choice]?.scope
  const canChoose = !!item.itemId && labels.length > 0 && (!brief || (!brief.unverified && brief.evidence.length > 0))
  const locked = pending || changed
  const optionsDisabled = locked || !canChoose
  const showCustom = !!item.itemId && choice === undefined
  const answer = showCustom ? (reply ?? '').trim() : choice === undefined ? '' : brief ? choice : (labels[choice] ?? '')

  const actionLabel = item.reanalyze ? '提交处理意见' : showCustom
    ? canChoose && !answer ? '确认决定' : '提交自定义决定'
    : brief ? '确认决定' : '采用方案'

  async function submit(action: 'answer' | 'handled' | 'ignored', answer: string | number | {choice:'reuse'|'split'|'retry'|'reanalyze'} = '') {
    if (locked) return
    setPending(true)
    try {
      if (action === 'answer') await answerRoutingAttention(item.id, answer)
      else await updateSmartRoutingAttention(item.id, action)
      if(typeof BroadcastChannel==='function'){
        const channel=new BroadcastChannel('smbot-routing-answers')
        channel.postMessage(item.id)
        channel.close()
      }
      toast.success(typeof answer === 'object' && answer.choice === 'reanalyze' ? '已安排重新分析' : action === 'answer' ? '决定已提交，可在工作事项查看进展' : '已关闭待办')
      setReply(null)
      onChanged()
      onAnswered?.()
    } catch (caught) {
      toast.error(smartRoutingErrorMessage(caught, '未能提交，请核对进展后重试'))
      if (caught instanceof ApiError && (caught.status === 404 || caught.status === 409)) {
        setChanged(true)
        onChanged()
      }
    } finally {
      setPending(false)
    }
  }

  if(item.conflict){
    const {from,title,to,publicTitle}=item.conflict
    return <Frame spacing="sm" className="min-w-0">
      <FrameHeader><FrameTitle>同一条线索涉及两个项目</FrameTitle></FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-4 wrap-anywhere">
        <p>助手尚未开始处理。请选择这条线索接下来跟进的任务。</p>
        <div className="flex flex-col gap-2">
          <p className="font-medium">原项目 · {from}</p>
          <p>继续跟进「{title}」，保留已有进度。新项目不会收到这条消息。</p>
          <Button disabled={locked} onClick={()=>void submit('answer',{choice:'reuse'})}>沿用原任务</Button>
        </div>
        <Separator />
        <div className="flex flex-col gap-2">
          <p className="font-medium">规则指定项目 · {to}</p>
          <p>项目成员可见「{publicTitle}」和标准进展。原任务与私人资料保留在原处，后续新消息跟进新任务。</p>
          <Button variant="outline" disabled={locked} onClick={()=>void submit('answer',{choice:'split'})}>另起任务</Button>
        </div>
        {changed && <p role="status">这条待办已变化，请关闭后重新查看。</p>}
        {onOpen && item.itemId && <Button variant="ghost" disabled={pending} onClick={()=>onOpen(item.itemId!)}>查看事项进展</Button>}
      </FramePanel>
    </Frame>
  }

  return <div data-review-id={item.id} className={'grid min-w-0 items-start gap-4 ' + (split ? 'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]' : '')}>
    <div className="flex min-w-0 flex-col gap-2">
      <DecisionContext brief={brief} summary={item.summary} excerpt={item.excerpt} />
      {item.origin && <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild><a href={'/smart-routing#runs/event/'+item.origin}>{item.reanalyze ? '查看原文' : '本次消息'}</a></Button>
        {item.previous && <Button size="sm" variant="outline" asChild><a href={'/smart-routing#runs/event/'+item.previous}>前序消息与成果</a></Button>}
      </div>}
    </div>
    <Frame id={decisionId} tabIndex={-1} spacing="sm" className="min-w-0 scroll-mt-1" role="region" aria-label={item.reanalyze ? '分析未完成' : '建议与决策'}>
      <FrameHeader className="flex-row items-center gap-2">
        <IconTile variant="frame" size="xs" aria-hidden><Scale /></IconTile>
        <FrameTitle role="heading" aria-level={3}>{item.reanalyze ? '分析未完成' : '建议与决策'}</FrameTitle>
        {item.itemId && <Button type="button" size="sm" variant="outline" disabled={locked} onClick={()=>setDiscussion(!discussion)}>{discussion ? '返回事项' : brief && !brief.background ? '深入分析' : '与我讨论'}</Button>}
      </FrameHeader>
      {brief && <FramePanel className="flex min-w-0 flex-col gap-1">
        <h4 className="font-medium">助理建议</h4>
        <p className="wrap-anywhere leading-relaxed text-muted-foreground">{brief.recommendation}</p>
      </FramePanel>}
      {discussion && <FramePanel>
        {changed?<p role="status">待办已变化，请核对最新进展。</p>:<DecisionDiscussion id={item.id} locked={locked} confirm={value=>void submit('answer',value)}/>}
      </FramePanel>}
      {!discussion && (labels.length > 0 || showCustom || changed) && <FramePanel className="flex min-w-0 flex-col gap-3">
        {labels.length > 0 && <>
          <h4 id={fieldId + '-options'} className="font-medium">可选方案</h4>
          <RadioGroup aria-labelledby={fieldId + '-options'} value={selected} onValueChange={setSelected} disabled={optionsDisabled}>
            {labels.map((label, index) => {
              const option = brief?.options[index]
              const optionId = fieldId + '-' + index
              return <FieldLabel key={index} htmlFor={optionId} className={!optionsDisabled ? 'cursor-pointer' : undefined}>
                <Field orientation="horizontal" className="min-w-0 items-start gap-3">
                  <RadioGroupItem id={optionId} value={String(index)} aria-labelledby={optionId + '-label'}
                    aria-describedby={option ? optionId + '-impact' : undefined} />
                  <FieldContent className="min-w-0 gap-2">
                    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                      <span id={optionId + '-label'} className="min-w-0 wrap-anywhere font-semibold">
                        {brief ? letters[index] + '. ' : ''}{label}
                      </span>
                      {index === brief?.recommended && <Badge variant="primary-light">推荐</Badge>}
                    </div>
                    {option && <dl id={optionId + '-impact'} className="grid min-w-0 gap-2 sm:grid-cols-2">
                      <div className="flex min-w-0 flex-col gap-1">
                        <dt className="text-xs text-muted-foreground">收益</dt>
                        <dd><FieldDescription className="wrap-anywhere text-foreground">{option.benefit}</FieldDescription></dd>
                      </div>
                      <div className="flex min-w-0 flex-col gap-1">
                        <dt className="text-xs text-muted-foreground">代价与风险</dt>
                        <dd><FieldDescription className="wrap-anywhere text-foreground">{option.tradeoff}</FieldDescription></dd>
                      </div>
                    </dl>}
                  </FieldContent>
                </Field>
              </FieldLabel>
            })}
          </RadioGroup>
        </>}
        {brief && !canChoose && <Alert variant="warning">
          <AlertDescription>{brief.unverified ? '部分引用无法对应事项原文。' : '暂时没有可核对的原文。'}可在「自定义决定」中请助理核实依据。</AlertDescription>
        </Alert>}
        {changed && <Alert variant="warning">
          <AlertDescription>这张待办的状态已变化，请查看最新进展后再决定。</AlertDescription>
        </Alert>}
        {item.reanalyze && <Button type="button" disabled={locked || !!answer} onClick={() => void submit('answer', { choice: 'reanalyze' })}>
          重新分析
        </Button>}
        {item.retry && <Button type="button" variant="outline" disabled={locked} onClick={()=>void submit('answer',{choice:'retry'})}>
          已核实，按原要求重试
        </Button>}
        {showCustom && !item.reanalyze && <Button type="button" variant="ghost" size="sm" disabled={locked} className="self-start" onClick={()=>{setReply('请进一步调查，补充可核对的依据后再提交方案。');focusCustom.current=true}}>要求进一步调查</Button>}
        {showCustom && <Field>
          <FieldLabel htmlFor={fieldId + '-reply'}>{item.reanalyze ? '补充处理意见' : '自定义决定'}</FieldLabel>
          <Textarea id={fieldId + '-reply'} value={reply ?? ''} onChange={event => setReply(event.target.value || null)}
            maxLength={1000} disabled={locked} placeholder="写下你希望助理怎么处理，也可以补充条件或限制"
            ref={element => {
              if (element && focusCustom.current) {
                focusCustom.current = false
                element.focus()
              }
            }} />
        </Field>}
      </FramePanel>}
      {!discussion && <FrameFooter className="gap-3">
        {scope && <dl className="flex min-w-0 flex-col gap-1" aria-live="polite">
          <dt className="text-xs font-medium text-muted-foreground">本次批准范围</dt>
          <dd className="wrap-anywhere font-medium">{scope}</dd>
        </dl>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {item.itemId && !showCustom &&
              <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => {
                focusCustom.current = true
                setSelected('')
              }}>自己填写</Button>}
            {item.itemId && onOpen && <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpen(item.itemId!)}>查看进展</Button>}
            {!item.itemId && <>
              <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => void submit('handled')}>已处理</Button>
              <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => void submit('ignored')}>忽略</Button>
            </>}
          </div>
          {item.itemId &&
            <Button type="button" className="w-full sm:w-auto" disabled={locked || answer === ''} onClick={() => void submit('answer', answer)}>
              {pending && <Spinner data-icon="inline-start" />}{actionLabel}
            </Button>}
        </div>
      </FrameFooter>}
    </Frame>
  </div>
}

export function DecisionDialog({ close, returnFocusTo, incoming, continuation, ...review }: ReviewProps & {
  continuation?: { remaining: number; pending: boolean; next: () => void }
  incoming?:string
  close: () => void
  returnFocusTo: () => HTMLElement | null
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const decisionId = useId()
  const { item } = review
  useEffect(() => {
    if (continuation) title.current?.focus({ preventScroll: true })
  }, [!!continuation])
  if (continuation) return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent returnFocusTo={returnFocusTo}>
      <DialogHeader>
        <DialogTitle ref={title} tabIndex={-1}>已处理这条待办</DialogTitle>
        <DialogDescription role="status">
          {continuation.remaining ? '还有 ' + continuation.remaining + ' 条待决策事项。' : '当前没有其他待决策提醒。'}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={continuation.pending} onClick={close}>返回工作区</Button>
        {continuation.remaining > 0 && <Button type="button" disabled={continuation.pending} onClick={continuation.next}>
          下一条<ChevronRight data-icon="inline-end" aria-hidden />
        </Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent data-review-id={item.id} className="flex min-w-0 flex-col overflow-hidden sm:max-w-2xl lg:max-w-4xl xl:max-w-5xl" returnFocusTo={returnFocusTo}
      onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus() }}>
      <DialogHeader className="max-h-[40dvh] shrink-0 flex-row items-start gap-3 overflow-y-auto pe-8">
        <IconTile variant="frame" className="hidden sm:inline-flex" aria-hidden><ClipboardCheck /></IconTile>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={item.brief || item.options.length ? 'warning-light' : 'outline'}>{item.reanalyze ? '需要协助' : item.brief || item.options.length ? '待决策' : '待处理'}</Badge>
            {item.brief && !item.conflict && <Button type="button" variant="outline" size="xs" className="lg:hidden"
              aria-controls={decisionId} onClick={() => {
                const region = document.getElementById(decisionId)
                region?.focus({ preventScroll: true })
                region?.scrollIntoView({ block: 'start' })
              }}>跳至决策<ChevronDown data-icon="inline-end" aria-hidden /></Button>}
            <DialogDescription className="wrap-anywhere text-xs tabular-nums">
              {item.brief && item.title + ' · '}{formatRoutingTime(item.createdAt)}
            </DialogDescription>
          </div>
          <DialogTitle ref={title} tabIndex={-1} className="wrap-anywhere text-lg leading-snug font-semibold tracking-tight">
            {item.brief?.question ?? item.title}
          </DialogTitle>
        </div>
      </DialogHeader>
      <p role="status" className={incoming ? 'line-clamp-1 shrink-0 wrap-anywhere text-sm' : 'sr-only'}>{incoming ? '新提醒 · ' + incoming : ''}</p>
      <Separator />
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-1">
        <DecisionReview {...review} split decisionId={decisionId} />
      </div>
    </DialogContent>
  </Dialog>
}

export function CurrentDecision({ item, onChanged }: Pick<ReviewProps, 'item' | 'onChanged'>) {
  const [reply, setReply] = useState<string | null>(null)
  return <section className="flex min-w-0 flex-col gap-4">
    <div className="flex min-w-0 flex-col gap-1">
      <h2 className="font-semibold">当前待办</h2>
      {item.brief && <p className="wrap-anywhere font-medium">{item.brief.question}</p>}
    </div>
    <DecisionReview item={item} onChanged={onChanged} reply={reply} setReply={setReply} />
  </section>
}
