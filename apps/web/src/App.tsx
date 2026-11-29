import { useCallback, useEffect, useState, type ComponentType } from 'react'
import {
  BookOpen, CalendarClock, Cpu, KeyRound, LayoutDashboard, Loader2, LogOut,
  Menu, MessagesSquare, Settings2, ShieldCheck, UserRound, UsersRound,
  type LucideIcon,
} from 'lucide-react'
import { ThemeProvider } from 'next-themes'
import { api, type AuthUserView } from '@/lib/api'
import { ADMIN_TABS, normalizeRoute, type RoutePath } from '@/lib/router'
import { OverviewPage } from '@/pages/admin/overview/OverviewPage'
import { BotSchedulePage } from '@/pages/admin/schedule/SchedulePage'
import { BotFaqPage } from '@/pages/admin/knowledge/FaqPage'
import { UsersPage } from '@/pages/admin/users/UsersPage'
import { SessionsPage } from '@/pages/admin/sessions/SessionsPage'
import { BotModelsPage } from '@/pages/admin/models/ModelsPage'
import { SystemPage } from '@/pages/admin/system/SystemPage'
import { Login } from '@/pages/Login'
import { Brand, Footer } from '@/components/layout'
import { ChangePasswordDialog } from '@/components/ChangePasswordDialog'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

const ROUTE_PAGES: Record<RoutePath, ComponentType> = {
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
    <p className="mb-3 px-3 text-[11px] font-medium tracking-[0.12em] text-muted-foreground">工作区</p>
    {ADMIN_TABS.map(([path, label]) => {
      const Icon = ROUTE_ICONS[path]
      const active = route === path
      return <button
        key={path}
        type="button"
        aria-current={active ? 'page' : undefined}
        onClick={() => navigate(path)}
        className={cn(
          'group relative flex h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-[13px] font-medium transition-colors',
          active ? 'bg-sidebar-accent text-sidebar-accent-foreground' : 'text-sidebar-foreground hover:bg-muted hover:text-foreground',
        )}
      >
        {active && <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" aria-hidden />}
        <Icon className={cn('size-[17px]', active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground')} />
        <span>{label}</span>
      </button>
    })}
  </nav>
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

  return <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false}>
    <TooltipProvider delayDuration={200}>
      <Toaster position="top-center" />
      {authChecking ? <div className="flex min-h-screen flex-col items-center justify-center gap-5">
        <Brand />
        <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="正在检查登录状态" />
      </div> : needLogin ? <Login onDone={enter} /> : user === null ? null : <>
        <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r bg-sidebar lg:flex">
          <div className="flex h-[72px] items-center border-b px-5"><Brand /></div>
          <div className="flex-1 overflow-y-auto px-3 py-5"><Navigation route={route} navigate={navigate} /></div>
          <div className="border-t p-3">
            <div className="mb-2 flex items-center gap-2.5 rounded-lg px-2 py-2">
              <span className="flex size-8 items-center justify-center rounded-full bg-mint text-green-strong"><UserRound className="size-4" /></span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium">{user.username}</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">团队管理员</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-1">
              <Button variant="ghost" size="sm" onClick={() => setPwdOpen(true)}><KeyRound />修改密码</Button>
              <Button variant="ghost" size="sm" onClick={logout}><LogOut />退出</Button>
            </div>
          </div>
        </aside>

        <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          <SheetContent side="left" className="w-[280px] p-0">
            <SheetHeader className="h-[72px] justify-center border-b px-5">
              <SheetTitle className="text-left"><Brand /></SheetTitle>
              <SheetDescription className="sr-only">管理后台版块导航</SheetDescription>
            </SheetHeader>
            <div className="flex-1 overflow-y-auto px-3 py-5"><Navigation route={route} navigate={navigate} /></div>
          </SheetContent>
        </Sheet>

        <div className="flex min-h-screen flex-col lg:pl-60">
          <header className="sticky top-0 z-30 flex h-16 items-center border-b bg-background/95 px-4 backdrop-blur sm:px-6 lg:px-8">
            <Button variant="ghost" size="icon" className="mr-2 lg:hidden" onClick={() => setMobileNavOpen(true)} aria-label="打开导航"><Menu /></Button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs text-muted-foreground"><span>管理后台</span><span>/</span><span>{routeName}</span></div>
              <p className="mt-0.5 truncate text-sm font-medium">{routeName}</p>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <span className="hidden items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 text-xs text-muted-foreground md:flex"><ShieldCheck className="size-3.5 text-primary" />管理工作区</span>
              <span className="hidden text-xs font-medium sm:inline">{user.username}</span>
              <Button variant="ghost" size="icon-sm" className="lg:hidden" onClick={() => setPwdOpen(true)} aria-label="修改密码"><KeyRound /></Button>
              <Button variant="ghost" size="icon-sm" className="lg:hidden" onClick={logout} aria-label="退出登录"><LogOut /></Button>
            </div>
          </header>
          <main className="mx-auto w-full max-w-[1500px] flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
            <RoutePage />
          </main>
          <Footer />
        </div>
        <ChangePasswordDialog
          open={pwdOpen}
          forced={!!user.mustChangePassword}
          onClose={() => setPwdOpen(false)}
          onChanged={() => { setUser({ ...user, mustChangePassword: false }); setPwdOpen(false) }}
        />
      </>}
    </TooltipProvider>
  </ThemeProvider>
}
