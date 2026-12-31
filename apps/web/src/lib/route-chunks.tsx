import { lazy, type ComponentType, type ElementType, type LazyExoticComponent } from 'react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { MOBILE_LOGIN } from '@/lib/mobile-access'
import { normalizeRoute, type RoutePath } from '@/lib/router'

/** 已发起过的预取：同一加载函数只预取一次；预取失败则允许下次再试。 */
const started = new Set<unknown>()

/** 正在进行的预取数量：预取失败不该触发整页刷新（见 main.tsx 对 vite:preloadError 的处理）。 */
let inFlight = 0

/** 是否有分包预取正在进行。 */
export function chunkPrefetchInFlight(): boolean {
  return inFlight > 0
}

/**
 * 页面级懒加载的统一入口：Component 交给 Suspense 渲染，prefetch 只下载不渲染。
 * 两者共用同一个加载函数，提前下载过的分包在真正渲染时不再等待。
 * 泛型放在组件类型上（与 React.lazy 一致），页面的 props 才能原样保留。
 */
export function chunk<C extends ComponentType<any>>(load: () => Promise<{ default: C }>): { Component: LazyExoticComponent<C>; prefetch: () => void } {
  return {
    Component: lazy(load),
    prefetch: () => {
      if (started.has(load)) return
      started.add(load)
      inFlight += 1
      // 预取只是提前下载：失败不打扰用户，真正渲染时会按原逻辑再试一次。
      void load().catch(() => { started.delete(load) }).finally(() => { inFlight -= 1 })
    },
  }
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
export const sidebarChunk = chunk(() => import('@/components/app-sidebar').then(m => ({ default: m.AppSidebar })))

export const routeChunks = {
  '/map': chunk(() => import('@/pages/admin/dashboard/DashboardPage').catch(() => ({ default: DashboardLoadError }))),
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

/** 只在登录表单开始输入后预热。扫码完成前没有目标页，节流网络直接等实际导航。 */
export function prefetchWorkspaceChunks(pathname: string, connection = (navigator as Navigator & { connection?: Connection }).connection): void {
  if (pathname === MOBILE_LOGIN || connection?.saveData || connection?.effectiveType === 'slow-2g' || connection?.effectiveType === '2g') return
  prefetchRoute(normalizeRoute(pathname))
  sidebarChunk.prefetch()
}
