import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { knowledgeRequest } from './memberApi'

interface Summary {
  documents?: number
  total: number
  shared: number
  personal: number
  participants: number
  pending: number
  configured: boolean
  connected: boolean
  missingModel: boolean
  consoleUrl?: string
  bindings: { embedding: boolean; generation: boolean }
  models?: { embedding: boolean; generation: boolean }
}
export function Overview({ pending }: { pending: boolean }) {
  const [data, set] = useState<Summary>()
  const [error, fail] = useState(false)
  useEffect(() => {
    if (pending) return
    const c = new AbortController()
    fail(false)
    void knowledgeRequest<Summary>('/api/admin/knowledge/overview', 'GET', undefined, c.signal)
      .then((d) => {
        if (!c.signal.aborted) set(d)
      })
      .catch(() => {
        if (!c.signal.aborted) fail(true)
      })
    return () => c.abort()
  }, [pending])
  return (
    <Frame>
      <FrameHeader>
        <FrameTitle>平台概览</FrameTitle>
      </FrameHeader>
      <FramePanel className="flex flex-col gap-4">
        {error ? (
          <p role="alert">无法读取知识库登记，请核对配置后刷新。</p>
        ) : !data || pending ? (
          <p>正在检查服务…</p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
              {Object.entries({
                知识库总数: data.total,
                资料总数: data.documents ?? '待核对',
                仅自己可见: data.personal,
                已共享: data.shared,
                所有者与获授权人数: data.participants,
                建库待核对: data.pending,
              }).map(([name, n]) => (
                <div key={name} className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{name}</span>
                  <span className="text-lg font-semibold tabular-nums">{n}</span>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Badge variant={data.connected ? 'success-light' : 'warning-light'}>
                {data.connected ? 'WeKnora 已连接' : data.configured ? '工作区连接失败' : '服务配置不完整'}
              </Badge>
              {data.connected &&
                (['embedding', 'generation'] as const).map((k) => {
                  const known = k === 'generation' && data.missingModel ? false : data.models?.[k]
                  const bound = known === undefined && data.bindings[k]
                  return (
                    <Badge key={k} variant={known ? 'success-light' : bound ? 'outline' : 'warning-light'}>
                      {k === 'embedding' ? '向量模型' : '生成模型'} ·{' '}
                      {known ? '已登记' : known === false ? '未配置或不存在' : bound ? '已有库绑定' : '无法核对'}
                    </Badge>
                  )
                })}
              {data.consoleUrl && (
                <Button asChild variant="outline" size="sm">
                  <a href={data.consoleUrl} target="_blank" rel="noreferrer">
                    前往 WeKnora 配置
                  </a>
                </Button>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              {!data.configured
                ? '请配置服务地址、工作区密钥和向量模型 ID 后重启。'
                : !data.connected
                  ? '请检查网络、工作区授权和原登记绑定。'
                  : data.missingModel
                    ? '请配置生成模型 ID 后重启，才能创建带 Wiki 的个人库。'
                    : !data.models
                      ? '当前密钥无法读取模型清单。已有库绑定仅说明设置匹配，模型可用性请在管理端确认。'
                      : '模型登记只代表配置存在，实际解析结果以资料状态为准。'}
            </p>
          </>
        )}
      </FramePanel>
    </Frame>
  )
}
