import { lazy, Suspense, useCallback, useEffect, useState, type ElementType } from 'react'
import {
  BookOpen, CalendarClock, Cpu, KeyRound, LayoutDashboard, Loader2, LogOut,
  Menu, MessagesSquare, Settings2, ShieldCheck, UserRound, UsersRound,
  type LucideIcon,
} from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { ADMIN_TABS, normalizeRoute, type RoutePath } from '@/lib/router'
import { Login } from '@/pages/Login'
import { Brand } from '@/components/layout'
import { ChangePasswordDialog } from '@/components/ChangePasswordDialog'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

// 页面级懒加载：按路由分包，首屏只加载当前页面代码，降低首屏 JS 体积。
const OverviewPage = lazy(() => import('@/pages/admin/overview/OverviewPage').then(m => ({ default: m.OverviewPage })))
const BotSchedulePage = lazy(() => import('@/pages/admin/schedule/SchedulePage').then(m => ({ default: m.BotSchedulePage })))
const BotFaqPage = lazy(() => import('@/pages/admin/knowledge/FaqPage').then(m => ({ default: m.BotFaqPage })))
const UsersPage = lazy(() => import('@/pages/admin/users/UsersPage').then(m => ({ default: m.UsersPage })))
const SessionsPage = lazy(() => import('@/pages/admin/sessions/SessionsPage').then(m => ({ default: m.SessionsPage })))
const BotModelsPage = lazy(() => import('@/pages/admin/models/ModelsPage').then(m => ({ default: m.BotModelsPage })))
const SystemPage = lazy(() => import('@/pages/admin/system/SystemPage').then(m => ({ default: m.SystemPage })))

const ROUTE_PAGES: Record<RoutePath, ElementType> = {
  '/overview': OverviewPage,
  '/schedule': BotSchedulePage,
  '/knowledge': BotFaqPage,
  '/users': UsersPage,
  '/sessions': SessionsPage,
  '/models': BotModelsPage,
  '/system': SystemPage,
}

const ROUTE_ICONS: Record<RoutePath, LucideIcon> = {
  '/overview': LayoutDashboard,
  '/schedule': CalendarClock,
  '/knowledge': BookOpen,
  '/users': UsersRound,
  '/sessions': MessagesSquare,
  '/models': Cpu,
  '/system': Settings2,
}

function Navigation({ route, navigate }: { route: RoutePath; navigate: (path: RoutePath) => void }) {
  return <nav aria-label="管理后台主导航" className="space-y-1">
    <p className="mb-3 px-3 text-xs font-bold text-muted-foreground">工作区</p>
    {ADMIN_TABS.map(([path, label]) => {
      const Icon = ROUTE_ICONS[path]
      const active = route === path
      return <button
        key={path}
        type="button"
        aria-current={active ? 'page' : undefined}
        onClick={() => navigate(path)}
        className={cn(
          'group relative flex h-10 w-full items-center gap-3 rounded-sm px-3 text-left text-sm font-bold transition-colors',
          active ? 'bg-sidebar-accent text-sidebar-accent-foreground' : 'text-sidebar-foreground hover:bg-muted hover:text-foreground',
        )}
      >
        {active && <span className="absolute inset-y-2.5 left-0 w-0.5 rounded-full bg-primary" aria-hidden />}
        <Icon className={cn('size-[17px]', active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground')} />
        <span>{label}</span>
      </button>
    })}
  </nav>
}

function AccountActions({ user, onPassword, onLogout, mobile = false }: {
  user: AuthUserView
  onPassword: () => void
  onLogout: () => void
  mobile?: boolean
}) {
  return <div className={cn('pt-3', mobile ? 'border-t' : '')}>
    <div className="mb-2 flex items-center gap-2.5 rounded-lg px-2 py-2">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-mint text-green-strong"><UserRound className="size-4" /></span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{user.username}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">团队管理员</p>
      </div>
      <ShieldCheck className="size-4 text-primary" aria-label="企业账号" />
    </div>
    <div className="grid grid-cols-2 gap-1">
      <Button variant="ghost" size="sm" onClick={onPassword}><KeyRound />修改密码</Button>
      <Button variant="ghost" size="sm" onClick={onLogout}><LogOut />退出登录</Button>
    </div>
  </div>
}

export function App() {
  const [route, setRoute] = useState<RoutePath>(() => normalizeRoute(window.location.pathname))
  const [needLogin, setNeedLogin] = useState(false)
  const [authChecking, setAuthChecking] = useState(true)
  const [user, setUser] = useState<AuthUserView | null>(null)
  const [pwdOpen, setPwdOpen] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)

  const enter = (u: AuthUserView) => {
    setUser(u)
    setNeedLogin(false)
    setAuthChecking(false)
    if (u.mustChangePassword) setPwdOpen(true)
  }

  useEffect(() => {
    document.title = '服务经理Bot · 管理控制台'
    const initial = normalizeRoute(window.location.pathname)
    if (window.location.pathname !== initial) window.history.replaceState({}, '', initial)
    setRoute(initial)
    const onPop = () => setRoute(normalizeRoute(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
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
    setMobileNavOpen(false)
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

  return <TooltipProvider delayDuration={200}>
      <Toaster position="top-center" />
      {authChecking ? <div className="flex min-h-screen flex-col items-center justify-center gap-5">
        <Brand />
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden />正在检查登录状态</div>
      </div> : needLogin ? <Login onDone={enter} /> : user === null ? null : <>
        <a href="#admin-main" className="fixed left-3 top-3 z-[100] -translate-y-20 rounded-md bg-primary px-3 py-2 text-primary-foreground focus:translate-y-0">跳到主要内容</a>
        <aside className="fixed inset-y-0 left-0 z-40 hidden w-[232px] flex-col border-r bg-sidebar lg:flex">
          <div className="flex h-16 items-center px-5"><Brand /></div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-5"><Navigation route={route} navigate={navigate} /></div>
          <div className="p-3"><AccountActions user={user} onPassword={() => setPwdOpen(true)} onLogout={logout} /></div>
        </aside>

        <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          <SheetContent side="left" className="w-[280px] gap-0 overflow-hidden p-0">
            <SheetHeader className="h-16 shrink-0 justify-center border-b px-5 py-0">
              <SheetTitle className="text-left"><Brand /></SheetTitle>
              <SheetDescription className="sr-only">管理后台版块导航</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-5"><Navigation route={route} navigate={navigate} /></div>
            <div className="shrink-0 p-3"><AccountActions mobile user={user} onPassword={() => setPwdOpen(true)} onLogout={logout} /></div>
          </SheetContent>
        </Sheet>

        {/* 滚动收在内容区：文档级不滚动，滚动条只出现在顶栏以下，不再顶到导航。 */}
        <div className="flex h-dvh min-w-0 flex-col lg:pl-[232px]">
          <header className="z-30 flex h-14 shrink-0 items-center border-b bg-card px-4 sm:px-6 lg:px-7">
            <Button variant="ghost" size="icon" className="mr-1 size-10 lg:hidden" onClick={() => setMobileNavOpen(true)} aria-label="打开导航"><Menu /></Button>
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span className="hidden sm:inline">管理工作区</span><span className="hidden sm:inline">/</span><span className="truncate font-medium text-foreground">{routeName}</span>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <span className="hidden items-center gap-1.5 text-xs text-muted-foreground md:flex"><ShieldCheck className="size-3.5 text-primary" />企业数字员工</span>
              <span className="hidden h-4 w-px bg-border sm:block" />
              <span className="max-w-28 truncate text-xs font-medium">{user.username}</span>
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
            <main id="admin-main" className="mx-auto w-full min-w-0 max-w-[1560px] px-4 py-5 sm:px-6 lg:px-7 lg:py-6">
              <div key={route} className="admin-page-enter min-w-0"><Suspense fallback={<Skeleton className="h-64" />}><RoutePage /></Suspense></div>
            </main>
          </div>
        </div>
        <ChangePasswordDialog
          open={pwdOpen}
          forced={!!user.mustChangePassword}
          onClose={() => setPwdOpen(false)}
          onChanged={() => { setUser({ ...user, mustChangePassword: false }); setPwdOpen(false) }}
        />
      </>}
  </TooltipProvider>
}
