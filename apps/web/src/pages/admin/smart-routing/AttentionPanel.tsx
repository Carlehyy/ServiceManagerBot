import { useEffect, useRef, useState } from 'react'
import { BellRing, Check, X } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { listSmartRoutingAttention, smartRoutingErrorMessage, updateSmartRoutingAttention, type SmartRoutingAttention, type SmartRoutingPage } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'

const EMPTY: SmartRoutingPage<SmartRoutingAttention> = { items: [], total: 0, page: 1, pageSize: 20 }

/** 需要你处理：只有助手明确需要决定、运行失败或排队超时时才出现；处理完就离开这里。 */
export function AttentionPanel({ onChanged }: { onChanged: () => void }) {
  const [page, setPage] = useState(1)
  const [data, setData] = useState(EMPTY)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [acting, setActing] = useState<string | null>(null)
  const sequence = useRef(0)

  useEffect(() => {
    const request = ++sequence.current
    const controller = new AbortController()
    setState('loading')
    listSmartRoutingAttention(page, controller.signal)
      .then(result => {
        if (request !== sequence.current) return
        setData(result)
        setState('ready')
      })
      .catch(caught => {
        if (request !== sequence.current || controller.signal.aborted) return
        setError(smartRoutingErrorMessage(caught, '待办加载失败，请稍后重试'))
        setState('error')
      })
    return () => { controller.abort() }
  }, [page, reload])

  const act = async (id: string, status: 'handled' | 'ignored') => {
    setActing(id)
    try {
      await updateSmartRoutingAttention(id, status)
      setReload(value => value + 1)
      onChanged()
    } catch (caught) {
      setError(smartRoutingErrorMessage(caught, '操作未完成，请稍后重试'))
      setState('error')
    } finally {
      setActing(null)
    }
  }

  const pages = Math.max(1, Math.ceil(data.total / Math.max(1, data.pageSize)))

  return <Frame spacing="sm">
    <FrameHeader className="gap-3">
      <div className="flex min-w-0 items-start gap-2">
        <IconTile variant="soft" size="sm" className="text-warning-foreground dark:text-warning" aria-hidden><BellRing /></IconTile>
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-h-8 items-center"><FrameTitle role="heading" aria-level={2}>需要你处理</FrameTitle></div>
          <FrameDescription>助手顺利完成的处理不会出现在这里，它们只在执行记录里。</FrameDescription>
        </div>
      </div>
    </FrameHeader>
    <FramePanel className="p-0">
      {state === 'error'
        ? <div className="p-4"><Alert variant="destructive">
          <AlertTitle>待办加载失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>重试</Button></AlertAction>
        </Alert></div>
        : state === 'loading'
          ? <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite" aria-label="正在加载待办">
            <span className="sr-only">正在加载待办</span>
            {[0, 1, 2].map(item => <Skeleton key={item} className="h-16 w-full" />)}
          </div>
          : data.items.length === 0
            ? <EmptyState icon={<BellRing />} title="没有需要你处理的事项" desc="助手处理完成的结果只留在执行记录里，不会打扰你。" />
            : <ul aria-label="需要你处理的事项" className="divide-y">
              {data.items.map(item => <li key={item.id} className="flex min-w-0 flex-col gap-3 p-4">
                <div className="flex min-w-0 items-center gap-3">
                  <IconTile variant="soft" size="sm" className="text-warning-foreground dark:text-warning" aria-hidden><BellRing /></IconTile>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium break-words">{item.title}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">{formatRoutingTime(item.createdAt)}</span>
                  </div>
                </div>
                <p className="text-sm whitespace-pre-wrap break-words">{item.summary}</p>
                {item.options.length > 0 && <ul aria-label="可选方案" className="flex flex-col gap-1.5">
                  {item.options.map((option, index) => <li key={option} className="flex items-start gap-2">
                    <Badge variant="warning-light" radius="full" className="tabular-nums" aria-hidden>{index + 1}</Badge>
                    <span className="text-sm break-words">{option}</span>
                  </li>)}
                </ul>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" disabled={acting === item.id} onClick={() => void act(item.id, 'handled')}>
                    {acting === item.id ? <Spinner data-icon="inline-start" /> : <Check data-icon="inline-start" aria-hidden />}已处理
                  </Button>
                  <Button type="button" variant="ghost" size="sm" disabled={acting === item.id} onClick={() => void act(item.id, 'ignored')}>
                    <X data-icon="inline-start" aria-hidden />忽略
                  </Button>
                </div>
              </li>)}
            </ul>}
    </FramePanel>
    {data.total > 0 && <FrameFooter className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground tabular-nums">第 {data.page} / {pages} 页，共 {data.total} 条</span>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>上一页</Button>
        <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(value => value + 1)}>下一页</Button>
      </div>
    </FrameFooter>}
  </Frame>
}
