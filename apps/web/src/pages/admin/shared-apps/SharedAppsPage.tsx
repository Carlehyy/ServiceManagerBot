import { AccountAvatar } from '@/components/account-avatar'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Blocks, Download, History, Plus, RefreshCw, Search, Store, RotateCcw, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { CategoryOptions } from './AppCategorySelect'
import { EmptyState, PageHead } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { listSharedApps, sharedAppsErrorMessage, setSharedAppPublished, type SharedApp } from './sharedAppsApi'
import { SharedAppBuilderDialog } from './SharedAppBuilderDialog'
import { SharedAppCard, SharedAppCardSkeleton } from './SharedAppCard'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TemplateDialog, DeveloperDialog, WebUploadDialog } from './WebAppDialogs'
import { AppTrashDialog, DeleteAppDialog } from './AppTrashDialog'
import { AppBasicsDialog } from './AppBasicsForm'
import { WebAppRunner } from './WebAppRunner'
import { SharedAppDetail } from './SharedAppDetail'
import { sharedAppHistoryState, sharedAppIdFromSearch, sharedAppSearch, sortSharedApps, filterCatalog, visibleSharedApps } from './sharedAppsFlow'

const APP_GRID_CLASS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-4'
const PAGE_CLASS = 'flex w-full min-w-0 flex-col gap-4'

const APP_TABS = ['mine', 'market'] as const

type AppDialog = { type: 'create' | 'history' | 'trash' } | { type: 'edit' | 'delete' | 'manage' | 'fields'; app: SharedApp }

export function EmptyWebApp({ app, preview, back }: {
  app: SharedApp; preview: (app: SharedApp) => void; back: () => void
}) {
  const [step, setStep] = useState<'templates' | 'upload' | null>(null)
  const close = () => setStep(null)
  return <div className={PAGE_CLASS}>
    <PageHead title={app.name} right={<Button variant="outline" onClick={back}>返回目录</Button>} />
    <EmptyState icon={<Blocks />} title="还没有上传应用" desc="可直接上传自包含 HTML 或标准 ZIP 发布包，也可下载模板交给 AI 开发。"
      action={<div className="flex flex-wrap justify-center gap-2">
        <Button variant="outline" onClick={() => setStep('templates')}><Download data-icon="inline-start" />下载模板</Button>
        <Button onClick={() => setStep('upload')}><Upload data-icon="inline-start" />上传应用</Button>
      </div>} />
    {step === 'templates' && <TemplateDialog close={close} />}
    {step === 'upload' && <WebUploadDialog app={app} preview={preview} close={close} />}
  </div>
}

export function SharedAppsPage({ onWebTitle }: { onWebTitle?: (title: string) => void } = {}) {
  const searchInput = useRef<HTMLInputElement>(null)
  const [dialog, setDialog] = useState<AppDialog | null>(null)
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
  const manage = (app: SharedApp) => { if (mine && app.ownedByMe) setDialog({ type: 'manage', app }) }
  const close = () => setDialog(null)
  const [apps, setApps] = useState<SharedApp[]>([])
  const [canRestore, setCanRestore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(() => typeof window === 'undefined' ? null : sharedAppIdFromSearch(window.location.search))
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
      if (number === loadNumber.current) {
        setApps(sortSharedApps(result.apps))
        setCanRestore(result.canRestore)
      }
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
  const openCreate = () => setDialog({ type: 'create' })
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

  const changeCard = async (app: SharedApp) => {
    if (operationLock.current) return
    operationLock.current = true
    setPendingAppId(app.id)
    try {
      const next = await setSharedAppPublished(app, !app.published)
      cancelCatalogLoad()
      setApps(current => sortSharedApps(current.map(item => item.id === next.id ? next : item)))
      toast.success(next.published ? '已开启共享，团队成员现在可以使用' : '已关闭共享')
    } catch (error) { toast.error(sharedAppsErrorMessage(error, '应用更新失败，请刷新后重试')) }
    finally { operationLock.current = false; setPendingAppId(null) }
  }

  const refreshSelectedApp = async (id: string): Promise<SharedApp | null> => {
    try {
      const next = (await listSharedApps()).apps.find(item => item.id === id) ?? null
      if (next) setApps(current => sortSharedApps(current.map(item => item.id === next.id ? next : item)))
      return next
    } catch { return null }
  }

  const saveCatalogApp = (next: SharedApp) => {
    cancelCatalogLoad()
    close()
    setApps(current => sortSharedApps([next, ...current.filter(item => item.id !== next.id)]))
  }
  const preview = (app: SharedApp) => {
    saveCatalogApp(app)
    setSelectedFromUrl(app.id, selectedId ? 'replace' : 'push', app.web?.draftId)
  }

  const catalog = visibleSharedApps(apps, mine)
  const matches = filterCatalog(catalog, query, category)
  const archived = apps.filter(app => app.kind === 'form' && !app.published && !app.ownedByMe && app.hasMyRecord)

  useEffect(() => {
    if (loading || loadError || !selectedId) return
    if (!apps.some(app => app.id === selectedId)) setSelectedFromUrl(null, 'replace')
  }, [apps, loadError, loading, selectedId, setSelectedFromUrl])

  if (visible?.kind === 'web' && visible.ownedByMe && !visible.web) {
    return <EmptyWebApp key={visible.id} app={visible} back={closeApp} preview={preview} />
  }
  if (visible?.kind === 'web') return <WebAppRunner key={visible.id + (draft ?? '')} id={visible.id} draft={draft} onBack={closeApp} onTitle={onWebTitle} />

  const developing = mine && dialog?.type === 'manage' && dialog.app.ownedByMe ? dialog.app : null
  const developer = developing && (developing.kind === 'web'
    ? <DeveloperDialog id={developing.id} close={close} preview={preview} saved={saveCatalogApp} />
    : <WebUploadDialog key={developing.id} app={developing} close={close}
        preview={next => { resetFilters(); preview(next) }} />)

  if (visible) return <>
    <SharedAppDetail key={visible.id} app={visible} onBack={closeApp} onEdit={mine && visible.ownedByMe
      ? () => setDialog({ type: visible.kind === 'form' ? 'fields' : 'manage', app: visible }) : undefined}
      onPublishChange={app => changeCard(app)} onRefreshApp={refreshSelectedApp} />
    {mine && visible.ownedByMe && visible.kind === 'form' && dialog?.type === 'fields' && dialog.app.id === visible.id &&
      <SharedAppBuilderDialog key={visible.id} app={dialog.app} close={close} saved={saveCatalogApp} />}
    {developer}
  </>

  const content = <>
    {loading && <div role="status" aria-live="polite"><span className="sr-only">正在加载应用目录</span>
      <div className={APP_GRID_CLASS}>{[0, 1, 2].map(item => <SharedAppCardSkeleton key={item} />)}</div></div>}
    {!loading && loadError && <Alert variant="destructive"><AlertTitle>应用目录加载失败</AlertTitle><AlertDescription>{loadError}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>
        {refreshing && <Spinner data-icon="inline-start" />}重试
      </Button></AlertAction></Alert>}
    {!loading && !loadError && (catalog.length === 0
      ? mine
        ? <EmptyState icon={<Blocks />} title="还没有创建应用" desc="点击「新建应用」，先填写名称，稍后再上传网页。" />
        : <EmptyState icon={<Store />} title="暂无共享应用" desc="团队成员开启共享后，应用会出现在这里。" />
      : matches.length === 0
        ? <EmptyState title="没有匹配的应用"
          action={<Button type="button" variant="outline" onClick={resetFilters}>清空筛选</Button>} />
        : <div className={APP_GRID_CLASS}>
          {matches.map(app => <SharedAppCard key={app.id} app={app} market={!mine} pending={pendingAppId === app.id}
            onOpen={() => openApp(app)} onEdit={() => setDialog({ type: 'edit', app })}
            onTrash={() => setDialog({ type: 'delete', app })} onManage={() => manage(app)} onPublish={() => void changeCard(app)} />)}
        </div>)}
  </>
  return <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-4">
    <WorkspaceTabs value={tab} onValueChange={value => setTab(value === 'market' ? 'market' : 'mine')} className="gap-4">
      <div className="@container/catalog flex min-w-0 flex-wrap items-center justify-between gap-2">
        <TabsList aria-label="轻量应用视图" className="order-first">
          <TabsTrigger value="mine"><Blocks />我的应用</TabsTrigger>
          <TabsTrigger value="market"><Store />应用市场</TabsTrigger>
        </TabsList>
        <div className="flex flex-wrap items-center gap-2 @min-[54rem]/catalog:order-last">
          {archived.length > 0 && <Button type="button" variant="ghost" title="历史记录" onClick={() => setDialog({ type: 'history' })}>
            <History data-icon="inline-start" aria-hidden /><span className="max-sm:sr-only">历史记录</span>
          </Button>}
          {mine && <Button id="create-shared-app" type="button" onClick={openCreate}><Plus data-icon="inline-start" aria-hidden />新建应用</Button>}
        </div>
        <div className="flex min-w-0 basis-full flex-wrap items-center gap-2 @min-[54rem]/catalog:flex-1 @min-[54rem]/catalog:justify-end" role="group" aria-label="查找应用">
          <InputGroup className="min-w-36 flex-1 sm:max-w-72">
            <InputGroupInput ref={searchInput} aria-label="搜索应用" placeholder={mine ? '搜索我的应用' : '搜索应用、用途或共享人'}
              value={query} onChange={e => filter({ query: e.target.value })} />
            <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
            {query && <InputGroupAddon align="inline-end">
              <InputGroupButton type="button" size="icon-xs" aria-label="清空搜索" onClick={() => {
                filter({ query: '' })
                searchInput.current?.focus()
              }}><X aria-hidden /></InputGroupButton>
            </InputGroupAddon>}
          </InputGroup>
          <Select value={category} onValueChange={value => filter({ category: value })}>
            <SelectTrigger aria-label="筛选应用分类"><SelectValue /></SelectTrigger>
            <SelectContent><SelectGroup>
              <SelectItem value="all">全部分类</SelectItem>
              <CategoryOptions />
            </SelectGroup></SelectContent>
          </Select>
          <Button type="button" variant="outline" size="icon" aria-label="刷新目录" title="刷新目录"
            disabled={refreshing || !!pendingAppId} onClick={() => void load(true)}>
            {refreshing ? <Spinner /> : <RefreshCw aria-hidden />}
          </Button>
          {!loading && !loadError && (query.trim() || category !== 'all') && <span role="status" className="text-xs text-muted-foreground tabular-nums">
            {matches.length} 个匹配
          </span>}
        </div>
      </div>
      {APP_TABS.map(value => <TabsContent key={value} value={value} className="flex min-w-0 flex-col gap-4">
        {tab === value && content}
        {value === 'mine' && canRestore && <div>
          <Button type="button" variant="ghost" size="sm" onClick={() => setDialog({ type: 'trash' })}>
            <RotateCcw data-icon="inline-start" />恢复旧应用
          </Button>
        </div>}
      </TabsContent>)}
    </WorkspaceTabs>
    {dialog?.type === 'delete' && <DeleteAppDialog app={dialog.app} close={close} done={() => {
      cancelCatalogLoad()
      setApps(current => current.filter(item => item.id !== dialog.app.id))
      close()
    }} />}
    {dialog?.type === 'trash' && <AppTrashDialog close={() => { close(); void load(true) }} restored={() => {
      close()
      resetFilters()
      void load(true)
    }} />}
    {dialog?.type === 'history' && <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent>
        <DialogHeader><DialogTitle>我的历史记录</DialogTitle>
          <DialogDescription>这些表单已关闭共享，你仍可查看和管理自己提交的记录。</DialogDescription></DialogHeader>
        <div className="flex min-w-0 flex-col gap-2">
          {archived.map(app => <Button type="button" variant="outline" key={app.id} onClick={() => { close(); openApp(app) }}>
            {app.owner.avatarRef && <AccountAvatar size="sm" name={app.owner.displayName} avatarRef={app.owner.avatarRef} />}
            <span className="truncate">{app.name} · {app.owner.displayName}</span>
          </Button>)}
        </div>
      </DialogContent>
    </Dialog>}
    {(dialog?.type === 'create' || dialog?.type === 'edit') && <AppBasicsDialog
      app={dialog.type === 'edit' ? dialog.app : null} close={close} saved={app => {
        saveCatalogApp(app)
        if (dialog.type === 'create') {
          resetFilters()
          openApp(app)
        } else if (!filterCatalog([app], query, category).length) resetFilters()
      }} />}
    {developer}
  </div>
}
