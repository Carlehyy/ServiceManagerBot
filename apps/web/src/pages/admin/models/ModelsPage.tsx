import { useEffect, useState } from 'react'
import { Cloud, HardDrive, Plus, RefreshCw, Star, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { EmptyState } from '@/components/layout'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Frame, FrameHeader, FrameTitle, FrameDescription, FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Alert, AlertTitle, AlertDescription, AlertAction } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/spinner'
import { AlertDialogContent } from '@/components/dialog-content'
import {
  AlertDialog,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogMedia,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog'
import {
  blank,
  categories,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  reasoning,
  kinds,
  presets,
  protocols,
  slotNames,
  editable,
  type Draft,
  type Kind,
  type Change,
  type Snapshot,
  type PublicProvider,
} from './catalog'
import { ProviderLogo, ProviderStatus } from './ProviderIdentity'
import { presetOf } from './providerStatus'
import { ProviderEditor } from './ProviderEditor'

function initialTab() {
  const tab = new URLSearchParams(location.search).get('tab')
  return kinds.find((k) => k === tab) ?? 'chat'
}
export default function ModelsPage() {
  const [kind, setKind] = useState<Kind>(initialTab)
  const [data, setData] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState(false)
  const [draft, setDraft] = useState<Draft>()
  const [remove, setRemove] = useState<PublicProvider>()
  const [local, setLocal] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    api<Snapshot>('GET', '/api/models', undefined, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setData(result)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法读取模型配置，请稍后重试')
      })
    return () => controller.abort()
  }, [reload])
  useEffect(() => {
    const rail = document.getElementById('model-categories')
    const current = rail?.querySelector<HTMLElement>('[aria-selected=true]')
    if (rail && current)
      rail.scrollLeft =
        current.getBoundingClientRect().left -
        rail.getBoundingClientRect().left +
        rail.scrollLeft -
        (rail.clientWidth - current.clientWidth) / 2
  }, [kind])
  function refresh() {
    setError('')
    setData(undefined)
    setReload((n) => n + 1)
  }
  async function mutate(change: Change) {
    setPending(true)
    try {
      const next = await api<Snapshot>('PUT', '/api/models', change)
      setData(next)
      setDraft(undefined)
      setRemove(undefined)
      toast.success(change.action === 'delete' ? '已删除' : change.action === 'prefer' ? '已更新首选项' : '配置已保存')
    } catch (e) {
      const message = e instanceof ApiError ? e.message : '操作失败，请稍后重试'
      if (change.action === 'save') throw new Error(message)
      setRemove(undefined)
      toast.error(message)
    } finally {
      setPending(false)
    }
  }
  const active = categories[kind]
  const providers = data?.providers.filter((p) => p.kind === kind) ?? []
  const byPreset = new Map<string, PublicProvider>()
  for (const provider of providers) {
    const preset = presetOf(provider)
    if (preset && (!byPreset.has(preset.name) || provider.presetName)) byPreset.set(preset.name, provider)
  }
  const pool = kind === 'chat' || kind === 'embedding'
  const add = (
    <Button type="button" disabled={pending} onClick={() => setDraft(blank(kind))}>
      <Plus data-icon="inline-start" />
      自定义服务
    </Button>
  )
  return (
    <div className="min-w-0">
      <WorkspaceTabs
        className="min-w-0 gap-4"
        value={kind}
        onValueChange={(v) => {
          setKind(v as Kind)
          setLocal(false)
          const url = new URL(location.href)
          url.searchParams.set('tab', v)
          history.replaceState(history.state, '', url)
        }}
      >
        <div id="model-categories" className="min-w-0 overflow-x-auto overflow-y-hidden">
          <TabsList aria-label="模型类型" className="min-w-full align-top">
            {kinds.map((k) => {
              const { icon: Icon, label } = categories[k]
              return (
                <TabsTrigger key={k} value={k}>
                  <Icon aria-hidden />
                  {label}
                </TabsTrigger>
              )
            })}
          </TabsList>
        </div>
        <TabsContent key={kind} value={kind} className="flex min-w-0 flex-col gap-6">
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>加载失败</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
              <AlertAction>
                <Button type="button" size="sm" variant="outline" onClick={refresh}>
                  重试
                </Button>
              </AlertAction>
            </Alert>
          ) : !data ? (
            <div role="status" aria-label="加载配置" className="grid gap-4">
              <Skeleton className="h-40" />
              <Skeleton className="h-56" />
            </div>
          ) : (
            <>
              <Frame spacing="sm">
                <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <FrameTitle>
                      {pool ? '模型池' : '已配置服务'} ·{' '}
                      {pool ? providers.reduce((n, p) => n + p.models.length, 0) : providers.length}
                    </FrameTitle>
                    <FrameDescription>{active.description}</FrameDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" variant="outline" disabled={pending} onClick={refresh}>
                      <RefreshCw data-icon="inline-start" />
                      刷新
                    </Button>
                    {providers.length > 0 && add}
                  </div>
                </FrameHeader>
                {!providers.length ? (
                  <FramePanel>
                    <EmptyState
                      icon={<active.icon />}
                      title={'暂无' + active.label}
                      desc="从下方选择预设，或添加自定义服务。"
                      action={add}
                    />
                  </FramePanel>
                ) : (
                  providers.map((p) => (
                    <FramePanel key={p.id} className="flex min-w-0 flex-col gap-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <ProviderLogo provider={p} />
                          <span className="break-all font-medium">{p.name}</span>
                          <ProviderStatus provider={p} />
                          <Badge variant="outline">{protocols[p.protocol]}</Badge>
                        </div>
                        <div className="flex gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={pending}
                            onClick={() => setDraft(editable(p))}
                          >
                            编辑
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={pending}
                            onClick={() => setRemove(p)}
                          >
                            删除
                          </Button>
                        </div>
                      </div>
                      {p.models.map((m) => (
                        <div key={m.slot + m.name} className="flex min-w-0 items-center gap-2">
                          <Badge variant="outline">{slotNames[m.slot]}</Badge>
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="break-all font-mono text-sm">
                              {m.enabled === false && <Badge variant="outline">已停用</Badge>}
                              {m.alias ? m.alias + ' · ' + m.name : m.name}
                              {m.dimensions ? ' · ' + m.dimensions + ' 维' : ''}
                              {m.voice ? ' · ' + m.voice : ''}
                            </span>
                            {m.slot === 'chat' && (
                              <div className="flex flex-col gap-0.5 text-xs text-muted-foreground tabular-nums sm:flex-row sm:flex-wrap sm:gap-x-3">
                                <span>上下文 {m.contextWindow ?? '默认 ' + DEFAULT_CONTEXT}</span>
                                <span>最大输出 {m.maxTokens ?? '默认 ' + DEFAULT_OUTPUT}</span>
                                <span>思考深度 {reasoning[m.reasoning ?? 'auto']}</span>
                              </div>
                            )}
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant={m.preferred ? 'outline' : 'ghost'}
                            aria-pressed={m.preferred}
                            disabled={pending || !p.enabled || m.enabled === false || (p.registrationOnly && !m.preferred)}
                            onClick={() =>
                              mutate({
                                action: 'prefer',
                                revision: data.revision,
                                id: p.id,
                                slot: m.slot,
                                name: m.name,
                              })
                            }
                          >
                            <Star data-icon="inline-start" fill={m.preferred ? 'currentColor' : 'none'} />
                            {m.preferred ? '取消首选' : '设为首选'}
                          </Button>
                        </div>
                      ))}
                    </FramePanel>
                  ))
                )}
              </Frame>
              <Frame spacing="sm">
                <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
                  <FrameTitle>预设服务商</FrameTitle>
                  {pool && (
                    <div className="flex gap-1">
                      {[false, true].map((on) => (
                        <Button
                          key={String(on)}
                          type="button"
                          size="sm"
                          variant={local === on ? 'outline' : 'ghost'}
                          aria-pressed={local === on}
                          onClick={() => setLocal(on)}
                        >
                          {on ? <HardDrive data-icon="inline-start" /> : <Cloud data-icon="inline-start" />}
                          {on ? '本地' : '云端'}
                        </Button>
                      ))}
                    </div>
                  )}
                </FrameHeader>
                <div className="grid min-w-0 grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                  {presets[kind]
                    .filter((p) => !pool || p.endpoint.startsWith('http:') === local)
                    .map((p) => {
                      const saved = byPreset.get(p.name)
                      return (
                        <FramePanel key={p.name} className="flex min-w-0 items-center justify-between gap-2">
                          <ProviderLogo provider={p} large />
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium">{p.name}</span>
                              <ProviderStatus provider={saved} />
                            </div>
                            <span className="truncate text-xs text-muted-foreground">
                              {new URL(saved?.endpoint ?? p.endpoint).host}
                            </span>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={pending}
                            aria-label={(saved ? '编辑' : '配置') + p.name}
                            onClick={() => setDraft(saved ? editable(saved) : p)}
                          >
                            {saved ? '编辑' : '配置'}
                          </Button>
                        </FramePanel>
                      )
                    })}
                </div>
              </Frame>
              {draft && (
                <ProviderEditor
                  initial={draft}
                  existing={providers.find((p) => p.id === draft.id)}
                  revision={data.revision}
                  save={mutate}
                  close={() => setDraft(undefined)}
                />
              )}
              <AlertDialog
                open={!!remove}
                onOpenChange={(open) => {
                  if (!open && !pending) setRemove(undefined)
                }}
              >
                <AlertDialogContent
                  size="sm"
                  returnFocusTo={() => document.querySelector('[role=tab][aria-selected=true]')}
                >
                  <AlertDialogHeader>
                    <AlertDialogMedia className="bg-destructive/10 text-destructive">
                      <Trash2 />
                    </AlertDialogMedia>
                    <AlertDialogTitle>删除服务？</AlertDialogTitle>
                    <AlertDialogDescription className="break-all">
                      将删除「{remove?.name}」及其模型和凭据，无法恢复。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={pending} variant="ghost">
                      取消
                    </AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      disabled={pending}
                      onClick={(e) => {
                        e.preventDefault()
                        if (remove) void mutate({ action: 'delete', id: remove.id, revision: data.revision })
                      }}
                    >
                      {pending ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}删除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          )}
        </TabsContent>
      </WorkspaceTabs>
    </div>
  )
}
