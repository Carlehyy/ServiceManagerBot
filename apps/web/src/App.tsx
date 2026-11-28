import { useEffect, useState } from 'react'
import { KeyRound, LogOut, UserRound } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { BotConfigPage } from '@/pages/bot/ConfigPage'
import { BotFaqPage } from '@/pages/bot/FaqPage'
import { BotSchedulePage } from '@/pages/bot/SchedulePage'
import { BotRuntimePage } from '@/pages/bot/RuntimePage'
import { BotModelsPage } from '@/pages/bot/ModelsPage'
import { BotRolesPage } from '@/pages/bot/RolesPage'
import { Login } from '@/pages/Login'
import { Brand, Footer } from '@/components/layout'
import { ChangePasswordDialog } from '@/components/ChangePasswordDialog'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ThemeProvider } from 'next-themes'

type BotTab = 'config' | 'roles' | 'models' | 'faq' | 'schedule' | 'runtime'
const BOT_TABS: [BotTab, string][] = [
  ['config', '配置'], ['roles', '岗位与权限'], ['models', '模型配置'], ['faq', 'FAQ'], ['schedule', '调度'], ['runtime', '运行'],
]

export function App() {
  const [botTab, setBotTab] = useState<BotTab>('runtime')
  const [needLogin, setNeedLogin] = useState(false)
  const [user, setUser] = useState<AuthUserView | null>(null)
  const [pwdOpen, setPwdOpen] = useState(false)

  const enter = (u: AuthUserView) => { setUser(u); setNeedLogin(false); if (u.mustChangePassword) setPwdOpen(true) }
  useEffect(() => {
    document.title = '服务经理Bot 后台'
    api<{ user: AuthUserView }>('GET', '/api/auth/me').then(r => enter(r.user)).catch(e => { if (e.status === 401) setNeedLogin(true) })
    const f = () => { setNeedLogin(true); setUser(null) }
    window.addEventListener('smbot:unauthorized', f)
    return () => window.removeEventListener('smbot:unauthorized', f)
  }, [])
  const logout = async () => { try { await api('POST', '/api/auth/logout') } catch { /* 忽略 */ } setUser(null); setNeedLogin(true); setPwdOpen(false) }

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
          <Tabs value={botTab} onValueChange={v => setBotTab(v as BotTab)}>
            <TabsList className="h-auto gap-1 bg-transparent p-0">
              {BOT_TABS.map(([t, n]) => <TabsTrigger key={t} value={t} className="h-8 flex-none px-3 data-active:bg-mint data-active:text-green-strong">{n}</TabsTrigger>)}
            </TabsList>
          </Tabs>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1200px] flex-1 px-6 pt-6 pb-10">
        {botTab === 'config' ? <BotConfigPage />
          : botTab === 'roles' ? <BotRolesPage />
          : botTab === 'models' ? <BotModelsPage />
          : botTab === 'faq' ? <BotFaqPage />
          : botTab === 'schedule' ? <BotSchedulePage />
          : <BotRuntimePage />}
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
