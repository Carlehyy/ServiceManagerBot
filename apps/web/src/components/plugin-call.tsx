import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import type { CallSummary } from '../../../smbot/src/integrations/plugins/calls'
export type Call = CallSummary & { name?: string }
export const sources = { assistant: '超级助理', debug: '调试', check: '连接检查' }
export const statuses = {
  running: '执行中',
  pending: '待确认',
  ok: '已完成',
  failed: '失败',
  unknown: '结果待核实',
  cancelled: '已取消',
  revoked: '授权已变化',
  expired: '已过期',
}
export function PluginCall({ row, detail = false }: { row: Call; detail?: boolean }) {
  const status = row.status
  const body = (
    <div className="flex min-w-0 flex-col gap-1 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-center gap-2">
        <span>
          {row.name} · {row.tool}
        </span>
        <Badge
          variant={
            status === 'ok'
              ? 'success-light'
              : status === 'failed'
                ? 'destructive-light'
                : status === 'unknown' || status === 'pending'
                  ? 'warning-light'
                  : 'info-light'
          }
        >
          {statuses[status]}
        </Badge>
        {row.count !== undefined && (
          <span>
            {row.count} 条{row.truncated ? ' · 还有更多' : ''}
          </span>
        )}
        {status === 'pending' ? (
          <span>有效至 {new Date(row.time + 600000).toLocaleTimeString()}</span>
        ) : (
          status !== 'running' && <span>{row.ms} ms</span>
        )}
      </div>
      {detail && (
        <div className="text-muted-foreground">
          {sources[row.source]} · {row.effect === 'write' ? '写入' : '读取'} · v{row.version} ·{' '}
          {new Date(row.time).toLocaleString()}
          <p>调用号 {row.id}</p>
          {!!row.fields.length && <p>输入字段 {row.fields.join('、')}</p>}
          {row.code && <p>错误类别 {row.code}</p>}
        </div>
      )}
    </div>
  )
  return detail ? <Card size="sm" className="min-w-0">
    <CardContent className="flex min-w-0 flex-col gap-1">
      <CardTitle>插件回执</CardTitle>
      {body}
    </CardContent>
  </Card> : body
}
export function Receipt({ text }: { text: string }) {
  const href = text.match(
    /^GitHub 已提交 #\d+ (https:\/\/github\.com\/[a-zA-Z0-9-]+\/[\w.-]+\/issues\/[1-9]\d*(?:#issuecomment-[1-9]\d*)?)$/,
  )?.[1]
  return href ? (
    <Button asChild variant="outline" size="sm">
      <a target="_blank" rel="noopener noreferrer" href={href}>
        在 GitHub 打开
      </a>
    </Button>
  ) : null
}
