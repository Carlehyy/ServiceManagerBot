import { useEffect, useRef, useState } from 'react'
import { Layers, Search } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { digitalEmployeeErrorMessage } from '../digital-employee/digitalEmployeeApi'
import { choiceLabel, modelGroups } from '../digital-employee/employeeModelMenu'

type ModelList = {
  models: { id: string; provider?: string }[]
  defaultModel?: string
  fetchedAt?: number
  recorded?: boolean
  reason?: 'offline' | 'disabled' | 'shared'
}

const emptyReasons = {
  offline: '电脑恢复连接后，再查看模型列表。',
  disabled: '启用助手后，可读取它提供的模型。',
  shared: '所有者的助手同步模型后，列表会显示最近记录。',
}

function ModelListContent({ id, onModelsRead }: { id: string; onModelsRead: () => void }) {
  const [result, setResult] = useState<ModelList>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    const timeout = AbortSignal.timeout(30_000)
    void api<ModelList>('GET', '/api/admin/digital-employee/agents/' + encodeURIComponent(id) + '/model-list', undefined,
      { signal: AbortSignal.any([controller.signal, timeout]) }).then(data => {
        if (!Array.isArray(data?.models)) throw Error('模型列表格式有误')
        if (controller.signal.aborted) return
        setResult(data)
        if (!data.reason) onModelsRead()
      }).catch(reason => {
        if (!controller.signal.aborted) setError(timeout.aborted ? '读取超时，请重试。' : digitalEmployeeErrorMessage(reason, '请稍后重试。'))
      })
    return () => controller.abort()
  }, [id, attempt, onModelsRead])

  if (error) return <Alert variant="warning" role="status">
    <AlertTitle>模型列表读取失败</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => { setError(''); setAttempt(value => value + 1) }}>重试</Button></AlertAction>
  </Alert>
  if (!result) return <Frame spacing="sm" role="status" aria-label="正在读取模型列表">
    <FrameHeader><Skeleton className="h-4 w-24" /></FrameHeader>
    <FramePanel className="flex flex-col gap-2">
      {[0, 1, 2].map(row => <Skeleton key={row} className="h-9 w-full" />)}
    </FramePanel>
  </Frame>
  const needle = query.trim().toLowerCase()
  const shown = result.models.filter(({ id, provider }) =>
    [id, provider, choiceLabel(id, provider, false)].some(text => text?.toLowerCase().includes(needle)))
    .sort((a, b) => Number(b.id === result.defaultModel) - Number(a.id === result.defaultModel))
  const groups = modelGroups(shown.map(model => model.id), shown)
  return <>
    {!result.reason && <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <Badge variant="outline" className="tabular-nums">共{result.models.length}个模型</Badge>
      {!!result.fetchedAt && <time dateTime={new Date(result.fetchedAt).toISOString()} className="tabular-nums">
        {result.recorded ? '上次记录' : '最近读取'} · {new Date(result.fetchedAt).toLocaleString('zh-CN')}
      </time>}
    </div>}
    {result.models.length >= 8 && <InputGroup>
      <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
      <InputGroupInput ref={searchInput} type="search" aria-label="搜索模型" placeholder="搜索模型或供应商" value={query}
        onChange={event => setQuery(event.target.value)} />
    </InputGroup>}
    {!result.models.length ? <EmptyState icon={<Layers />} title="暂无模型"
      desc={result.reason ? emptyReasons[result.reason] : '此助手未报告可选模型。'} />
      : !shown.length ? <EmptyState icon={<Search />} title="没有匹配的模型"
        action={<Button type="button" size="sm" variant="outline" onClick={() => { setQuery(''); searchInput.current?.focus() }}>清除搜索</Button>} /> : null}
    {[...groups].map(([provider, ids]) => <Frame key={provider} spacing="sm">
      {provider && <FrameHeader><FrameTitle className="wrap-anywhere">{provider}</FrameTitle></FrameHeader>}
      <FramePanel>
        <ul className="divide-y">
          {ids.map(id => <li key={id} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
            <span className="min-w-0 wrap-anywhere font-medium" title={id}>{choiceLabel(id, provider, false)}</span>
            {id === result.defaultModel && <Badge variant="info-light" className="shrink-0">默认模型</Badge>}
          </li>)}
        </ul>
      </FramePanel>
    </Frame>)}
  </>
}

export type AssistantModelTarget = { id: string; name: string; openBot: boolean }

export function AssistantModelSheet({ target, open, onOpenChange, onModelsRead, returnFocus }: {
  target: AssistantModelTarget; open: boolean; onOpenChange: (open: boolean) => void
  onModelsRead: () => void; returnFocus: () => void
}) {
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent className="overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      onCloseAutoFocus={event => { event.preventDefault(); returnFocus() }}>
      <SheetHeader className="shrink-0 border-b pe-12">
        <div className="flex min-w-0 items-center gap-3">
          <IconTile variant="frame" size="sm"><Layers aria-hidden /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <SheetTitle>模型列表</SheetTitle>
            <SheetDescription className="wrap-anywhere">{target.name}</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-2">
        {target.openBot ? <EmptyState icon={<Layers />} title="此助手未提供模型列表" desc="模型由对应的 OpenBot 管理。" />
          : open && <ModelListContent key={target.id} id={target.id} onModelsRead={onModelsRead} />}
      </div>
    </SheetContent>
  </Sheet>
}
