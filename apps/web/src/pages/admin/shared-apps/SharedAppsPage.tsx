import { useCallback, useEffect, useRef, useState } from 'react'
import { Blocks, Download, History, Plus, RefreshCw, Store, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { CategoryOptions } from './AppCategorySelect'
import type { AppCategory } from '../../../../../smbot/src/admin/shared-app-categories'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { createSharedApp, listSharedApps, sharedAppsErrorMessage, setSharedAppCategory, setSharedAppPublished, updateSharedApp, type SharedApp } from './sharedAppsApi'
import { SharedAppBuilderDialog } from './SharedAppBuilderDialog'
import { SharedAppCard, SharedAppCardSkeleton } from './SharedAppCard'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TemplateDialog, VersionDialog, WebUploadDialog } from './WebAppDialogs'
import { WebAppRunner } from './WebAppRunner'
import { SharedAppDetail } from './SharedAppDetail'
import { sharedAppHistoryState, sharedAppIdFromSearch, sharedAppSearch, sortSharedApps, filterCatalog, visibleSharedApps } from './sharedAppsFlow'

const APP_GRID_CLASS = 'grid gap-4 sm:grid-cols-2 xl:grid-cols-3'
const PAGE_CLASS = 'mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-4'

const APP_TABS = ['mine', 'market'] as const

type WebDialog = { type: 'templates' | 'history' } | { type: 'upload'; app: SharedApp | null } | { type: 'manage'; id: string }

export function SharedAppsPage({ onWebTitle }: { onWebTitle?: (title: string) => void } = {}) {
  const [dialog, setDialog] = useState<WebDialog | null>(null)
  const [tab, setTab] = useHashTabs(APP_TABS, 'mine')
  const mine = tab === 'mine'
  const [filters, setFilters] = useState({
    mine: { query: '', category: 'all' }, market: { query: '', category: 'all' },
  })
  const { query, category } = filters[tab]
  const filter = (patch: Partial<typeof filters.mine>) =>
    setFilters(current => ({ ...current, [tab]: { ...current[tab], ...patch } }))
  const resetFilters = () => filter({ query: '', category: 'all' })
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
  const previousTab = useRef(tab)
  useEffect(() => {
    const id = previousApp.current
    if (!selectedId && id) {
      // Look up the remounted card by the previous URL, even after a page reload.
      document.querySelector<HTMLButtonElement>(`[data-shared-app-open="${CSS.escape(id)}"]`)?.focus()
    }
    if (!selectedId && (id || previousTab.current !== tab)) void load(true)
    previousApp.current = selectedId
    previousTab.current = tab
  }, [selectedId, tab, load])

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

  // The response to an older catalog request must not overwrite a successful edit.
  const cancelCatalogLoad = () => {
    loadNumber.current++
    setRefreshing(false)
    setLoading(false)
    setLoadError('')
  }

  const saveApp = async (input: Pick<SharedApp, 'kind' | 'name' | 'description' | 'fields'>) => {
    if (operationLock.current) return
    operationLock.current = true
    setSaving(true)
    setBuilderError('')
    try {
      const next = editing ? await updateSharedApp({ ...editing, ...input, kind: editing.kind }) : await createSharedApp(input)
      cancelCatalogLoad()
      setApps(current => sortSharedApps([next, ...current.filter(app => app.id !== next.id)]))
      if (!editing) resetFilters()
      setSelectedFromUrl(next.id, editing ? 'replace' : 'push')
      setBuilderOpen(false)
      setEditing(null)
      toast.success(editing ? '应用修改已保存' : '轻量应用已创建')
    } catch (error) { setBuilderError(sharedAppsErrorMessage(error, '保存失败，请重试')) }
    finally { operationLock.current = false; setSaving(false) }
  }

  const changeCard = async (app: SharedApp, category?: AppCategory) => {
    if (operationLock.current) return
    operationLock.current = true
    setPendingAppId(app.id)
    try {
      const next = category ? await setSharedAppCategory(app, category) : await setSharedAppPublished(app, !app.published)
      cancelCatalogLoad()
      setApps(current => sortSharedApps(current.map(item => item.id === next.id ? next : item)))
      toast.success(category ? '应用分类已更新' : next.published ? '已开启共享，团队成员现在可以使用' : '已关闭共享')
    } catch (error) { toast.error(sharedAppsErrorMessage(error, '应用更新失败，请刷新后重试')) }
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
    cancelCatalogLoad()
    close()
    const id = next?.id ?? (dialog?.type === 'manage' ? dialog.id : null)
    setApps(current => sortSharedApps([...(next ? [next] : []), ...current.filter(item => item.id !== id)]))
  }
  const preview = (app: SharedApp) => {
    saveWeb(app)
    resetFilters()
    setSelectedFromUrl(app.id, 'push', app.web?.draftId)
  }

  const catalog = visibleSharedApps(apps, mine)
  const matches = filterCatalog(catalog, query, category)
  const archived = apps.filter(app => app.kind === 'form' && !app.published && !app.ownedByMe && app.hasMyRecord)

  useEffect(() => {
    if (loading || loadError || !selectedId) return
    if (!apps.some(app => app.id === selectedId)) setSelectedFromUrl(null, 'replace')
  }, [apps, loadError, loading, selectedId, setSelectedFromUrl])

  if (visible?.kind === 'web') return <WebAppRunner key={visible.id + (draft ?? '')} id={visible.id} draft={draft} onBack={closeApp} onTitle={onWebTitle} />

  if (visible) return <>
    <SharedAppDetail key={visible.id} app={visible} onBack={closeApp} onEdit={mine ? openEdit : undefined} onPublishChange={app => changeCard(app)} onRefreshApp={refreshSelectedApp} />
    <SharedAppBuilderDialog open={builderOpen} busy={saving} error={builderError} app={editing}
      onOpenChange={setBuilderOpen} onSave={saveApp} returnFocusTo={() => document.querySelector('[data-shared-app-edit]')} />
  </>

  const content = <>
    <div className="flex flex-wrap items-center gap-2">
      <Input type="search" aria-label="搜索应用" placeholder={mine ? '搜索我的应用' : '搜索应用、用途或共享人'}
        className="min-w-0 flex-1 basis-36" value={query} onChange={e => filter({ query: e.target.value })} />
      <Select value={category} onValueChange={value => filter({ category: value })}>
        <SelectTrigger aria-label="筛选应用分类"><SelectValue /></SelectTrigger>
        <SelectContent><SelectGroup>
          <SelectItem value="all">全部分类</SelectItem>
          <CategoryOptions />
        </SelectGroup></SelectContent>
      </Select>
      <Button type="button" variant="outline" size="icon" aria-label="刷新目录" disabled={refreshing || !!pendingAppId} onClick={() => void load(true)}>
        {refreshing ? <Spinner /> : <RefreshCw />}
      </Button>
    </div>
    {loading && <div role="status" aria-live="polite"><span className="sr-only">正在加载应用目录</span>
      <div className={APP_GRID_CLASS}>{[0, 1, 2].map(item => <SharedAppCardSkeleton key={item} />)}</div></div>}
    {!loading && loadError && <Alert variant="destructive"><AlertTitle>应用目录加载失败</AlertTitle><AlertDescription>{loadError}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>
        {refreshing && <Spinner data-icon="inline-start" />}重试
      </Button></AlertAction></Alert>}
    {!loading && !loadError && (catalog.length === 0
      ? mine
        ? <EmptyState icon={<Blocks />} title="还没有创建应用" desc="下载模板，把文件夹和需求交给 AI，生成网页后上传。"
          action={<Button type="button" onClick={() => setDialog({ type: 'templates' })}>选择模板</Button>} />
        : <EmptyState icon={<Store />} title="暂无共享应用" desc="团队成员开启共享后，应用会出现在这里。" />
      : matches.length === 0
        ? <EmptyState title="没有匹配的应用"
          action={<Button type="button" variant="outline" onClick={resetFilters}>清空筛选</Button>} />
        : <div className={APP_GRID_CLASS}>
          {matches.map(app => <SharedAppCard key={app.id} app={app} market={!mine} pending={pendingAppId === app.id}
            onOpen={() => openApp(app)} onManage={() => manage(app.id)} onPublish={() => void changeCard(app)}
            onCategory={value => void changeCard(app, value)} />)}
        </div>)}
  </>
  return <div className={PAGE_CLASS}>
    <PageHead title="轻量应用" right={mine && <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" onClick={() => setDialog({ type: 'templates' })}><Download data-icon="inline-start" />开发模板</Button>
      <Button type="button" variant="outline" data-shared-app-create onClick={openCreate}><Plus data-icon="inline-start" />内置应用</Button>
      <Button type="button" onClick={() => setDialog({ type: 'upload', app: null })}><Upload data-icon="inline-start" />上传网页</Button>
    </div>} />
    <WorkspaceTabs value={tab} onValueChange={value => setTab(value === 'market' ? 'market' : 'mine')} className="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList aria-label="轻量应用视图">
          <TabsTrigger value="mine"><Blocks />我的应用</TabsTrigger>
          <TabsTrigger value="market"><Store />应用市场</TabsTrigger>
        </TabsList>
        {archived.length > 0 && <Button type="button" variant="ghost" size="sm" onClick={() => setDialog({ type: 'history' })}>
          <History data-icon="inline-start" />历史记录
        </Button>}
      </div>
      {APP_TABS.map(value => <TabsContent key={value} value={value} className="flex min-w-0 flex-col gap-4">
        {tab === value && content}
      </TabsContent>)}
    </WorkspaceTabs>
    {dialog?.type === 'history' && <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent>
        <DialogHeader><DialogTitle>我的历史记录</DialogTitle>
          <DialogDescription>这些表单已关闭共享，你仍可查看和管理自己提交的记录。</DialogDescription></DialogHeader>
        <div className="flex min-w-0 flex-col gap-2">
          {archived.map(app => <Button type="button" variant="outline" key={app.id} onClick={() => { close(); openApp(app) }}>
            <span className="truncate">{app.name} · {app.owner.displayName}</span>
          </Button>)}
        </div>
      </DialogContent>
    </Dialog>}
    {dialog?.type === 'templates' && <TemplateDialog close={close} />}
    {dialog?.type === 'upload' && <WebUploadDialog app={dialog.app} preview={preview} close={close} />}
    {dialog?.type === 'manage' && <VersionDialog id={dialog.id} close={close} preview={preview} saved={saveWeb}
      upload={app => setDialog({ type: 'upload', app })} />}
    <SharedAppBuilderDialog open={builderOpen} busy={saving} error={builderError} app={editing}
      onOpenChange={setBuilderOpen} onSave={saveApp} returnFocusTo={() => document.querySelector('[data-shared-app-create]')} />
  </div>
}
