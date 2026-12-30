import { toast } from 'sonner'
import { IslandDesk } from '@/components/IslandDesk'
import { island, closeIslandStream } from '@/lib/island'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ElementType } from 'react'
import { api, type AuthRole, type AuthUserView } from '@/lib/api'
import { isManagedPath, needsAnchorNotify, normalizeRoute, BEFORE_PAGE_CHANGE, PAGE_ANCHOR_EVENT, resolveAuthorizedLocation, resolveNav, type LocationLike, type NavOutcome, type RoutePath, type WorkspaceRedirect } from '@/lib/router'
import { conversationDrafts } from '@/lib/team-chat-drafts'
import { useChatInbox } from '@/lib/team-chat'
import { FEEDBACK_CHANGED_EVENT } from '@/lib/feedback'
import { fetchPendingFeedbackCount } from '@/lib/feedbackApi'
import { DecisionSlot } from '@/pages/admin/smart-routing/decisionSlot'
import { SMART_ROUTING_CHANGED_EVENT, getSmartRoutingAttentionCount } from '@/pages/admin/smart-routing/smartRoutingApi'
import { TeamName, useTeamName } from '@/lib/team-name'
import { Login } from '@/pages/Login'
import { Brand } from '@/components/layout'
import { MapLauncher } from '@/components/map-launcher'
import { ThemeToggle } from '@/components/theme-toggle'
import { WorkspaceShell } from '@/components/workspace-shell'
import { WorkspaceHeader } from '@/components/workspace-header'
import { CurrentAvatar } from '@/components/account-avatar'
import { MOBILE_LOGIN, mobileDestination } from '@/lib/mobile-access'
import { MobileNavigation } from '@/components/mobile-navigation'
import { usePortraitStatus } from '@/lib/portrait-status'
import { AccountMenu } from '@/components/account-menu'
import { ProfileDialog } from '@/components/profile-dialog'
import { ChangePasswordDialog } from '@/components/ChangePasswordDialog'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { SidebarInset } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'

// 侧栏含全局搜索和助理入口。登录后再与当前路由并行加载，保留壳层宽度，避免正文跳动。
const AppSidebar = lazy(() => import('@/components/app-sidebar').then(m => ({ default: m.AppSidebar })))
const RemoteAccessDialog = lazy(() => import('@/components/remote-access-dialog').then(m => ({ default: m.RemoteAccessDialog })))
const IslandDialog = lazy(() => import('@/components/IslandDialog').then(m => ({ default: m.IslandDialog })))

// 页面级懒加载：按路由分包，首屏只加载当前页面代码，降低首屏 JS 体积。
const DashboardPage = lazy(() => import('@/pages/admin/dashboard/DashboardPage').catch(() => ({
  default: () => <Alert variant="destructive">
    <AlertTitle>运营看板加载失败</AlertTitle>
    <AlertDescription>请检查网络连接后重试。</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => window.location.reload()}>刷新重试</Button></AlertAction>
  </Alert>,
})))
const DigitalEmployeePage = lazy(() => import('@/pages/admin/digital-employee/DigitalEmployeePage').then(m => ({ default: m.DigitalEmployeePage })))
const PortraitPage = lazy(() => import('@/pages/admin/portrait/PortraitPage'))
const NotesPage = lazy(() => import('@/pages/admin/notes/NotesPage'))
const ProjectsPage = lazy(() => import('@/pages/admin/projects/ProjectsPage'))
const CommunityPage = lazy(() => import('@/pages/admin/community/CommunityPage').then(m => ({ default: m.CommunityPage })))
const ModelsPage = lazy(() => import('@/pages/admin/models/ModelsPage'))
const IntegrationsPage = lazy(() => import('@/pages/admin/integrations/IntegrationsPage').then(m => ({ default: m.IntegrationsPage })))
const SessionsPage = lazy(() => import('@/pages/admin/sessions/SessionsPage').then(m => ({ default: m.SessionsPage })))
const AssistantsPage = lazy(() => import('@/pages/admin/users/AssistantsPage').then(m => ({ default: m.AssistantsPage })))
const DecisionNotices = lazy(() => import('@/pages/admin/smart-routing/DecisionNotices').then(m => ({ default: m.DecisionNotices })))
const SmartRoutingPage = lazy(() => import('@/pages/admin/smart-routing/SmartRoutingPage').then(m => ({ default: m.SmartRoutingPage })))
const KnowledgePage = lazy(() => import('@/pages/admin/knowledge/KnowledgePage').then(m => ({ default: m.KnowledgePage })))
const SharedAppsPage = lazy(() => import('@/pages/admin/shared-apps/SharedAppsPage').then(m => ({ default: m.SharedAppsPage })))
const PushPage = lazy(() => import('@/pages/admin/push/PushPage').then(m => ({ default: m.PushPage })))
const PlatformUsersPage = lazy(() => import('@/pages/admin/platform-users/PlatformUsersPage').then(m => ({ default: m.PlatformUsersPage })))
const OperationsPage = lazy(() => import('@/pages/admin/operations/OperationsPage'))
const FeedbackAdminPage = lazy(() => import('@/pages/admin/feedback/FeedbackAdminPage').then(m => ({ default: m.FeedbackAdminPage })))
// 管理员的共享知识库与成员侧的知识库页同在一个目录，但各自独立：这里只装载管理员专用页面。
const PracticeMaterialsPage = lazy(() => import('@/pages/admin/community/best-practices/MaterialsPage'))
const NewsAdmin = lazy(() => import('@/pages/admin/community/hot-topics/NewsAdmin'))
const PracticeTopicsPage = lazy(() => import('@/pages/admin/community/PracticeTopicsPage'))
const AdminKnowledgePage = lazy(() => import('@/pages/admin/knowledge/AdminKnowledgePage').then(m => ({ default: m.AdminKnowledgePage })))
// 反馈弹窗里带分页控件（data-grid），第一次打开后按需加载，不把表格代码放进首屏包。
const FeedbackDialog = lazy(() => import('@/components/FeedbackDialog').then(m => ({ default: m.FeedbackDialog })))

const AdminPluginsPage = lazy(() => import('@/pages/admin/integrations/AdminPluginsPage'))
const TeamLoginPage = lazy(() => import('@/pages/admin/team/TeamLoginPage'))
const TeamMapPage = lazy(() => import('@/pages/admin/team/TeamMapPage'))

const ROUTE_PAGES: Record<RoutePath, ElementType> = {
  '/map': DashboardPage,
  '/digital-employee': DigitalEmployeePage,
  '/todo': ProjectsPage,
  '/notes': NotesPage,
  '/user-portrait': PortraitPage,
  '/community': CommunityPage,
  '/knowledge': KnowledgePage,
  '/apps': SharedAppsPage,
  '/smart-routing': SmartRoutingPage,
  '/assistants': AssistantsPage,
  '/models': ModelsPage,
  '/integrations': IntegrationsPage,
  '/sessions': SessionsPage,
  '/push': PushPage,
  '/admin/users': PlatformUsersPage,
  '/admin/feedback': FeedbackAdminPage,
  '/admin/operations': OperationsPage,
  '/admin/knowledge': AdminKnowledgePage,
  '/admin/team/login': TeamLoginPage,
  '/admin/team/map': TeamMapPage,
  '/admin/team/hot-topics': NewsAdmin,
  '/admin/team/practices': PracticeTopicsPage,
  '/admin/team/materials': PracticeMaterialsPage,
  '/admin/team/plugins': AdminPluginsPage,
}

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

const WORKSPACE_REDIRECT_NOTICE = 'workspace-redirect'

export function App() {
  const teamName = useTeamName()
  // 路由只认一级路径；页内分区（地址栏锚点去掉 #）单独记，同页切换分区不重挂页面。
  const [route, setRoute] = useState<RoutePath>(() => normalizeRoute(window.location.pathname))
  const [section, setSection] = useState(() => window.location.hash.slice(1))
  const [webTitle, setWebTitle] = useState('')
  const [needLogin, setNeedLogin] = useState(false)
  const [authChecking, setAuthChecking] = useState(true)
  const [user, setUser] = useState<AuthUserView | null>(null)
  const portrait = usePortraitStatus(!island && user?.role === 'user' && !user.mustChangePassword ? user.username : undefined)
  const [workspaceRedirect, setWorkspaceRedirect] = useState<WorkspaceRedirect>()
  const [pwdOpen, setPwdOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [remoteOpen, setRemoteOpen] = useState(false)
  const [islandOpen, setIslandOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // 反馈弹窗带分页控件，第一次打开后才挂载并按需加载（见 FeedbackDialog 的懒加载）。
  const [feedbackMounted, setFeedbackMounted] = useState(false)
  // 管理员侧栏的待处理反馈计数；平台用户不显示，非管理员一律保持 0。
  const [pendingFeedback, setPendingFeedback] = useState(0)
  const [chatUnread, setChatUnread] = useState(0)
  // 平台用户侧栏的事件中枢待办计数：只有需要本人处理的事项才计数，助手顺利完成的不打扰。
  const [workspaceNoticeSlot, setWorkspaceNoticeSlot] = useState<HTMLDivElement | null>(null)
  const [footerNoticeSlot, setFooterNoticeSlot] = useState<HTMLDivElement | null>(null)
  const [decisionSlot, setDecisionSlot] = useState<HTMLDivElement | null>(null)
  const [pendingRouting, setPendingRouting] = useState(0)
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
    if (!island && next.redirect) setWorkspaceRedirect(next.redirect)
  }, [])

  const enter = useCallback((nextUser: AuthUserView) => {
    // 在路由页开始并行下载之前发出地图脚本请求，避免排在整页图表依赖之后。
    // 这里只预热静态模块，成员数据仍由工作区管理，加载失败由弹窗处理。
    if (!island && nextUser.role === 'user' && !nextUser.mustChangePassword) {
      void import('@/pages/admin/map/MapPage').catch(() => {})
    }
    if (!island && window.location.pathname === MOBILE_LOGIN) {
      window.history.replaceState({}, '', mobileDestination(nextUser.role, window.location.hash))
    }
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
    setWorkspaceRedirect(undefined)
    toast.dismiss(WORKSPACE_REDIRECT_NOTICE)
    setNeedLogin(true)
    setUser(null)
    setAuthChecking(false)
    setPwdOpen(false)
    setProfileOpen(false)
    closeIslandStream()
    setRemoteOpen(false)
    setIslandOpen(false)
    setFeedbackOpen(false)
    setPendingFeedback(0)
    setChatUnread(0)
    setDialogTrigger(null)
  }, [])

  const endSession = useCallback(async (requestedUrl?: string) => {
    try {
      await api('POST', '/api/auth/logout')
    } catch {
      if (requestedUrl) {
        toast.error('退出登录失败，请重试')
        return
      }
    }
    if (requestedUrl) window.history.replaceState({}, '', requestedUrl)
    clearSession()
  }, [clearSession])

  useEffect(() => {
    if (!workspaceRedirect || !user || user.mustChangePassword) return
    const { requiredRole, requestedUrl } = workspaceRedirect
    toast.info(requiredRole === 'admin' ? '此链接需要管理员账号' : '此链接需要平台成员账号', {
      id: WORKSPACE_REDIRECT_NOTICE,
      description: requiredRole === 'admin' ? '你已回到平台工作区。' : '你已回到用户管理。',
      duration: 10000,
      action: { label: '切换账号', onClick: () => void endSession(requestedUrl) },
    })
    setWorkspaceRedirect(undefined)
  }, [workspaceRedirect, user, endSession])

  useEffect(() => {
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

  /** 程序导航改写地址并同步壳层分区状态；落点仍是当前页时通知页面跟上（pushState 不触发 hashchange）。 */
  const commitNavigation = useCallback((outcome: Extract<NavOutcome, { type: 'push' }>, current: LocationLike) => {
    if (!window.dispatchEvent(new CustomEvent(BEFORE_PAGE_CHANGE, { cancelable: true, detail: outcome.url }))) return
    window.history.pushState({}, '', outcome.url)
    setRoute(outcome.route)
    setSection(outcome.section)
    toast.dismiss(WORKSPACE_REDIRECT_NOTICE)
    if (!island && outcome.redirect) setWorkspaceRedirect(outcome.redirect)
    if (needsAnchorNotify(outcome, current)) window.dispatchEvent(new Event(PAGE_ANCHOR_EVENT))
    scrollMainToTop()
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
      if (island && url.pathname === '/assistants') {
        event.preventDefault()
        const fallback = () => toast.error('无法打开浏览器，请在平台进入助手管理', {
          action: { label: '复制地址', onClick: () => { void navigator.clipboard.writeText(url.href).catch(() => toast.error('复制失败')) } },
        })
        if (!island.assistants) return fallback()
        void island.assistants(url.hash).then(ok => {
          if (ok) toast.success('已在浏览器打开助手管理')
          else fallback()
        }, fallback)
        return
      }
      // 只接管现行路由与已退役的旧路由，其余路径交给浏览器整页跳转。
      if (!isManagedPath(url.pathname)) return
      // 同页锚点交给浏览器原生滚动；其余站内链接一律接管（落点与当前一致时不新增历史记录，也不整页刷新）。
      const current = currentLocation()
      const outcome = resolveNav(url, current, userRef.current?.role)
      if (outcome.type === 'native') return
      event.preventDefault()
      if (outcome.type === 'unchanged') {
        if (!island && outcome.redirect) setWorkspaceRedirect(outcome.redirect)
        return
      }
      commitNavigation(outcome, current)
    }
    document.addEventListener('click', onInternalLink)
    return () => document.removeEventListener('click', onInternalLink)
  }, [commitNavigation])

  // 登录态检查与未授权事件必须保留：深链刷新和接口 401 都回到统一登录页。
  useEffect(() => {
    // 每次扫码都显示账号密码表单，不拿浏览器中已有的会话跳过登录。
    if (!island && window.location.pathname === MOBILE_LOGIN) clearSession()
    else api<{ user: AuthUserView }>('GET', '/api/auth/me')
      .then(r => enter(r.user))
      .catch(clearSession)
    window.addEventListener('smbot:unauthorized', clearSession)
    return () => window.removeEventListener('smbot:unauthorized', clearSession)
  }, [clearSession, enter])

  // 侧栏与全局搜索入口：进入页面；已在同一页时清掉分区锚点并回到页顶，页内内容经锚点事件跟着回到默认。
  // 带 hash 时是跳到页内落点（全局搜索命中作战地图条目）：改写地址后通知页面展开并高亮目标。
  const navigate = useCallback((path: RoutePath, hash?: string) => {
    const current = currentLocation()
    const outcome = resolveNav({ pathname: path, search: '', hash: hash ? `#${hash}` : '' }, current, userRef.current?.role)
    if (outcome.type === 'push') {
      commitNavigation(outcome, current)
    } else if (outcome.type === 'native') {
      // 同页锚点本来交给浏览器原生滚动；这里是程序跳转，没有点击可交托，地址由这里改写。
      window.history.pushState({}, '', `${path}#${hash ?? ''}`)
      // pushState 不触发 hashchange，壳层分区状态与地图页事件一样在这里同步。
      setSection(hash ?? '')
    } else if (!island && outcome.redirect) {
      setWorkspaceRedirect(outcome.redirect)
    }
    scrollMainToTop()
    if (hash) window.dispatchEvent(new Event(PAGE_ANCHOR_EVENT))
  }, [commitNavigation])

  const logout = () => endSession()

  const passwordChanged = () => {
    if (!user) return
    enter({ ...user, mustChangePassword: false })
    setProfileOpen(false)
  }

  const profileSaved = (nextUser: AuthUserView) => {
    // 与 enter / passwordChanged 一致：身份变化同时更新 ref，站内链接与前进/后退才读得到最新身份。
    userRef.current = nextUser
    setUser(nextUser)
  }

  // 管理员侧栏的待处理计数：进入工作区、切换页面时拉一次，每 60 秒兜底一次；管理员页改完状态会广播事件立即刷新。
  useEffect(() => {
    if (!user || user.role !== 'admin' || user.mustChangePassword) {
      setPendingFeedback(0)
      return
    }
    let cancelled = false
    const load = () => {
      fetchPendingFeedbackCount()
        .then(count => { if (!cancelled) setPendingFeedback(count) })
        .catch(() => { /* 计数失败不打扰用户，保留上一次的数字 */ })
    }
    load()
    const timer = window.setInterval(load, 60_000)
    window.addEventListener(FEEDBACK_CHANGED_EVENT, load)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener(FEEDBACK_CHANGED_EVENT, load)
    }
  }, [user, route])

  // 事件中枢待办计数：进入工作区、切换页面时拉一次，每 60 秒兜底一次；页面处理完待办会广播事件立即刷新。
  useEffect(() => {
    if (!user || user.role !== 'user' || user.mustChangePassword) {
      setPendingRouting(0)
      return
    }
    let cancelled = false
    const load = () => {
      getSmartRoutingAttentionCount()
        .then(result => { if (!cancelled) setPendingRouting(result.pendingCount) })
        .catch(() => { /* 计数失败不打扰用户，保留上一次的数字 */ })
    }
    load()
    const timer = window.setInterval(load, 60_000)
    window.addEventListener(SMART_ROUTING_CHANGED_EVENT, load)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener(SMART_ROUTING_CHANGED_EVENT, load)
    }
  }, [user, route])

  const inMembers = route === '/todo' && section.split('/')[0] === 'members'
  const chatUser = !island && user?.role === 'user' && !user.mustChangePassword ? user.username : undefined
  // Keep pending files across in-app navigation, never across user changes or reloads.
  const chatDrafts = useMemo(() => conversationDrafts(chatUser ?? ''), [chatUser])
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if ([...chatDrafts.read().values()].some(d => d.files?.length)) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [chatDrafts])
  useChatInbox(inMembers ? undefined : chatUser, setChatUnread)

  const RoutePage = ROUTE_PAGES[route] ?? DashboardPage
  const isChat = route === '/digital-employee'
  const activeWebTitle = route === '/apps' ? webTitle : ''
  const fillsWorkspace = isChat || route === '/notes' || Boolean(activeWebTitle)
  const projectOverview = route === '/todo' && ['', 'overview'].includes(section.split('/')[0])
  const fitProjectView = route === '/todo' && ['calendar', 'projects', 'mine', 'members'].includes(section.split('/')[0])
  const pageLayout = fillsWorkspace ? 'h-full min-w-0' : route === '/map'
    ? 'min-h-full w-full min-w-0 bg-background'
    : `mx-auto w-full min-w-0 ${route === '/models' || route === '/smart-routing' || route === '/knowledge' ? 'max-w-6xl' : 'max-w-[1560px]'} px-4 py-6 sm:px-6 lg:px-8 lg:py-7`

  return <TeamName.Provider value={teamName}><TooltipProvider delayDuration={200}>
      <Toaster position="top-center" />
      {authChecking ? <div className="flex min-h-screen flex-col items-center justify-center gap-5">
        <Brand />
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner />正在检查登录状态</div>
      </div> : needLogin ? (island ? <IslandDesk><Login onDone={enter} /></IslandDesk> : <Login onDone={enter} />) : user === null ? null : user.mustChangePassword ? <ForcedPasswordGate /> : island ? (
        <IslandDesk logout={logout}>
          {user.role === 'user' ? <Suspense fallback={<Spinner />}><DigitalEmployeePage key={user.username} username={user.username} /></Suspense>
            : <p>请退出登录并使用平台成员账号。</p>}
        </IslandDesk>
      ) : <CurrentAvatar.Provider value={user.avatar?.value ?? null}>
        {remoteOpen && user.role === 'user' && <Suspense fallback={<Spinner aria-label="正在加载远程控制" />}>
          <RemoteAccessDialog origin={user.mobileOrigin} trigger={dialogTrigger} close={() => setRemoteOpen(false)} />
        </Suspense>}
        {islandOpen && <Suspense fallback={<Spinner className="fixed left-1/2 top-1/2 z-50" aria-label="正在加载安装窗口" />}>
          <IslandDialog trigger={dialogTrigger} close={() => setIslandOpen(false)} />
        </Suspense>}
        <Button asChild className="fixed left-3 top-3 z-[100] -translate-y-20 focus:translate-y-0"><a href="#admin-main">跳到主要内容</a></Button>
        <DecisionSlot.Provider value={setDecisionSlot}>
        <WorkspaceShell>
          {/* 个人信息（账户菜单）在页面左下角；触发元素同时交给改密、用户信息与意见反馈三个弹窗，关闭后焦点回到这里。 */}
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载导航" className="hidden w-(--sidebar-width) shrink-0 md:block" />}>
            <AppSidebar
              key={user.username}
              member={user.role === 'user' ? user : undefined}
              route={route}
              section={section}
              navigate={navigate}
              role={user.role}
              badges={{ '/admin/feedback': pendingFeedback, '/smart-routing': pendingRouting, '/todo': chatUnread }}
              account={<AccountMenu
                user={user}
                onProfile={trigger => { setDialogTrigger(trigger); setProfileOpen(true) }}
                onPassword={trigger => { setDialogTrigger(trigger); setPwdOpen(true) }}
                discovery={portrait?.unread}
                onPortrait={() => navigate('/user-portrait')}
                onRemote={trigger => { setDialogTrigger(trigger); setRemoteOpen(true) }}
                onIsland={trigger => { setDialogTrigger(trigger); setIslandOpen(true) }}
                onFeedback={trigger => {
                  setDialogTrigger(trigger)
                  setFeedbackMounted(true)
                  setFeedbackOpen(true)
                }}
                onLogout={logout}
              />}
            />
          </Suspense>
          {/* 用 clip 而不是 hidden：hidden 会把这个容器变成滚动容器，页内定位时它自己被滚走，顶栏被顶出视野。 */}
          <SidebarInset className="min-h-0 min-w-0 overflow-clip">
            {/* 顶栏：当前页面导航在最左；主题切换在右上角。 */}
            <WorkspaceHeader route={route} webTitle={activeWebTitle}>
              {user.role === 'user' && <MapLauncher key={user.username} route={route} section={route === '/map' ? section : undefined} setSection={setSection} />}
              <ThemeToggle labeled />
            </WorkspaceHeader>
            {/* 聊天、个人笔记和嵌入网页占满顶栏下方的剩余空间，联系人与消息各自滚动。其他页面仍由 admin-main 滚动。 */}
            <div id="admin-main" tabIndex={-1} className={fillsWorkspace ? 'min-h-0 flex-1 overflow-hidden' : 'min-h-0 flex-1 overflow-y-auto ' + (projectOverview ? 'no-scrollbar!' : '[scrollbar-gutter:stable]')}>
              <div className={fitProjectView ? pageLayout + ' h-full' : pageLayout}>
                {/* 用户管理页要知道当前登录账号：自己所在的一行不给重置密码与停用（规则见 PlatformUsersTable 的 accountActions）。 */}
                <div key={route} className={fillsWorkspace || fitProjectView ? 'admin-page-enter h-full min-w-0' : 'admin-page-enter min-w-0'}><Suspense fallback={<Skeleton className="h-64" />}>
                  {route === '/admin/users' ? <PlatformUsersPage currentUsername={user.username} />
                    : route === '/todo' ? <ProjectsPage noticeSlot={setWorkspaceNoticeSlot} drafts={chatDrafts} key={user.username} username={user.username} unread={chatUnread} onUnread={setChatUnread} />
                    : route === '/user-portrait' ? <PortraitPage revision={portrait?.revision} key={user.username} username={user.username} onModels={() => navigate('/models')} />
                    : route === '/notes' ? <NotesPage key={user.username} username={user.username} />
                    : route === '/integrations' ? <IntegrationsPage key={user.username} username={user.username} />
                    : isChat ? <DigitalEmployeePage noticeSlot={setWorkspaceNoticeSlot} key={user.username} username={user.username} /> : route === '/apps' ? <SharedAppsPage key={user.username} onWebTitle={setWebTitle} /> : <RoutePage />}
                </Suspense></div>
              </div>
            </div>
            {/* Keep reminders outside the scrollport so grids and the calendar measure the remaining height. */}
            {(route === '/todo' || route === '/smart-routing') && (
              <div ref={setFooterNoticeSlot} role="region" aria-label={route === '/todo' ? '日程提醒' : '事件提醒'}
                className="@container/schedule-notice no-scrollbar! mx-auto max-h-[27dvh] w-full max-w-[1560px] shrink-0 overflow-y-auto overscroll-contain px-4 pt-1 pb-3 empty:hidden sm:px-6 lg:px-8" />
            )}
            {user.role === 'user' && <MobileNavigation route={route} navigate={navigate} unread={chatUnread} />}
          </SidebarInset>
        </WorkspaceShell>
        {user.role === 'user' && <Suspense fallback={null}><DecisionNotices key={user.username} username={user.username}
          slot={decisionSlot} workspaceSlot={workspaceNoticeSlot} footerSlot={footerNoticeSlot} /></Suspense>}
        </DecisionSlot.Provider>
      </CurrentAvatar.Provider>}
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
      {/* 意见反馈同样由账户菜单打开：首次打开后才挂载，弹窗里的分页控件随之按需加载。 */}
      {user && !needLogin && !user.mustChangePassword && feedbackMounted && <Suspense fallback={null}>
        <FeedbackDialog
          open={feedbackOpen}
          trigger={dialogTrigger}
          onClose={() => setFeedbackOpen(false)}
        />
      </Suspense>}
  </TooltipProvider></TeamName.Provider>
}
