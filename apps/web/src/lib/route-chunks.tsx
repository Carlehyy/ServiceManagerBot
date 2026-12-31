import { createContext, createElement, lazy, memo, useContext, useEffect, useState, type ComponentProps, type ReactNode, type ComponentType, type ElementType } from 'react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { MOBILE_LOGIN } from '@/lib/mobile-access'
import { normalizeRoute, type RoutePath } from '@/lib/router'

/** 正在进行的预取数量：预取失败不该触发整页刷新（见 main.tsx 对 vite:preloadError 的处理）。 */
let inFlight = 0

/** 是否有分包预取正在进行。 */
export function chunkPrefetchInFlight(): boolean {
  return inFlight > 0
}

/** 代码下载、按需渲染共用同一份模块。失败不缓存，下次真正打开时可重试。 */
function lazyChunk<C extends ComponentType<any>>(load: () => Promise<{ default: C }>) {
  let loaded: C | undefined
  let pending: Promise<{ default: C }> | undefined
  function download() {
    return pending ??= load().then(module => {
      loaded = module.default
      return module
    }).catch(error => {
      pending = undefined
      throw error
    })
  }
  function prefetch() {
    if (pending) return
    inFlight += 1
    void download().catch(() => {}).finally(() => { inFlight -= 1 })
  }
  // 首次挂载前已下载完就能直接渲染。挂载后保持类型不变，以免丢失子组件状态。
  const Lazy = lazy(() => pending ? pending.catch(download) : download())
  const Component = memo(function LazyComponent(props: ComponentProps<C>) {
    const [Page] = useState(() => loaded ?? Lazy)
    return createElement(Page, props)
  })
  return { Component, prefetch, download, current: () => loaded }
}

export const RoutePlaceholder = createContext<ReactNode>(null)

/**
 * 首次切页时，分包下载完成就替换占位，避免外层 Suspense 继续保留已无必要的骨架。
 * 预取和点击共享一次下载。只记住代码，不保留页面实例或账号数据。
 */
export function chunk<C extends ComponentType<any>>(load: () => Promise<{ default: C }>, errorPage?: C) {
  const { prefetch, download, current, Component: Retry } = lazyChunk(load)
  const Component = memo(function RouteComponent(props: ComponentProps<C>) {
    const placeholder = useContext(RoutePlaceholder)
    const [Page, setPage] = useState(current)
    const [failed, setFailed] = useState(false)
    useEffect(() => {
      if (Page) return
      let active = true
      void download().then(
        module => { if (active) setPage(() => module.default) },
        () => { if (active) setFailed(true) },
      )
      return () => { active = false }
    }, [Page])
    // 预取失败时走原来的懒加载路径，保留过期分包的刷新与错误处理。
    if (failed) return createElement(errorPage ?? Retry, props)
    return Page ? createElement(Page, props) : placeholder
  })
  return { prefetch, Component }
}

function routePrefetch<P extends string>(chunks: Record<P, { prefetch: () => void }>): (path: P) => void {
  return path => { chunks[path]?.prefetch() }
}

/** 运营看板加载失败时给出可重试的提示，而不是整页空白。 */
function DashboardLoadError() {
  return <Alert variant="destructive">
    <AlertTitle>运营看板加载失败</AlertTitle>
    <AlertDescription>请检查网络连接后重试。</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => window.location.reload()}>刷新重试</Button></AlertAction>
  </Alert>
}

// 页面级懒加载：按路由分包，首屏只加载当前页面代码，降低首屏 JS 体积。
// 侧栏含全局搜索和助理入口。登录后再与当前路由并行加载，保留壳层宽度，避免正文跳动。
export const sidebarChunk = lazyChunk(() => import('@/components/app-sidebar').then(m => ({ default: m.AppSidebar })))

export const assistantWorkspaceChunk = lazyChunk(() => import('@/components/assistant-chat/AssistantWorkspace'))
// 已确认有历史回复时，提前下载渲染器，与聊天工作区并行。空对话不下载。
export const replyContentChunk = lazyChunk(() => import('@/components/ai-content/AIContent').then(m => ({ default: m.AIContent })))

export const routeChunks = {
  '/map': chunk(() => import('@/pages/admin/dashboard/DashboardPage'), DashboardLoadError),
  '/digital-employee': chunk(() => import('@/pages/admin/digital-employee/DigitalEmployeePage').then(m => ({ default: m.DigitalEmployeePage }))),
  '/todo': chunk(() => import('@/pages/admin/projects/ProjectsPage')),
  '/notes': chunk(() => import('@/pages/admin/notes/NotesPage')),
  '/personal-assistant': chunk(() => import('@/pages/admin/assistant/AssistantSettingsPage')),
  '/user-portrait': chunk(() => import('@/pages/admin/portrait/PortraitPage')),
  '/community': chunk(() => import('@/pages/admin/community/CommunityPage').then(m => ({ default: m.CommunityPage }))),
  '/knowledge': chunk(() => import('@/pages/admin/knowledge/KnowledgePage').then(m => ({ default: m.KnowledgePage }))),
  '/apps': chunk(() => import('@/pages/admin/shared-apps/SharedAppsPage').then(m => ({ default: m.SharedAppsPage }))),
  '/smart-routing': chunk(() => import('@/pages/admin/smart-routing/SmartRoutingPage').then(m => ({ default: m.SmartRoutingPage }))),
  '/assistants': chunk(() => import('@/pages/admin/users/AssistantsPage').then(m => ({ default: m.AssistantsPage }))),
  '/models': chunk(() => import('@/pages/admin/models/ModelsPage')),
  '/integrations': chunk(() => import('@/pages/admin/integrations/IntegrationsPage').then(m => ({ default: m.IntegrationsPage }))),
  '/sessions': chunk(() => import('@/pages/admin/sessions/SessionsPage').then(m => ({ default: m.SessionsPage }))),
  '/push': chunk(() => import('@/pages/admin/push/PushPage').then(m => ({ default: m.PushPage }))),
  '/admin/users': chunk(() => import('@/pages/admin/platform-users/PlatformUsersPage').then(m => ({ default: m.PlatformUsersPage }))),
  '/admin/feedback': chunk(() => import('@/pages/admin/feedback/FeedbackAdminPage').then(m => ({ default: m.FeedbackAdminPage }))),
  '/admin/operations': chunk(() => import('@/pages/admin/operations/OperationsPage')),
  '/admin/knowledge': chunk(() => import('@/pages/admin/knowledge/AdminKnowledgePage').then(m => ({ default: m.AdminKnowledgePage }))),
  // 管理员的共享知识库与成员侧的知识库页同在一个目录，但各自独立：这里只装载管理员专用页面。
  '/admin/team/login': chunk(() => import('@/pages/admin/team/TeamLoginPage')),
  '/admin/team/map': chunk(() => import('@/pages/admin/team/TeamMapPage')),
  '/admin/team/hot-topics': chunk(() => import('@/pages/admin/community/hot-topics/NewsAdmin')),
  '/admin/team/practices': chunk(() => import('@/pages/admin/community/PracticeTopicsPage')),
  '/admin/team/materials': chunk(() => import('@/pages/admin/community/best-practices/MaterialsPage')),
  '/admin/team/plugins': chunk(() => import('@/pages/admin/integrations/AdminPluginsPage')),
} satisfies Record<RoutePath, unknown>

/** 每个一级路由对应的页面组件；routeChunks 用 satisfies 保证路由表里的路径一个不漏。 */
export const ROUTE_PAGES = {} as Record<RoutePath, ElementType>
for (const path of Object.keys(routeChunks) as RoutePath[]) ROUTE_PAGES[path] = routeChunks[path].Component

/** 只下载某个路由的分包，不渲染：用于侧栏悬停、聚焦这类“即将进入”的时机。 */
export const prefetchRoute = routePrefetch(routeChunks)

type Connection = { saveData?: boolean; effectiveType?: string }

function canPrefetch(connection?: Connection) {
  return !connection?.saveData && connection?.effectiveType !== 'slow-2g' && connection?.effectiveType !== '2g'
}

/** 只有真正打开才读取工作区数据。 */
export function prefetchAssistant(connection = (navigator as Navigator & { connection?: Connection }).connection) {
  if (canPrefetch(connection)) assistantWorkspaceChunk.prefetch()
}

/** 只在登录表单开始输入后预热。扫码完成前没有目标页，节流网络直接等实际导航。 */
export function prefetchWorkspaceChunks(pathname: string, connection = (navigator as Navigator & { connection?: Connection }).connection): void {
  if (pathname === MOBILE_LOGIN || !canPrefetch(connection)) return
  prefetchRoute(normalizeRoute(pathname))
  sidebarChunk.prefetch()
}
