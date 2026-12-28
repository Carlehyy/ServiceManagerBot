import { useState, useEffect } from 'react'
import { toast } from 'sonner'
import { Library, Plus, RefreshCw } from 'lucide-react'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { AlertDialogContent } from '@/components/dialog-content'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Spinner } from '@/components/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import {
  useNews,
  reason,
  Paging,
  time,
  type Source,
  type Article,
  type Settings,
  type Dashboard,
  type Analysis,
} from './NewsControls'
import { NewsLibrary } from './NewsLibrary'
import { Switch } from '@/components/ui/switch'
import { SourceEditor, ArticleEditor, Models } from './NewsSettings'
import { HotTopicsEmpty, HotTopicsError } from './HotTopicsStates'

const path = '/api/admin/team/hot-topics'
type Preview = {
  total: number
  skipped: number
  analysis: Analysis | null
  items: { title: string; time: number; media: number; enriched: boolean; duplicate: boolean }[]
}
export default function NewsAdmin() {
  const [tab, setTab] = useState('sources')
  const [page, change] = useState(1)
  const [q, filter] = useState('')
  const [pending, setPending] = useState(false)
  const [source, edit] = useState<Source | null | undefined>()
  const [library, openLibrary] = useState(false)
  const [article, manage] = useState<Article>()
  const [preview, show] = useState<{ id: string; value: Preview }>()
  const [collection, setCollection] = useState<{ id: string; name: string; revision: number }>()
  const { data, error, refresh } = useNews<Dashboard>(path + '?' + new URLSearchParams({ page: String(page), q }), true)
  useEffect(() => {
    if (!data?.running) return
    const timer = setTimeout(refresh, 1800)
    return () => clearTimeout(timer)
  }, [data, refresh])
  async function send(input: object, message: string, save = false) {
    setPending(true)
    try {
      const result = await api<Preview>(save ? 'PUT' : 'POST', path, input)
      if ('source' in input && typeof input.source === 'string' && result.items)
        show({ id: input.source, value: result })
      else show(undefined)
      toast.success(message)
      refresh()
      return true
    } catch (e) {
      toast.error(reason(e))
      return false
    } finally {
      setPending(false)
    }
  }
  if (error) return <HotTopicsError message={error} onRetry={refresh} />
  if (!data)
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">正在加载热点配置</span>
        <Skeleton className="h-8 w-60" />
        <Skeleton className="h-44 w-full" />
      </div>
    )
  const { settings, articles, activity, running } = data
  const save = (s: Settings) => send(s, '已保存', true)
  const disabled = pending || running
  function previewSource(action: 'preview' | 'trial', id: string) {
    void send({ action, source: id, revision: settings.revision }, '预览已更新')
  }
  async function collect() {
    if (!collection || collection.revision !== settings.revision || disabled || !settings.hasKey) return
    await send({ action: 'run', source: collection.id, revision: collection.revision }, '采集已启动，结果显示在信源下方')
    setCollection(undefined)
  }
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-4">
      <Tabs value={tab} onValueChange={setTab} className="gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList>
            <TabsTrigger value="sources">信源</TabsTrigger>
            <TabsTrigger value="model">采集设置</TabsTrigger>
            <TabsTrigger value="articles">内容管理</TabsTrigger>
          </TabsList>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="刷新配置"
            disabled={pending}
            onClick={refresh}
          >
            <RefreshCw />
          </Button>
        </div>
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant={running ? 'info-light' : settings.enabled ? 'success-light' : 'outline'}>
            {running ? '正在处理' : settings.enabled ? '自动采集开启' : '自动采集关闭'}
          </Badge>
          <span>
            今日调用 {data.calls} / {settings.daily}
          </span>
          <span>{data.tokens.toLocaleString()} Token</span>
          {!settings.hasKey && tab === 'sources' && (
            <Button size="sm" variant="link" onClick={() => setTab('model')}>
              配置平台模型
            </Button>
          )}
          {settings.legacy && <Badge variant="warning-light">社区已回退至旧版</Badge>}
        </div>
        <TabsContent value="sources" className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-muted-foreground">{settings.sources.length} 个信源</span>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || settings.sources.length >= 40}
                onClick={() => edit(null)}
              >
                <Plus data-icon="inline-start" />
                自定义信源
              </Button>
              <Button type="button" size="sm" disabled={disabled} onClick={() => openLibrary(true)}>
                <Library data-icon="inline-start" />
                预置信源库
              </Button>
            </div>
          </div>
          {!!settings.sources.length && <p className="text-xs text-muted-foreground">
            试抓预览信源，试跑用模型分析一条内容。两者都不发布到社区。
          </p>}
          {!settings.sources.length ? (
            <HotTopicsEmpty title="还没有信源" desc="从预置信源库勾选，或自定义 RSS、Atom 和 JSON 接口。" />
          ) : (
            <Frame>
              {settings.sources.map((s) => {
                const last = activity[s.id],
                  sample = preview?.id === s.id ? preview.value : null
                return (
                  <FramePanel key={s.id} className="flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold">{s.name}</h3>
                        <Badge variant="outline">{s.format.toUpperCase()}</Badge>
                        {s.internal && <Badge variant="outline">内网</Badge>}
                        <span className="text-xs text-muted-foreground">
                          {s.enabled ? '每 ' + s.interval + ' 分钟' : '已暂停'} ·{' '}
                          {s.mode === 'signal' ? '仅计热度' : '正式报道'}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Switch
                          aria-label={s.name + '参与自动采集'}
                          disabled={disabled}
                          checked={s.enabled}
                          onCheckedChange={(enabled) =>
                            void save({
                              ...settings,
                              sources: settings.sources.map((x) => (x.id === s.id ? { ...s, enabled } : x)),
                            })
                          }
                        />
                        <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => edit(s)}>
                          编辑
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={disabled}
                          onClick={() => previewSource('preview', s.id)}
                        >
                          试抓
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={disabled || !settings.hasKey}
                          onClick={() => previewSource('trial', s.id)}
                        >
                          试跑
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={disabled || !settings.hasKey}
                          onClick={() => setCollection({ id: s.id, name: s.name, revision: settings.revision })}
                        >
                          立即采集
                        </Button>
                      </div>
                    </div>
                    {last && (
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={last.ok ? 'success-light' : 'warning-light'}>{last.ok ? '成功' : '异常'}</Badge>
                        <span>
                          {time(last.at)} · {last.message}
                        </span>
                        {!last.ok && last.lastOk && <span>上次成功 {time(last.lastOk)}</span>}
                      </div>
                    )}
                    {sample && (
                      <div className="flex flex-col gap-2 text-sm">
                        <h3 className="font-medium">
                          预览 · 获取 {sample.total}，跳过 {sample.skipped}
                        </h3>
                        {sample.items.map((m, i) => (
                          <p key={i}>
                            {time(m.time)} · {m.title} {m.enriched ? '· 已补采原文' : ''}{' '}
                            {m.media ? '· ' + m.media + ' 个媒体' : ''} {m.duplicate ? '· 已收录' : ''}
                          </p>
                        ))}
                        {sample.analysis && (
                          <>
                            <h3 className="font-semibold">
                              {sample.analysis.title} · {sample.analysis.score} 分
                            </h3>
                            <p>{sample.analysis.summary}</p>
                            <p className="text-muted-foreground">
                              {sample.analysis.relevant ? '团队价值' : '过滤原因'} · {sample.analysis.reason}
                            </p>
                          </>
                        )}
                      </div>
                    )}
                  </FramePanel>
                )
              })}
            </Frame>
          )}
          <AlertDialog open={collection !== undefined} onOpenChange={open => { if (!open && !pending) setCollection(undefined) }}>
            {collection && <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>立即采集？</AlertDialogTitle>
                <AlertDialogDescription className="wrap-anywhere">
                  将采集「{collection.name}」并使用平台模型额度。符合发布条件的内容可能出现在团队开放社区，采集结果显示在该信源下方。
                </AlertDialogDescription>
              </AlertDialogHeader>
              {collection.revision !== settings.revision && <p role="status" className="text-sm text-muted-foreground">信源配置已更新，请关闭后重新确认。</p>}
              <AlertDialogFooter>
                <AlertDialogCancel variant="ghost" disabled={pending}>取消</AlertDialogCancel>
                <AlertDialogAction disabled={disabled || !settings.hasKey || collection.revision !== settings.revision} onClick={event => {
                  event.preventDefault()
                  void collect()
                }}>
                  {pending && <Spinner data-icon="inline-start" />}确认采集
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>}
          </AlertDialog>
        </TabsContent>
        <TabsContent value="model">
          <Models
            key={settings.revision}
            settings={settings}
            save={save}
            pending={disabled}
            probe={() => void send({ action: 'probe', revision: settings.revision }, '模型测试通过')}
          />
        </TabsContent>
        <TabsContent value="articles" className="flex min-w-0 flex-col gap-3">
          <Input
            aria-label="搜索报道"
            placeholder="搜索标题、信源或状态"
            value={q}
            maxLength={100}
            onChange={(e) => {
              change(1)
              filter(e.target.value)
            }}
          />
          {!articles.length ? (
            <HotTopicsEmpty title="暂无报道" desc="请检查信源采集结果或搜索条件" />
          ) : (
            <Frame spacing="sm">
              {articles.map((a) => (
                <FramePanel key={a.id} className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant={a.status === '已发布' ? 'success-light' : 'outline'}>{a.status}</Badge>
                      {a.featured && a.status === '已发布' && <Badge variant="outline">精选</Badge>}
                      <span>
                        {a.source} · {time(a.time)} · {a.score} 分
                      </span>
                    </div>
                    <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => manage(a)}>
                      管理
                    </Button>
                  </div>
                  <h3 className="text-sm font-semibold">{a.title || a.original}</h3>
                  {a.summary && <p className="text-sm">{a.summary}</p>}
                  {a.reason && (
                    <p className="text-xs text-muted-foreground">
                      {a.status === '已发布' && '团队价值 · '}
                      {a.reason}
                    </p>
                  )}
                  {a.url && (
                    <a
                      className="text-xs text-primary underline"
                      href={a.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {a.original}
                    </a>
                  )}
                </FramePanel>
              ))}
            </Frame>
          )}
          <Paging {...{ page, change, total: data.total, size: 30 }} />
        </TabsContent>
      </Tabs>
      {library && <NewsLibrary settings={settings} pending={disabled} save={save} close={() => openLibrary(false)} />}
      {source !== undefined && (
        <SourceEditor
          initial={source}
          settings={settings}
          pending={pending}
          save={save}
          close={() => edit(undefined)}
        />
      )}
      {article && (
        <ArticleEditor
          {...{ article, articles, pending }}
          close={() => manage(undefined)}
          submit={async (v) => {
            if (await send(v, '报道已更新')) manage(undefined)
          }}
        />
      )}
    </div>
  )
}
