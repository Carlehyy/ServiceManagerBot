import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ElementType } from 'react'
import { api, type AuthRole, type AuthUserView } from '@/lib/api'
import { isManagedPath, normalizeRoute, PAGE_ANCHOR_EVENT, resolveAuthorizedLocation, resolveNav, routeLabel, type LocationLike, type RoutePath } from '@/lib/router'
import { Login } from '@/pages/Login'
import { Brand } from '@/components/layout'
import { ThemeToggle } from '@/components/theme-toggle'
import { AppSidebar } from '@/components/app-sidebar'
import { GlobalSearch } from '@/components/global-search'
import { AccountMenu } from '@/components/account-menu'
import { ProfileDialog } from '@/components/profile-dialog'
import { ChangePasswordDialog } from '@/components/ChangePasswordDialog'
import { PolicyDraftProvider } from '@/pages/admin/users/policyDraftContext'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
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
import { TooltipProvider } from '@/components/ui/tooltip'

// 页面级懒加载：按路由分包，首屏只加载当前页面代码，降低首屏 JS 体积。
const MapPage = lazy(() => import('@/pages/admin/map/MapPage'))
const DigitalEmployeePage = lazy(() => import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.DigitalEmployeePage })))
const TodoPage = lazy(() => import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.TodoPage })))
const CommunityPage = lazy(() => import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.CommunityPage })))
const IntegrationsPage = lazy(() => import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.IntegrationsPage })))
const SessionsPage = lazy(() => import('@/pages/admin/sessions/SessionsPage').then(m => ({ default: m.SessionsPage })))
const UsersPage = lazy(() => import('@/pages/admin/users/UsersPage').then(m => ({ default: m.UsersPage })))
const AssistantsPage = lazy(() => import('@/pages/admin/users/AssistantsPage').then(m => ({ default: m.AssistantsPage })))
const KnowledgePage = lazy(() => import('@/pages/admin/knowledge/KnowledgePage').then(m => ({ default: m.KnowledgePage })))
const PushPage = lazy(() => import('@/pages/admin/push/PushPage').then(m => ({ default: m.PushPage })))
const PlatformUsersPage = lazy(() => import('@/pages/admin/platform-users/PlatformUsersPage').then(m => ({ default: m.PlatformUsersPage })))

const ROUTE_PAGES: Record<RoutePath, ElementType> = {
  '/map': MapPage,
  '/digital-employee': DigitalEmployeePage,
  '/todo': TodoPage,
  '/community': CommunityPage,
  '/knowledge': KnowledgePage,
  '/users': UsersPage,
  '/assistants': AssistantsPage,
  '/integrations': IntegrationsPage,
  '/sessions': SessionsPage,
  '/push': PushPage,
  '/admin/users': PlatformUsersPage,
}

/** 消息路由页读写策略草稿；助手页只读写独立工作区。 */
const POLICY_ROUTES: readonly RoutePath[] = ['/users']

/** 内容区是唯一滚动容器（window 不滚动）：进入页面时回到页顶，不让上一页的滚动位置带过来。 */
function scrollMainToTop() {
  document.getElementById('admin-main')?.scrollTo({ top: 0 })
}

function currentLocation(): LocationLike {
  const { pathname, search, hash } = window.location
  return { pathname, search, hash }
}

/** 首次改密时只渲染门禁背景与对话框，不挂载任何工作区、业务页面或策略草稿。 */
function ForcedPasswordGate() {
  return <main className="relative flex min-h-dvh items-center justify-center bg-background px-6 py-12">
    <div className="absolute right-4 top-4 sm:right-6 sm:top-6"><ThemeToggle /></div>
    <Card className="w-full max-w-sm">
      <CardHeader className="items-center text-center">
        <Brand />
        <CardTitle><h1>首次登录需要修改密码</h1></CardTitle>
        <CardDescription>请在弹窗中设置新密码，或退出登录。完成前不会加载工作区内容。</CardDescription>
      </CardHeader>
    </Card>
  </main>
}

export function App() {
  // 路由只认一级路径；页内分区（地址栏锚点去掉 #）单独记，同页切换分区不重挂页面。
  const [route, setRoute] = useState<RoutePath>(() => normalizeRoute(window.location.pathname))
  const [section, setSection] = useState(() => window.location.hash.slice(1))
  const [needLogin, setNeedLogin] = useState(false)
  const [authChecking, setAuthChecking] = useState(true)
  const [user, setUser] = useState<AuthUserView | null>(null)
  const [pwdOpen, setPwdOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  // 弹窗的触发按钮：关闭后把焦点交还给它。强制改密时没有工作区，保持为 null。
  const [dialogTrigger, setDialogTrigger] = useState<HTMLButtonElement | null>(null)
  // 全局事件监听器只安装一次，通过 ref 读取最新角色，避免前进/后退使用旧身份。
  const userRef = useRef<AuthUserView | null>(null)

  const applyAuthorizedLocation = useCallback((role: AuthRole) => {
    const current = currentLocation()
    const next = resolveAuthorizedLocation(current, role)
    const currentUrl = `${current.pathname}${current.search}${current.hash}`
    if (next.url !== currentUrl) window.history.replaceState({}, '', next.url)
    setRoute(next.route)
    setSection(next.section)
  }, [])

  const enter = useCallback((nextUser: AuthUserView) => {
    userRef.current = nextUser
    // 在开启首次改密门禁之前也先拒绝未授权管理深链，改密完成后不会闪出该页面。
    applyAuthorizedLocation(nextUser.role)
    setUser(nextUser)
    setNeedLogin(false)
    setAuthChecking(false)
    setPwdOpen(nextUser.mustChangePassword)
  }, [applyAuthorizedLocation])

  const clearSession = useCallback(() => {
    userRef.current = null
    setNeedLogin(true)
    setUser(null)
    setAuthChecking(false)
    setPwdOpen(false)
    setProfileOpen(false)
    setDialogTrigger(null)
  }, [])

  useEffect(() => {
    document.title = '服务经理Bot · 服务工作台'
    // 不在身份返回前规范化 / 或 /admin*：原始深链由 enter 按真实角色一次性分流。
    const onNavigate = () => {
      const currentUser = userRef.current
      if (currentUser) {
        applyAuthorizedLocation(currentUser.role)
        return
      }
      setRoute(normalizeRoute(window.location.pathname))
      setSection(window.location.hash.slice(1))
    }
    window.addEventListener('popstate', onNavigate)
    window.addEventListener('hashchange', onNavigate)
    return () => {
      window.removeEventListener('popstate', onNavigate)
      window.removeEventListener('hashchange', onNavigate)
    }
  }, [applyAuthorizedLocation])

  useEffect(() => {
    const onInternalLink = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.('a')
      if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return
      const href = anchor.getAttribute('href')
      if (!href) return
      const url = new URL(href, window.location.href)
      if (url.origin !== window.location.origin) return
      // 只接管现行路由与已退役的旧路由，其余路径交给浏览器整页跳转。
      if (!isManagedPath(url.pathname)) return
      // 同页锚点交给浏览器原生滚动；其余站内链接一律接管（落点与当前一致时不新增历史记录，也不整页刷新）。
      const outcome = resolveNav(url, currentLocation(), userRef.current?.role)
      if (outcome.type === 'native') return
      event.preventDefault()
      if (outcome.type === 'unchanged') return
      window.history.pushState({}, '', outcome.url)
      setRoute(outcome.route)
      setSection(outcome.section)
      scrollMainToTop()
    }
    document.addEventListener('click', onInternalLink)
    return () => document.removeEventListener('click', onInternalLink)
  }, [])

  // 登录态检查与未授权事件必须保留：深链刷新和接口 401 都回到统一登录页。
  useEffect(() => {
    api<{ user: AuthUserView }>('GET', '/api/auth/me')
      .then(r => enter(r.user))
      .catch(clearSession)
    window.addEventListener('smbot:unauthorized', clearSession)
    return () => window.removeEventListener('smbot:unauthorized', clearSession)
  }, [clearSession, enter])

  // 侧栏与全局搜索入口：进入页面；已在同一页时清掉分区锚点并回到页顶。
  // 带 hash 时是跳到页内落点（全局搜索命中作战地图条目）：改写地址后通知页面展开并高亮目标。
  const navigate = useCallback((path: RoutePath, hash?: string) => {
    const outcome = resolveNav({ pathname: path, search: '', hash: hash ? `#${hash}` : '' }, currentLocation(), userRef.current?.role)
    if (outcome.type === 'push') {
      window.history.pushState({}, '', outcome.url)
      setRoute(outcome.route)
      setSection(outcome.section)
    } else if (outcome.type === 'native') {
      // 同页锚点本来交给浏览器原生滚动；这里是程序跳转，没有点击可交托，地址由这里改写。
      window.history.pushState({}, '', `${path}#${hash ?? ''}`)
      // pushState 不触发 hashchange，壳层分区状态与地图页事件一样在这里同步。
      setSection(hash ?? '')
    }
    scrollMainToTop()
    if (hash) window.dispatchEvent(new Event(PAGE_ANCHOR_EVENT))
  }, [])

  const logout = async () => {
    try { await api('POST', '/api/auth/logout') } catch { /* 忽略网络错误，本地仍退出 */ }
    clearSession()
  }

  const passwordChanged = () => {
    if (!user) return
    const nextUser = { ...user, mustChangePassword: false }
    userRef.current = nextUser
    // 同步重算授权落点，与清除首次改密标记在同一批更新中提交。
    applyAuthorizedLocation(nextUser.role)
    setUser(nextUser)
    setPwdOpen(false)
    setProfileOpen(false)
  }

  const profileSaved = (nextUser: AuthUserView) => {
    // 与 enter / passwordChanged 一致：身份变化同时更新 ref，站内链接与前进/后退才读得到最新身份。
    userRef.current = nextUser
    setUser(nextUser)
  }

  const managingUsers = route === '/admin/users'
  const RoutePage = ROUTE_PAGES[route] ?? MapPage
  const routeName = routeLabel(route)
  const policyActive = POLICY_ROUTES.includes(route)

  return <TooltipProvider delayDuration={200}>
      <Toaster position="top-center" />
      {authChecking ? <div className="flex min-h-screen flex-col items-center justify-center gap-5">
        <Brand />
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner />正在检查登录状态</div>
      </div> : needLogin ? <Login onDone={enter} /> : user === null ? null : user.mustChangePassword ? <ForcedPasswordGate /> : <>
        <Button asChild className="fixed left-3 top-3 z-[100] -translate-y-20 focus:translate-y-0"><a href="#admin-main">跳到主要内容</a></Button>
        {/* 桌面固定展开侧栏；移动端由 SidebarProvider 管理抽屉开合，选中页面后自动关闭。 */}
        <SidebarProvider open className="h-dvh overflow-hidden">
          <AppSidebar route={route} section={section} navigate={navigate} />
          {/* 用 clip 而不是 hidden：hidden 会把这个容器变成滚动容器，页内定位时它自己被滚走，顶栏被顶出视野。 */}
          <SidebarInset className="min-h-0 min-w-0 overflow-clip">
            <header aria-label="工作区工具栏" className="flex h-16 shrink-0 items-center gap-2 border-b bg-card px-3 sm:px-6">
              {/* 窄屏下与右侧账户按钮同排：安装版触发器默认 28px，这里提到与默认按钮相同的 32px；侧栏从 md 起固定展开，所以按钮到 md 就隐藏。 */}
              <SidebarTrigger type="button" size="icon" className="md:hidden" aria-label="打开导航" />
              <AccountMenu
                user={user}
                onProfile={trigger => { setDialogTrigger(trigger); setProfileOpen(true) }}
                onPassword={trigger => { setDialogTrigger(trigger); setPwdOpen(true) }}
                onLogout={logout}
              />
              {/* 管理员工作区只管平台账号：不提供面向平台页面的全局搜索。admin 访问平台地址一律回用户管理（规则见 router.ts）。 */}
              {!managingUsers && <>
                <GlobalSearch navigate={navigate} role={user.role} />
                <Separator orientation="vertical" className="my-auto hidden h-4 sm:block" />
              </>}
              <Breadcrumb aria-label="面包屑" className="ml-auto min-w-0">
                <BreadcrumbList className="flex-nowrap gap-2">
                  <BreadcrumbItem className="hidden sm:inline-flex">{managingUsers ? '管理员工作区' : '平台工作区'}</BreadcrumbItem>
                  <BreadcrumbSeparator className="hidden sm:inline-flex">/</BreadcrumbSeparator>
                  <BreadcrumbItem className="min-w-0"><BreadcrumbPage className="truncate font-medium">{routeName}</BreadcrumbPage></BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
            </header>
            {/* 文档级不滚动，页内锚点与回顶逻辑继续作用于同一个内容容器。 */}
            <div id="admin-main" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
              <div className="mx-auto w-full min-w-0 max-w-[1560px] px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
                {/* Provider 跨两个工作区保持挂载：平台草稿在同次登录会话内保留，退出登录才丢弃。 */}
                <PolicyDraftProvider active={policyActive}>
                  <div key={route} className="admin-page-enter min-w-0"><Suspense fallback={<Skeleton className="h-64" />}><RoutePage /></Suspense></div>
                </PolicyDraftProvider>
              </div>
            </div>
          </SidebarInset>
        </SidebarProvider>
      </>}
      {user && !needLogin && <ChangePasswordDialog
        trigger={dialogTrigger}
        open={pwdOpen || user.mustChangePassword}
        forced={user.mustChangePassword}
        onClose={() => { if (!user.mustChangePassword) setPwdOpen(false) }}
        onChanged={passwordChanged}
        onLogout={logout}
      />}
      {/* 用户信息只在进入工作区后存在：门禁与登录页不挂载，资料请求随工作区卸载一并中止。 */}
      {user && !needLogin && !user.mustChangePassword && <ProfileDialog
        open={profileOpen}
        user={user}
        trigger={dialogTrigger}
        onClose={() => setProfileOpen(false)}
        onSaved={profileSaved}
      />}
  </TooltipProvider>
}
