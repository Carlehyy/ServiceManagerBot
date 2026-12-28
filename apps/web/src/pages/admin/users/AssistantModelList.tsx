import { useEffect, useState } from 'react'
import { Layers } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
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

function ModelListContent({ id }: { id: string }) {
  const [result, setResult] = useState<ModelList>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const timeout = AbortSignal.timeout(30_000)
    void api<ModelList>('GET', '/api/admin/digital-employee/agents/' + encodeURIComponent(id) + '/model-list', undefined,
      { signal: AbortSignal.any([controller.signal, timeout]) }).then(data => {
        if (!Array.isArray(data?.models)) throw Error('模型列表格式有误')
        if (!controller.signal.aborted) setResult(data)
      }).catch(reason => {
        if (!controller.signal.aborted) setError(timeout.aborted ? '读取超时，请重试。' : digitalEmployeeErrorMessage(reason, '请稍后重试。'))
      })
    return () => controller.abort()
  }, [id, attempt])

  if (error) return <Alert variant="warning" role="status">
    <AlertTitle>模型列表读取失败</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => { setError(''); setAttempt(value => value + 1) }}>重试</Button></AlertAction>
  </Alert>
  if (!result) return <div className="flex flex-col gap-3" role="status" aria-label="正在读取模型列表">
    {[0, 1, 2].map(row => <Skeleton key={row} className="h-9 w-full" />)}
  </div>
  if (!result.models.length && !result.fetchedAt) return <EmptyState icon={<Layers />} title="暂无模型"
    desc={result.reason ? emptyReasons[result.reason] : '此助手未报告可选模型。'} />
  const groups = modelGroups(result.models.map(model => model.id), result.models)
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <span className="tabular-nums">{result.models.length} 个模型</span>
      {!!result.fetchedAt && <time dateTime={new Date(result.fetchedAt).toISOString()} className="tabular-nums">
        {result.recorded ? '上次记录' : '最近读取'} · {new Date(result.fetchedAt).toLocaleString('zh-CN')}
      </time>}
    </div>
    {[...groups].map(([provider, ids]) => <div key={provider} className="flex min-w-0 flex-col gap-1">
      {provider && <h3 className="text-xs font-medium text-muted-foreground">{provider}</h3>}
      <ul className="divide-y">
        {ids.map(id => <li key={id} className="flex items-center justify-between gap-2 py-2">
          <span className="min-w-0 wrap-anywhere" title={id}>{choiceLabel(id, provider, false)}</span>
          {id === result.defaultModel && <Badge variant="outline" className="shrink-0">默认</Badge>}
        </li>)}
      </ul>
    </div>)}
  </>
}

export type AssistantModelTarget = { id: string; name: string; openBot: boolean }

export function AssistantModelSheet({ target, open, onOpenChange, returnFocus }: {
  target: AssistantModelTarget; open: boolean; onOpenChange: (open: boolean) => void; returnFocus: () => void
}) {
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent className="overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      onCloseAutoFocus={event => { event.preventDefault(); returnFocus() }}>
      <SheetHeader className="shrink-0 border-b pe-12">
        <SheetTitle>模型列表</SheetTitle>
        <SheetDescription className="wrap-anywhere">{target.name}</SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-4">
        {target.openBot ? <EmptyState icon={<Layers />} title="此助手未提供模型列表" desc="模型由对应的 OpenBot 管理。" />
          : open && <ModelListContent key={target.id} id={target.id} />}
      </div>
    </SheetContent>
  </Sheet>
}
