import { lazy, Suspense, useCallback, useEffect, useState, type ElementType } from 'react'
import { api, type AuthUserView } from '@/lib/api'
import { ADMIN_TABS, isManagedPath, resolveRoute, type RoutePath } from '@/lib/router'
import { Login } from '@/pages/Login'
import { Brand } from '@/components/layout'
import { AppSidebar } from '@/components/app-sidebar'
import { GlobalSearch } from '@/components/global-search'
import { ThemeToggle } from '@/components/theme-toggle'
import { ChangePasswordDialog } from '@/components/ChangePasswordDialog'
import { PolicyDraftProvider } from '@/pages/admin/users/policyDraftContext'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { Spinner } from '@/components/ui/spinner'
import { TooltipProvider } from '@/components/ui/tooltip'

// 页面级懒加载：按路由分包，首屏只加载当前页面代码，降低首屏 JS 体积。
const OverviewPage = lazy(() => import('@/pages/admin/overview/OverviewPage').then(m => ({ default: m.OverviewPage })))
const SessionsPage = lazy(() => import('@/pages/admin/sessions/SessionsPage').then(m => ({ default: m.SessionsPage })))
const UsersPage = lazy(() => import('@/pages/admin/users/UsersPage').then(m => ({ default: m.UsersPage })))
const RolesPage = lazy(() => import('@/pages/admin/users/RolesPage').then(m => ({ default: m.RolesPage })))
const AssistantsPage = lazy(() => import('@/pages/admin/users/AssistantsPage').then(m => ({ default: m.AssistantsPage })))
const KnowledgePage = lazy(() => import('@/pages/admin/knowledge/KnowledgePage').then(m => ({ default: m.KnowledgePage })))
const PushPage = lazy(() => import('@/pages/admin/push/PushPage').then(m => ({ default: m.PushPage })))
const SystemPage = lazy(() => import('@/pages/admin/system/SystemPage').then(m => ({ default: m.SystemPage })))

const ROUTE_PAGES: Record<RoutePath, ElementType> = {
  '/overview': OverviewPage,
  '/sessions': SessionsPage,
  '/push': PushPage,
  '/users': UsersPage,
  '/roles': RolesPage,
  '/assistants': AssistantsPage,
  '/knowledge': KnowledgePage,
  '/system': SystemPage,
}

/** 三个策略页（用户 / 角色 / 助手配置）编辑同一份 access-policy 草稿。 */
const POLICY_ROUTES: readonly RoutePath[] = ['/users', '/roles', '/assistants']

export function App() {
  const [route, setRoute] = useState<RoutePath>(() => resolveRoute(window.location.pathname, window.location.hash))
  const [needLogin, setNeedLogin] = useState(false)
  const [authChecking, setAuthChecking] = useState(true)
  const [user, setUser] = useState<AuthUserView | null>(null)
  const [pwdOpen, setPwdOpen] = useState(false)

  const enter = (u: AuthUserView) => {
    setUser(u)
    setNeedLogin(false)
    setAuthChecking(false)
    if (u.mustChangePassword) setPwdOpen(true)
  }

  useEffect(() => {
    document.title = '服务经理Bot · 管理控制台'
    // 旧地址（/schedule、/models、/users#users-roles 等）解析为现行路由后原地改写地址栏，不新增历史记录。
    const { pathname, search, hash } = window.location
    const initial = resolveRoute(pathname, hash)
    if (pathname !== initial) {
      const anchor = pathname.replace(/\/+$/, '') === initial ? hash : ''
      window.history.replaceState({}, '', `${initial}${search}${anchor}`)
    }
    setRoute(initial)
    const onPop = () => setRoute(resolveRoute(window.location.pathname, window.location.hash))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    const onInternalLink = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.('a')
      if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return
      const href = anchor.getAttribute('href')
      if (!href) return
      const url = new URL(href, window.location.href)
      if (url.origin !== window.location.origin) return
      // 只接管现行路由与已退役的旧路由（含旧锚点映射），其余路径交给浏览器整页跳转。
      if (!isManagedPath(url.pathname)) return
      const route = resolveRoute(url.pathname, url.hash)
      // 同页锚点保留浏览器原生滚动；跨页面链接不再整页刷新。
      if (route === window.location.pathname && url.hash && url.pathname === window.location.pathname) return
      event.preventDefault()
      // 路由被旧地址映射改写时丢弃旧锚点，直接落到现行页面。
      const next = route === url.pathname ? `${route}${url.search}${url.hash}` : `${route}${url.search}`
      if (next === `${window.location.pathname}${window.location.search}${window.location.hash}`) return
      window.history.pushState({}, '', next)
      setRoute(route)
    }
    document.addEventListener('click', onInternalLink)
    return () => document.removeEventListener('click', onInternalLink)
  }, [])

  // 登录态检查与未授权事件必须保留：深链刷新和接口 401 都回到统一登录页。
  useEffect(() => {
    api<{ user: AuthUserView }>('GET', '/api/auth/me')
      .then(r => enter(r.user))
      .catch(() => { setNeedLogin(true); setAuthChecking(false) })
    const onUnauthorized = () => { setNeedLogin(true); setUser(null); setAuthChecking(false); setPwdOpen(false) }
    window.addEventListener('smbot:unauthorized', onUnauthorized)
    return () => window.removeEventListener('smbot:unauthorized', onUnauthorized)
  }, [])

  const navigate = useCallback((path: RoutePath) => {
    setRoute(current => {
      if (path === current) return current
      window.history.pushState({}, '', path)
      return path
    })
  }, [])

  const logout = async () => {
    try { await api('POST', '/api/auth/logout') } catch { /* 忽略网络错误，本地仍退出 */ }
    setUser(null)
    setNeedLogin(true)
    setPwdOpen(false)
  }

  const RoutePage = ROUTE_PAGES[route] ?? OverviewPage
  const routeName = ADMIN_TABS.find(([path]) => path === route)?.[1] ?? '运行总览'
  const policyActive = POLICY_ROUTES.includes(route)

  return <TooltipProvider delayDuration={200}>
      <Toaster position="top-center" />
      {authChecking ? <div className="flex min-h-screen flex-col items-center justify-center gap-5">
        <Brand />
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner />正在检查登录状态</div>
      </div> : needLogin ? <Login onDone={enter} /> : user === null ? null : <>
        <a href="#admin-main" className="fixed left-3 top-3 z-[100] -translate-y-20 rounded-md bg-primary px-3 py-2 text-primary-foreground focus:translate-y-0">跳到主要内容</a>
        {/* 桌面固定展开侧栏；移动端由 SidebarProvider 管理抽屉开合，选中页面后自动关闭。 */}
        <SidebarProvider open className="h-dvh">
          <AppSidebar route={route} navigate={navigate} user={user} onPassword={() => setPwdOpen(true)} onLogout={logout} />
          {/* 滚动收在内容区：文档级不滚动，滚动条只出现在顶栏以下，不再顶到导航。 */}
          <div className="flex h-dvh min-w-0 flex-1 flex-col">
            <header className="z-30 flex h-[72px] shrink-0 items-center border-b bg-card px-4 sm:px-6 lg:px-8">
              <SidebarTrigger className="mr-1 lg:hidden" aria-label="打开导航" />
              <Breadcrumb className="min-w-0 shrink-0 text-xs">
                <BreadcrumbList className="flex-nowrap gap-2 text-xs">
                  <BreadcrumbItem className="hidden sm:inline-flex">管理工作区</BreadcrumbItem>
                  <BreadcrumbSeparator className="hidden sm:inline-flex">/</BreadcrumbSeparator>
                  <BreadcrumbItem className="min-w-0"><BreadcrumbPage className="truncate font-medium">{routeName}</BreadcrumbPage></BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
              <div className="flex min-w-0 flex-1 justify-center px-4"><GlobalSearch navigate={navigate} /></div>
              <div className="flex shrink-0 items-center gap-3">
                <ThemeToggle className="size-9" />
                <span className="hidden max-w-28 truncate text-xs font-medium sm:inline">{user.username}</span>
                <Avatar className="size-9 bg-mint" aria-hidden>
                  <AvatarFallback className="bg-transparent text-sm font-bold text-primary">{user.username.trim().charAt(0).toUpperCase() || '管'}</AvatarFallback>
                </Avatar>
              </div>
            </header>
            <SidebarInset id="admin-main" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
              <div className="mx-auto w-full min-w-0 max-w-[1560px] px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
                {/* 策略草稿 Provider 包住三个策略页：页面间切换不丢草稿，退出登录即丢弃。 */}
                <PolicyDraftProvider active={policyActive}>
                  <div key={route} className="admin-page-enter min-w-0"><Suspense fallback={<Skeleton className="h-64" />}><RoutePage /></Suspense></div>
                </PolicyDraftProvider>
              </div>
            </SidebarInset>
          </div>
        </SidebarProvider>
        <ChangePasswordDialog
          open={pwdOpen}
          forced={!!user.mustChangePassword}
          onClose={() => setPwdOpen(false)}
          onChanged={() => { setUser({ ...user, mustChangePassword: false }); setPwdOpen(false) }}
        />
      </>}
  </TooltipProvider>
}
