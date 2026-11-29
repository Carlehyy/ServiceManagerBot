import { useCallback, useEffect, useState, type ComponentType } from 'react'
import { KeyRound, LogOut, UserRound } from 'lucide-react'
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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ThemeProvider } from 'next-themes'

const ROUTE_PAGES: Record<RoutePath, ComponentType> = {
  '/overview': OverviewPage,
  '/schedule': BotSchedulePage,
  '/knowledge': BotFaqPage,
  '/users': UsersPage,
  '/sessions': SessionsPage,
  '/models': BotModelsPage,
  '/system': SystemPage,
}

export function App() {
  const [route, setRoute] = useState<RoutePath>(() => normalizeRoute(window.location.pathname))
  const [needLogin, setNeedLogin] = useState(false)
  const [user, setUser] = useState<AuthUserView | null>(null)
  const [pwdOpen, setPwdOpen] = useState(false)

  const enter = (u: AuthUserView) => { setUser(u); setNeedLogin(false); if (u.mustChangePassword) setPwdOpen(true) }
  useEffect(() => {
    document.title = '服务经理Bot 后台'
    // 深链路由：根路径与未知路径重定向到运行总览；后退/前进跟随浏览器历史
    const initial = normalizeRoute(window.location.pathname)
    if (window.location.pathname !== initial) window.history.replaceState({}, '', initial)
    setRoute(initial)
    const onPop = () => setRoute(normalizeRoute(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const navigate = useCallback((p: RoutePath) => {
    setRoute(cur => {
      if (p === cur) return cur
      window.history.pushState({}, '', p)
      return p
    })
  }, [])

  const logout = async () => { try { await api('POST', '/api/auth/logout') } catch { /* 忽略 */ } setUser(null); setNeedLogin(true); setPwdOpen(false) }

  const RoutePage = ROUTE_PAGES[route] ?? OverviewPage

  return <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false}><TooltipProvider delayDuration={200}>
    <Toaster position="top-center" />
    <div className="flex min-h-screen flex-col">
    {needLogin ? <><Login onDone={u => enter(u)} /><Footer /></> : user === null ? null : <>
      <header className="sticky top-0 z-30 border-b bg-card">
        <div className="mx-auto flex h-14 max-w-[1200px] items-center gap-4 px-6">
          <Brand />
          <span className="text-sm text-muted-foreground">TypeScript 新进程 · 端口 3111</span>
          <span className="flex-1" />
          <Button variant="outline" onClick={() => setPwdOpen(true)}><KeyRound />修改密码</Button>
          <Button variant="outline" onClick={logout}><UserRound />{user.username}<LogOut className="opacity-60" /></Button>
        </div>
        <div className="mx-auto flex h-11 max-w-[1200px] items-center px-6">
          <Tabs value={route} onValueChange={v => navigate(v as RoutePath)}>
            <TabsList className="h-auto gap-1 bg-transparent p-0">
              {ADMIN_TABS.map(([p, n]) => <TabsTrigger key={p} value={p} className="h-8 flex-none px-3 data-active:bg-mint data-active:text-green-strong">{n}</TabsTrigger>)}
            </TabsList>
          </Tabs>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1200px] flex-1 px-6 pt-6 pb-10">
        <RoutePage />
      </main>
      <Footer />
      <ChangePasswordDialog
        open={pwdOpen}
        forced={!!user.mustChangePassword}
        onClose={() => setPwdOpen(false)}
        onChanged={() => { setUser({ ...user, mustChangePassword: false }); setPwdOpen(false) }}
      />
    </>}
    </div>
  </TooltipProvider></ThemeProvider>
}
