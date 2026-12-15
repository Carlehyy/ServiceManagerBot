import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Item, ItemActions, ItemContent, ItemGroup } from '@/components/ui/item'
import { Skeleton } from '@/components/ui/skeleton'
import { auditActionLabel, errorText, splitAuditTime } from './policyView'

type AuditRecord = {
  ts: string
  operator: string
  category: string
  action: string
  target: string
  scope: string
  allowed: boolean
}

/** 每次读取的审计条数上限，与服务端日志查询一致。 */
const AUDIT_LINES = 200

/** 交办动作审计：只读展示服务端记录的最近 200 条。字段一个不省——时间、操作人、类别、动作、对象、内容范围、结果。 */
export function AuditCard({ refreshKey }: { refreshKey: number }) {
  const [records, setRecords] = useState<AuditRecord[] | null>(null)
  const [failed, setFailed] = useState(false)
  const load = useCallback(async () => {
    setFailed(false)
    try {
      const result = await botApi<{ records: AuditRecord[] }>('GET', `/audit?lines=${AUDIT_LINES}`)
      setRecords(result.records || [])
    } catch (error) {
      setFailed(true)
      toast.error(errorText(error, '审计加载失败'))
    }
  }, [])
  useEffect(() => { void load() }, [load, refreshKey])
  return <Card className="gap-3">
    <CardHeader>
      <CardTitle asChild className="text-base leading-6"><h2>
        交办动作审计<span className="ml-2 text-xs font-normal text-muted-foreground">最近 {AUDIT_LINES} 条</span>
      </h2></CardTitle>
      <CardAction><Button type="button" variant="outline" size="sm" onClick={() => void load()}><RefreshCw data-icon="inline-start" />刷新审计</Button></CardAction>
    </CardHeader>
    <CardContent className="flex flex-col gap-3">
      {failed && <Alert variant="destructive"><AlertDescription>审计加载失败，可重新刷新。</AlertDescription></Alert>}
      {records === null ? (!failed && <Skeleton className="h-20 rounded-xl" />) : records.length === 0 ? (
        <p className="rounded-xl bg-muted/40 px-4 py-6 text-center text-sm text-muted-foreground">暂无记录</p>
      ) : <div role="region" aria-label="审计记录" tabIndex={0} className="max-h-80 overflow-y-auto overscroll-contain rounded-xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
        <ItemGroup className="gap-0 divide-y divide-border">
          {records.map((record, index) => {
            const time = splitAuditTime(record.ts)
            const action = auditActionLabel(record.action)
            return <Item key={`${record.ts}-${index}`} className="flex-wrap items-start gap-x-4 gap-y-1 rounded-none px-0 py-3">
              <time dateTime={time.date ? record.ts : undefined} className="w-20 shrink-0 font-numeric text-[13px] leading-5 font-medium">
                {time.time}
                {time.date && <span className="block text-xs font-normal text-muted-foreground">{time.date}</span>}
              </time>
              <ItemContent className="basis-56 gap-0">
                <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] leading-5">
                  <span className="font-medium">{record.operator || '—'}</span>
                  <span aria-hidden>→</span>
                  <span className="font-mono text-xs">{record.target || '—'}</span>
                  <span aria-hidden>·</span>
                  <span>{action.label}</span>
                  {action.known && record.action && <span className="font-mono text-[11px] text-muted-foreground">{record.action}</span>}
                </p>
                <p className="mt-0.5 text-xs leading-5 break-words text-muted-foreground">
                  类别 {record.category || '—'} · 内容范围 {record.scope || '—'}
                </p>
              </ItemContent>
              <ItemActions className="ml-auto"><Badge variant={record.allowed ? 'default' : 'destructive'}>{record.allowed ? '成功' : '拒绝 / 失败'}</Badge></ItemActions>
            </Item>
          })}
        </ItemGroup>
      </div>}
    </CardContent>
  </Card>
}
