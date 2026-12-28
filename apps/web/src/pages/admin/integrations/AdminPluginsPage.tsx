import { useEffect, useState } from 'react'
import { RefreshCw, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/reui/alert'
import { PluginDownload } from './PluginDownload'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardAction, CardTitle, CardDescription, CardFooter } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/spinner'
import type { PluginMarketStore } from '../../../../../smbot/src/integrations/plugins/market'
import { PluginIcon, category } from './PluginDetails'
import { PluginUpload, managementRoot } from './PluginUpload'

type Catalog = ReturnType<PluginMarketStore['management']> & { page: string }
export default function AdminPluginsPage() {
  const [catalog, setCatalog] = useState<Catalog>()
  const [upload, setUpload] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  async function request(method: 'GET' | 'POST' | 'PUT', data?: unknown, signal?: AbortSignal) {
    setBusy(true)
    setError('')
    try {
      const body = method === 'GET' ? undefined : { page: catalog?.page, revision: catalog?.revision, data }
      const result = await api<Catalog>(method, managementRoot, body, { signal })
      if (signal?.aborted) return
      setCatalog(result)
      setUpload(false)
      if (method !== 'GET') toast.success(method === 'POST' ? '已发布到插件市场' : '已更新上架状态')
    } catch (e) {
      if (signal?.aborted) return
      if (e instanceof ApiError && [401, 403, 409].includes(e.status)) {
        setUpload(false)
        setCatalog(undefined)
      }
      setError(e instanceof ApiError ? e.message : '无法更新市场目录，请重试')
    } finally {
      if (!signal?.aborted) setBusy(false)
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    void request('GET', undefined, controller.signal)
    return () => controller.abort()
  }, [])
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-4">
      {!upload && error && (
        <Alert variant="destructive">
          <AlertTitle>市场操作未完成</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void request('GET')}>
              重试
            </Button>
          </AlertAction>
        </Alert>
      )}
      {!catalog && busy && <Skeleton className="min-h-32" role="status" aria-label="正在加载市场插件" />}
      {catalog && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="text-sm text-muted-foreground">
              已上架 {catalog.entries.filter((e) => e.listed).length} 个，下架不影响已安装的版本
            </p>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => void request('GET')}>
                {busy ? <Spinner data-icon="inline-start" /> : <RefreshCw aria-hidden data-icon="inline-start" />}刷新
              </Button>
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setError('')
                  setUpload(true)
                }}
              >
                <Upload aria-hidden data-icon="inline-start" />
                上传插件
              </Button>
            </div>
          </div>
          <ul
            aria-label="市场管理"
            className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4"
          >
            {catalog.entries.map((entry) => (
              <li key={entry.id} className="flex min-w-0">
                <Card className="min-w-0 flex-1">
                  <CardHeader className="flex-1">
                    <div className="flex min-w-0 items-start gap-3">
                      <PluginIcon m={entry} />
                      <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                        <CardTitle>{entry.name}</CardTitle>
                        <CardDescription>{entry.description}</CardDescription>
                        <span className="text-xs text-muted-foreground">
                          {category(entry)} · {entry.id}
                        </span>
                      </div>
                    </div>
                    <CardAction>
                      <Badge variant={entry.listed ? 'outline' : 'warning-light'}>
                        {entry.listed ? '已上架' : '已下架'}
                      </Badge>
                    </CardAction>
                  </CardHeader>
                  <CardFooter className="flex flex-wrap justify-between gap-2">
                    <div className="min-w-0 flex-1 text-xs text-muted-foreground wrap-anywhere">
                      {entry.kind === 'octop' && 'Octop · '}v{entry.version}
                      {entry.versions.length > 1 && <p>历史版本 {entry.versions.slice(1).join('、')}</p>}
                    </div>
                    <PluginDownload source="management" plugin={entry} versions={entry.versions} disabled={busy} />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      aria-label={(entry.listed ? '下架' : '上架') + entry.name}
                      onClick={() => void request('PUT', { id: entry.id, listed: !entry.listed })}
                    >
                      {entry.listed ? '下架' : '上架'}
                    </Button>
                  </CardFooter>
                </Card>
              </li>
            ))}
          </ul>
          {upload && (
            <PluginUpload
              session={catalog}
              marketEntries={catalog.entries}
              busy={busy}
              error={error}
              close={() => {
                setError('')
                setUpload(false)
              }}
              save={(data) => void request('POST', data)}
            />
          )}
        </>
      )}
    </div>
  )
}
