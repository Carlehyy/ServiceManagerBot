import { useCallback, useEffect, useRef, useState } from 'react'
import { Blocks, Download, Plus, RefreshCw, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { createSharedApp, listSharedApps, sharedAppsErrorMessage, setSharedAppPublished, updateSharedApp, type SharedApp } from './sharedAppsApi'
import { SharedAppBuilderDialog } from './SharedAppBuilderDialog'
import { SharedAppCard, SharedAppCardSkeleton } from './SharedAppCard'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TemplateDialog, VersionDialog, WebUploadDialog } from './WebAppDialogs'
import { WebAppRunner } from './WebAppRunner'
import { SharedAppDetail } from './SharedAppDetail'
import { sharedAppHistoryState, sharedAppIdFromSearch, sharedAppSearch, sortSharedApps, SHARED_APP_KIND_LABELS } from './sharedAppsFlow'

const APP_GRID_CLASS = 'grid gap-4 sm:grid-cols-2 xl:grid-cols-3'
const PAGE_CLASS = 'mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-4'

function AppGrid({ apps, pendingAppId, onOpen, onPublish, onManage }: {
  apps: SharedApp[]; pendingAppId: string | null; onOpen: (app: SharedApp) => void; onPublish: (app: SharedApp, published: boolean) => void; onManage: (id: string) => void
}) {
  return <div className={APP_GRID_CLASS}>
    {apps.map(app => <SharedAppCard key={app.id} app={app} pending={pendingAppId === app.id}
      onOpen={() => onOpen(app)} onManage={() => onManage(app.id)} onPublish={() => onPublish(app, !app.published)} />)}
  </div>
}

function AppSection({ id, title, desc, apps, pendingAppId, onOpen, onPublish, onManage }: {
  id: string; title: string; desc?: string; apps: SharedApp[]; pendingAppId: string | null
  onOpen: (app: SharedApp) => void; onPublish: (app: SharedApp, published: boolean) => void; onManage: (id: string) => void
}) {
  return <section aria-labelledby={id} className="flex flex-col gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <h2 id={id} className="text-base font-semibold tracking-tight">{title}</h2>
      <Badge variant="outline" radius="full">{apps.length}</Badge>
    </div>
    {desc && <p className="text-xs text-muted-foreground">{desc}</p>}
    <AppGrid apps={apps} pendingAppId={pendingAppId} onOpen={onOpen} onPublish={onPublish} onManage={onManage} />
  </section>
}

type WebDialog = { type: 'templates' } | { type: 'upload'; app: SharedApp | null } | { type: 'manage'; id: string }

export function SharedAppsPage({ onWebTitle }: { onWebTitle?: (title: string) => void } = {}) {
  const [dialog, setDialog] = useState<WebDialog | null>(null)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [draft, setDraft] = useState(() => typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('draft'))
  const manage = (id: string) => setDialog({ type: 'manage', id })
  const close = () => setDialog(null)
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
  const setSelectedFromUrl = useCallback((id: string | null, mode: 'push' | 'replace', preview: string | null = null) => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    if (preview) params.set('draft', preview)
    else params.delete('draft')
    setDraft(preview)
    const search = sharedAppSearch(params.toString(), id)
    const url = `${window.location.pathname}${search}${window.location.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    const state = window.history.state
    const nextState = sharedAppHistoryState(state, id, mode)
    if (url !== current || nextState !== state) window.history[mode === 'push' ? 'pushState' : 'replaceState'](nextState, '', url)
    setSelectedId(id)
  }, [])

  useEffect(() => {
    const sync = () => {
      setDialog(null)
      setDraft(new URLSearchParams(window.location.search).get('draft'))
      setSelectedId(sharedAppIdFromSearch(window.location.search))
    }
    window.addEventListener('popstate', sync)
    window.addEventListener(PAGE_ANCHOR_EVENT, sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener(PAGE_ANCHOR_EVENT, sync)
    }
  }, [])

  const loadNumber = useRef(0)
  const load = useCallback(async (refresh = false) => {
    const number = ++loadNumber.current
    setRefreshing(refresh)
    if (!refresh) setLoading(true)
    setLoadError('')
    try {
      const result = await listSharedApps()
      if (number === loadNumber.current) setApps(sortSharedApps(result))
    } catch (error) {
      if (number === loadNumber.current) setLoadError(sharedAppsErrorMessage(error, '应用目录加载失败，请重试'))
    } finally {
      if (number === loadNumber.current) { setLoading(false); setRefreshing(false) }
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const previousApp = useRef(selectedId)
  useEffect(() => {
    const id = previousApp.current
    if (!selectedId && id) {
      // Look up the remounted card by the previous URL, even after a page reload.
      document.querySelector<HTMLButtonElement>(`[data-shared-app-open="${CSS.escape(id)}"]`)?.focus()
      void load(true)
    }
    previousApp.current = selectedId
  }, [selectedId, load])

  const visible = selectedId ? apps.find(app => app.id === selectedId) ?? null : null
  const openCreate = () => { setEditing(null); setBuilderError(''); setBuilderOpen(true) }
  const openEdit = () => {
    if (!visible?.ownedByMe) return
    setEditing(visible)
    setBuilderError('')
    setBuilderOpen(true)
  }

  const openApp = useCallback((app: SharedApp) => {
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

  const saveApp = async (input: Pick<SharedApp, 'kind' | 'name' | 'description' | 'fields'>) => {
    if (operationLock.current) return
    operationLock.current = true
    setSaving(true)
    setBuilderError('')
    try {
      const next = editing ? await updateSharedApp({ ...editing, ...input, kind: editing.kind }) : await createSharedApp(input)
      setApps(current => sortSharedApps([next, ...current.filter(app => app.id !== next.id)]))
      setSelectedFromUrl(next.id, editing ? 'replace' : 'push')
      setBuilderOpen(false)
      setEditing(null)
      toast.success(editing ? '应用修改已保存' : '轻量应用已创建')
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
      toast.success(published ? '已开启共享，团队成员现在可以使用' : '已关闭共享')
    } catch (error) { toast.error(sharedAppsErrorMessage(error, '共享状态更新失败，请刷新后重试')) }
    finally { operationLock.current = false; setPendingAppId(null) }
  }

  const refreshSelectedApp = async (id: string): Promise<SharedApp | null> => {
    try {
      const next = (await listSharedApps()).find(item => item.id === id) ?? null
      if (next) setApps(current => sortSharedApps(current.map(item => item.id === next.id ? next : item)))
      return next
    } catch { return null }
  }

  const saveWeb = (next: SharedApp | null) => {
    loadNumber.current++
    setRefreshing(false)
    setLoading(false)
    setLoadError('')
    close()
    const id = next?.id ?? (dialog?.type === 'manage' ? dialog.id : null)
    setApps(current => sortSharedApps([...(next ? [next] : []), ...current.filter(item => item.id !== id)]))
  }
  const preview = (app: SharedApp) => {
    saveWeb(app)
    setQuery('')
    setCategory('all')
    setSelectedFromUrl(app.id, 'push', app.web?.draftId)
  }

  const term = query.trim().toLowerCase()
  const matches = apps.filter(app => (category === 'all' || category === app.kind)
    && [app.name, app.description, app.owner.displayName].some(value => value.toLowerCase().includes(term)))
  const published = matches.filter(app => app.published)
  const drafts = matches.filter(app => app.ownedByMe && !app.published)
  const archived = matches.filter(app => !app.published && !app.ownedByMe && app.hasMyRecord)

  useEffect(() => {
    if (loading || loadError || !selectedId) return
    if (!apps.some(app => app.id === selectedId)) setSelectedFromUrl(null, 'replace')
  }, [apps, loadError, loading, selectedId, setSelectedFromUrl])

  if (visible?.kind === 'web') return <WebAppRunner key={visible.id + (draft ?? '')} id={visible.id} draft={draft} onBack={closeApp} onTitle={onWebTitle} />

  if (visible) return <>
    <SharedAppDetail key={visible.id} app={visible} onBack={closeApp} onEdit={openEdit} onPublishChange={publish} onRefreshApp={refreshSelectedApp} />
    <SharedAppBuilderDialog open={builderOpen} busy={saving} error={builderError} app={editing}
      onOpenChange={setBuilderOpen} onSave={saveApp} returnFocusTo={() => document.querySelector('[data-shared-app-edit]')} />
  </>

  return <div className={PAGE_CLASS}>
    <PageHead title="轻量应用" right={
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => setDialog({ type: 'templates' })}><Download data-icon="inline-start" />开发模板</Button>
        <Button type="button" variant="outline" data-shared-app-create onClick={openCreate}><Plus data-icon="inline-start" />内置应用</Button>
        <Button type="button" onClick={() => setDialog({ type: 'upload', app: null })}><Upload data-icon="inline-start" />上传网页</Button>
      </div>
    } />
    <div className="flex flex-wrap items-center gap-2">
      <Input type="search" aria-label="搜索应用" placeholder="搜索应用、用途或创建者" className="min-w-0 flex-1 basis-40" value={query} onChange={e => setQuery(e.target.value)} />
      <Select value={category} onValueChange={setCategory}>
        <SelectTrigger aria-label="应用类型"><SelectValue /></SelectTrigger>
        <SelectContent><SelectGroup>
          <SelectItem value="all">全部类型</SelectItem>
          {Object.entries(SHARED_APP_KIND_LABELS).map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
        </SelectGroup></SelectContent>
      </Select>
      <Button type="button" variant="outline" size="icon" aria-label="刷新目录" disabled={refreshing} onClick={() => void load(true)}>
        {refreshing ? <Spinner /> : <RefreshCw />}
      </Button>
    </div>
    {loading && <div className="flex flex-col gap-3" role="status" aria-live="polite"><span className="sr-only">正在加载应用目录</span>
      <div className={APP_GRID_CLASS}>{[0, 1, 2].map(item => <SharedAppCardSkeleton key={item} />)}</div></div>}
    {!loading && loadError && <Alert variant="destructive"><AlertTitle>应用目录加载失败</AlertTitle><AlertDescription>{loadError}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>
        {refreshing && <Spinner data-icon="inline-start" />}重试
      </Button></AlertAction></Alert>}
    {!loading && !loadError && apps.length === 0 && <EmptyState icon={<Blocks />} title="还没有轻量应用"
      desc="下载开发模板，把模板和需求交给 AI，生成自己的第一个网页应用。"
      action={<Button type="button" onClick={() => setDialog({ type: 'templates' })}>选择模板</Button>} />}
    {!loading && !loadError && apps.length > 0 && !matches.length && <EmptyState title="没有匹配的应用"
      action={<Button type="button" variant="outline" onClick={() => { setCategory('all'); setQuery('') }}>清空筛选</Button>} />}
    {!loading && !loadError && apps.length > 0 && <div className="flex flex-col gap-6">
      {published.length > 0 && <AppSection id="shared-apps-published-title" title="已共享" apps={published}
        pendingAppId={pendingAppId} onOpen={openApp} onPublish={publish} onManage={manage} />}
      {drafts.length > 0 && <AppSection id="shared-apps-mine-title" title="我的私人应用" apps={drafts}
        pendingAppId={pendingAppId} onOpen={openApp} onPublish={publish} onManage={manage} />}
      {archived.length > 0 && <AppSection id="shared-apps-archived-title" title="我的历史记录" desc="已关闭共享的应用，只保留你提交过的记录"
        apps={archived} pendingAppId={pendingAppId} onOpen={openApp} onPublish={publish} onManage={manage} />}
    </div>}
    {dialog?.type === 'templates' && <TemplateDialog close={close} />}
    {dialog?.type === 'upload' && <WebUploadDialog app={dialog.app} preview={preview} close={close} />}
    {dialog?.type === 'manage' && <VersionDialog id={dialog.id} close={close} preview={preview} saved={saveWeb}
      upload={app => setDialog({ type: 'upload', app })} />}
    <SharedAppBuilderDialog open={builderOpen} busy={saving} error={builderError} app={editing}
      onOpenChange={setBuilderOpen} onSave={saveApp} returnFocusTo={() => document.querySelector('[data-shared-app-create]')} />
  </div>
}
