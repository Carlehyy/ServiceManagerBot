import { useCallback, useEffect, useRef, useState } from 'react'
import { Blocks, Plus, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { createSharedApp, listSharedApps, sharedAppsErrorMessage, setSharedAppPublished, updateSharedApp, type SharedApp } from './sharedAppsApi'
import { SharedAppBuilderDialog } from './SharedAppBuilderDialog'
import { SharedAppDetail } from './SharedAppDetail'
import { sharedAppHistoryState, sharedAppIdFromSearch, sharedAppSearch, sortSharedApps } from './sharedAppsFlow'

function AppRow({ app, pending, onOpen, onPublish }: {
  app: SharedApp; pending: boolean; onOpen: (trigger: HTMLButtonElement) => void; onPublish: () => void
}) {
  return <TableRow>
    <TableCell className="min-w-48">
      <div className="flex min-w-0 flex-col gap-1"><span className="flex flex-wrap items-center gap-2 font-medium">{app.name}
        <Badge variant={app.published ? 'outline' : 'outline'}>{app.published ? '团队可用' : '草稿'}</Badge></span>
        <span className="line-clamp-2 text-sm text-muted-foreground">{app.description || `${app.fields.length} 项团队信息`}</span></div>
    </TableCell>
    <TableCell className="text-muted-foreground">{app.fields.length} 项信息</TableCell>
    <TableCell className="text-right"><div className="flex justify-end gap-2">
      <Button type="button" variant="outline" size="sm" data-shared-app-open={app.id} onClick={event => onOpen(event.currentTarget)}>打开</Button>
      {app.ownedByMe && <Button type="button" variant={app.published ? 'ghost' : 'outline'} size="sm" disabled={pending} onClick={onPublish}>
        {pending && <Spinner data-icon="inline-start" />}{app.published ? '停止共享' : '发布给团队'}
      </Button>}
    </div></TableCell>
  </TableRow>
}

function AppTable({ apps, pendingAppId, onOpen, onPublish }: {
  apps: SharedApp[]; pendingAppId: string | null; onOpen: (app: SharedApp, trigger: HTMLButtonElement) => void; onPublish: (app: SharedApp, published: boolean) => void
}) {
  return <Table><TableHeader><TableRow><TableHead>应用</TableHead><TableHead>内容</TableHead><TableHead className="text-right">操作</TableHead></TableRow></TableHeader><TableBody>
    {apps.map(app => <AppRow key={app.id} app={app} pending={pendingAppId === app.id} onOpen={trigger => onOpen(app, trigger)} onPublish={() => onPublish(app, !app.published)} />)}
  </TableBody></Table>
}

export function SharedAppsPage() {
  const [apps, setApps] = useState<SharedApp[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(() => typeof window === 'undefined' ? null : sharedAppIdFromSearch(window.location.search))
  const [builderOpen, setBuilderOpen] = useState(false)
  const [editing, setEditing] = useState<SharedApp | null>(null)
  const [saving, setSaving] = useState(false)
  const [builderError, setBuilderError] = useState('')
  const [pendingAppId, setPendingAppId] = useState<string | null>(null)
  const operationLock = useRef(false)
  const returnFocusRef = useRef<HTMLButtonElement | null>(null)
  const setSelectedFromUrl = useCallback((id: string | null, mode: 'push' | 'replace') => {
    if (typeof window === 'undefined') return
    const search = sharedAppSearch(window.location.search, id)
    const url = `${window.location.pathname}${search}${window.location.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    const state = window.history.state
    const nextState = sharedAppHistoryState(state, id, mode)
    if (url !== current || nextState !== state) window.history[mode === 'push' ? 'pushState' : 'replaceState'](nextState, '', url)
    setSelectedId(id)
  }, [])

  useEffect(() => {
    const sync = () => setSelectedId(sharedAppIdFromSearch(window.location.search))
    window.addEventListener('popstate', sync)
    window.addEventListener(PAGE_ANCHOR_EVENT, sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener(PAGE_ANCHOR_EVENT, sync)
    }
  }, [])

  const load = useCallback(async (refresh = false) => {
    setRefreshing(refresh)
    if (!refresh) setLoading(true)
    setLoadError('')
    try { setApps(sortSharedApps(await listSharedApps())) }
    catch (error) { setLoadError(sharedAppsErrorMessage(error, '应用目录加载失败，请重试')) }
    finally { setLoading(false); setRefreshing(false) }
  }, [])

  useEffect(() => { void load() }, [load])

  const visible = selectedId ? apps.find(app => app.id === selectedId) ?? null : null
  const openCreate = () => { setEditing(null); setBuilderError(''); setBuilderOpen(true) }
  const openEdit = () => {
    if (!visible?.ownedByMe) return
    setEditing(visible)
    setBuilderError('')
    setBuilderOpen(true)
  }

  const openApp = useCallback((app: SharedApp, trigger: HTMLButtonElement) => {
    returnFocusRef.current = trigger
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
    setSelectedFromUrl(app.id, 'push')
  }, [setSelectedFromUrl])

  const closeApp = useCallback(() => {
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
    if (window.history.state?.sharedAppDetail) {
      window.history.back()
      return
    }
    setSelectedFromUrl(null, 'replace')
  }, [setSelectedFromUrl])

  const saveApp = async (input: Pick<SharedApp, 'name' | 'description' | 'fields'>) => {
    if (operationLock.current) return
    operationLock.current = true
    setSaving(true)
    setBuilderError('')
    try {
      const next = editing ? await updateSharedApp({ ...editing, ...input }) : await createSharedApp(input)
      setApps(current => sortSharedApps([next, ...current.filter(app => app.id !== next.id)]))
      setSelectedFromUrl(next.id, editing ? 'replace' : 'push')
      setBuilderOpen(false)
      setEditing(null)
      toast.success(editing ? '应用修改已保存' : '共享应用已创建')
    } catch (error) { setBuilderError(sharedAppsErrorMessage(error, '保存失败，请重试')) }
    finally { operationLock.current = false; setSaving(false) }
  }

  const publish = async (app: SharedApp, published: boolean) => {
    if (operationLock.current) return
    operationLock.current = true
    setPendingAppId(app.id)
    try {
      const next = await setSharedAppPublished(app, published)
      setApps(current => sortSharedApps(current.map(item => item.id === next.id ? next : item)))
      toast.success(published ? '应用已发布，团队成员现在可以使用' : '应用已停止共享')
    } catch (error) { toast.error(sharedAppsErrorMessage(error, '发布状态更新失败，请刷新后重试')) }
    finally { operationLock.current = false; setPendingAppId(null) }
  }

  const refreshSelectedApp = async (id: string): Promise<SharedApp | null> => {
    try {
      const next = (await listSharedApps()).find(item => item.id === id) ?? null
      if (next) setApps(current => sortSharedApps(current.map(item => item.id === next.id ? next : item)))
      return next
    } catch { return null }
  }

  const mine = apps.filter(app => app.ownedByMe)
  const published = apps.filter(app => app.published)
  const drafts = mine.filter(app => !app.published)
  const archived = apps.filter(app => !app.published && !app.ownedByMe && app.hasMyRecord)

  useEffect(() => {
    if (loading || loadError || !selectedId) return
    if (!apps.some(app => app.id === selectedId)) setSelectedFromUrl(null, 'replace')
  }, [apps, loadError, loading, selectedId, setSelectedFromUrl])

  useEffect(() => {
    if (selectedId !== null) return
    const trigger = returnFocusRef.current
    if (!trigger?.isConnected) return
    returnFocusRef.current = null
    trigger.focus({ preventScroll: true })
  }, [selectedId])

  if (visible) return <>
    <SharedAppDetail key={visible.id} app={visible} onBack={closeApp} onEdit={openEdit} onPublishChange={publish} onRefreshApp={refreshSelectedApp} />
    <SharedAppBuilderDialog open={builderOpen} busy={saving} error={builderError} app={editing}
      onOpenChange={setBuilderOpen} onSave={saveApp} returnFocusTo={() => document.querySelector('[data-shared-app-edit]')} />
  </>

  return <div className="flex min-w-0 flex-col gap-4">
    <PageHead title="共享应用" desc="团队成员可以直接使用彼此创建的小工具" right={
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={refreshing} onClick={() => void load(true)}>
          {refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}刷新
        </Button>
        <Button type="button" data-shared-app-create onClick={openCreate}><Plus data-icon="inline-start" />创建应用</Button>
      </div>
    } />
    <p className="text-sm text-muted-foreground">从团队工具开始使用，也可以把常用的收集表单分享给大家。发布后，所有平台成员都能查看和提交记录。</p>
    <Frame>
      <FrameHeader><FrameTitle role="heading" aria-level={2}>应用目录</FrameTitle><FrameDescription>团队正在使用的工具，以及你创建的草稿</FrameDescription></FrameHeader>
      {loading && <FramePanel><div className="flex flex-col gap-3" role="status" aria-live="polite"><span className="sr-only">正在加载应用目录</span>
        {[0, 1, 2].map(item => <Skeleton key={item} className="h-16 w-full" />)}</div></FramePanel>}
      {!loading && loadError && <FramePanel><Alert variant="destructive"><AlertTitle>应用目录加载失败</AlertTitle><AlertDescription>{loadError}</AlertDescription>
        <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>
          {refreshing && <Spinner data-icon="inline-start" />}重试
        </Button></AlertAction></Alert></FramePanel>}
      {!loading && !loadError && apps.length === 0 && <FramePanel><EmptyState icon={<Blocks />} title="团队还没有共享应用"
        desc="创建一个交接事项或信息收集工具，发布后团队成员就能直接使用。"
        action={<Button type="button" data-shared-app-create onClick={openCreate}><Plus data-icon="inline-start" />创建第一个应用</Button>} /></FramePanel>}
      {!loading && !loadError && apps.length > 0 && <FramePanel>
        <div className="flex flex-col gap-5">
          {published.length > 0 && <section aria-labelledby="shared-apps-published-title" className="flex flex-col gap-1">
            <div className="flex items-center gap-2"><h2 id="shared-apps-published-title" className="text-sm font-medium">团队可用</h2><Badge variant="outline">{published.length}</Badge></div>
            <AppTable apps={published} pendingAppId={pendingAppId} onOpen={openApp} onPublish={publish} />
          </section>}
          {drafts.length > 0 && <section aria-labelledby="shared-apps-mine-title" className="flex flex-col gap-1">
            <div className="flex items-center gap-2"><h2 id="shared-apps-mine-title" className="text-sm font-medium">我创建的草稿</h2><Badge variant="outline">{drafts.length}</Badge></div>
            <AppTable apps={drafts} pendingAppId={pendingAppId} onOpen={openApp} onPublish={publish} />
          </section>}
          {archived.length > 0 && <section aria-labelledby="shared-apps-archived-title" className="flex flex-col gap-1">
            <div className="flex items-center gap-2"><h2 id="shared-apps-archived-title" className="text-sm font-medium">我的历史记录</h2><Badge variant="outline">{archived.length}</Badge></div>
            <p className="text-xs text-muted-foreground">已停止共享的应用，只保留你提交过的记录</p>
            <AppTable apps={archived} pendingAppId={pendingAppId} onOpen={openApp} onPublish={publish} />
          </section>}
        </div>
      </FramePanel>}
    </Frame>
    <SharedAppBuilderDialog open={builderOpen} busy={saving} error={builderError} app={editing}
      onOpenChange={setBuilderOpen} onSave={saveApp} returnFocusTo={() => document.querySelector('[data-shared-app-create]')} />
  </div>
}
