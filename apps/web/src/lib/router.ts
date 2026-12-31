/**
 * 管理后台最小 history 路由（00 壳子专用，勿在业务页面扩展）。
 *
 * 说明：本仓库未引入 react-router。内网镜像下新增依赖会写入主仓库 node_modules
 * （worktree 通过 junction 复用主仓库依赖），因此按任务书约定自研此最小路由：
 * 仅支持后台一级路径 + history pushState/popstate，刷新与深链均由静态站
 * SPA fallback（apps/smbot/src/http/server.ts 的 setNotFoundHandler）保证。
 * 侧栏分组、页内分区（锚点）与图标见 nav.ts。
 *
 * 旧地址兼容（书签 / 历史记录里的旧链接仍可达）：
 * - /overview（运行总览）、/schedule（定时任务）、/system（系统配置）→ /map（运营看板）；
 *   /roles、/users（含旧分区锚点）→ /assistants#channels。
 * - /admin → /admin/users；只有 admin 可进入管理员工作区，其余已认证角色回 /map。
 * - admin 只能访问管理员工作区：/ 与任何平台页面地址（含旧地址）都回 /admin/users。
 * - / 的默认落点依赖角色：admin 到 /admin/users，平台用户到 /map。未认证时不得提前改写 /。
 */
import type { AuthRole } from '@/lib/api'

/** 平台工作区一级路由与显示名称，顺序与平台侧栏、全局搜索一致。 */
export const ADMIN_TABS = [
  ['/map', '运营看板'],
  ['/digital-employee', '数字员工'],
  ['/todo', '日程管理'],
  ['/notes', '个人笔记'],
  ['/community', '开放社区'],
  ['/knowledge', '知识治理'],
  ['/apps', '轻量应用'],
  ['/smart-routing', '事件中枢'],
  ['/assistants', '助手管理'],
  ['/models', '模型配置'],
  ['/integrations', '外部集成'],
  ['/sessions', '会话记录'],
  ['/push', '消息推送'],
] as const

/** 管理员工作区独立的一级路由，不混入平台侧栏；顺序即管理员侧栏的分组顺序。 */
export const USER_MANAGEMENT_TABS = [
  ['/admin/users', '用户管理'],
  ['/admin/feedback', '用户反馈'],
  ['/admin/operations', '平台运行'],
  ['/admin/knowledge', '知识治理'],
  ['/admin/team/login', '登录页面'],
  ['/admin/team/map', '作战地图'],
  ['/admin/team/hot-topics', '热点话题'],
  ['/admin/team/practices', '实践话题'],
  ['/admin/team/materials', '实用资料'],
  ['/admin/team/plugins', '插件市场'],
] as const

// 仅由普通成员的账户菜单打开，不进入平台侧栏或搜索。
const ACCOUNT_TABS = [
  ['/user-portrait', '用户画像'],
  ['/personal-assistant', '超级助理设置'],
] as const

export type PlatformRoutePath = (typeof ADMIN_TABS)[number][0] | (typeof ACCOUNT_TABS)[number][0]
export type UserManagementRoutePath = (typeof USER_MANAGEMENT_TABS)[number][0]
export type RoutePath = PlatformRoutePath | UserManagementRoutePath
export type RouteTab = readonly [RoutePath, string]

export const ROUTE_TABS: readonly RouteTab[] = [...ADMIN_TABS, ...ACCOUNT_TABS, ...USER_MANAGEMENT_TABS]
const ROUTE_PATHS = new Set<string>(ROUTE_TABS.map(([path]) => path))
const USER_MANAGEMENT_PATHS = new Set<string>(USER_MANAGEMENT_TABS.map(([path]) => path))
export const DEFAULT_ROUTE: PlatformRoutePath = '/map'
export const USER_MANAGEMENT_ROUTE: UserManagementRoutePath = '/admin/users'

/** 已退役或别名页面的一级路径 → 现行路由。 */
const LEGACY_PATH_REDIRECTS: Record<string, RoutePath> = {
  '/overview': '/map',
  '/schedule': '/map',
  '/system': '/map',
  '/roles': '/assistants',
  '/users': '/assistants',
  '/admin': USER_MANAGEMENT_ROUTE,
  '/admin/team': '/admin/team/login',
}

function cleanPath(pathname: string): string {
  return (pathname || '/').split('?')[0].replace(/\/+$/, '') || '/'
}

/** 已认证角色的根路径默认工作区；身份尚未读取时不调用它改写浏览器地址。 */
export function defaultRouteForRole(role: AuthRole): RoutePath {
  return role === 'admin' ? USER_MANAGEMENT_ROUTE : DEFAULT_ROUTE
}

/** 该一级路径是否由后台壳子接管（现行路由、别名或已退役的旧路由）。 */
export function isManagedPath(pathname: string): boolean {
  const p = cleanPath(pathname)
  return p === '/' || ROUTE_PATHS.has(p) || Object.hasOwn(LEGACY_PATH_REDIRECTS, p)
}

/**
 * 把 pathname 归一为已授权的一级路由。
 * role 缺省只表示“尚未做角色判断”：保留管理深链，等待 login/me 后再分流，不把它当成管理员授权。
 */
export function normalizeRoute(pathname: string, role?: AuthRole): RoutePath {
  const p = cleanPath(pathname)
  const route: RoutePath = p === '/'
    ? role === undefined ? DEFAULT_ROUTE : defaultRouteForRole(role)
    : ROUTE_PATHS.has(p)
      ? p as RoutePath
      : LEGACY_PATH_REDIRECTS[p] ?? DEFAULT_ROUTE
  if (role === 'user' && USER_MANAGEMENT_PATHS.has(route)) return DEFAULT_ROUTE
  if (role === 'admin' && !USER_MANAGEMENT_PATHS.has(route)) return USER_MANAGEMENT_ROUTE
  return route
}

/** 一级路由的显示名称（面包屑与空态页共用）。 */
export function routeLabel(path: RoutePath): string {
  return ROUTE_TABS.find(([routePath]) => routePath === path)?.[1] ?? path
}

/** 地址栏的路径、查询串与锚点（不含 origin）。 */
export interface LocationLike {
  pathname: string
  search: string
  hash: string
}

/** 原团队配置页的地图书签改走独立路由，仍需通过与新链接相同的角色判断。 */
function targetRoute(target: LocationLike): RoutePath {
  const oldMap = cleanPath(target.pathname) === '/admin/team' && target.hash === '#map'
  return normalizeRoute(oldMap ? '/admin/team/map' : target.pathname)
}

export interface WorkspaceRedirect {
  requiredRole: AuthRole
  requestedUrl: string
}

export interface AuthorizedLocation {
  route: RoutePath
  url: string
  section: string
  redirect?: WorkspaceRedirect
}

/**
 * 认证入口、首次改密完成和 history 前进/后退共用的地址校正。
 * 角色一旦确定便同步计算路由与地址，避免门禁结束后短暂渲染已拒绝的管理深链。
 */
export function resolveAuthorizedLocation(target: LocationLike, role?: AuthRole): AuthorizedLocation {
  const path = cleanPath(target.pathname)
  const requested = targetRoute(target)
  const route = normalizeRoute(path === '/' ? path : requested, role)
  if (role && path !== '/' && route !== requested && isManagedPath(path)) {
    return {
      route, url: route, section: '',
      redirect: {
        requiredRole: role === 'user' ? 'admin' : 'user',
        requestedUrl: target.pathname + target.search + target.hash,
      },
    }
  }
  // 先执行角色守卫，只有仍能进入助手管理的成员才能落到通道页签。
  const hash = route === '/assistants' && (path === '/users' || path === '/roles')
    ? '#channels'
    : path === route ? target.hash : ''
  return { route, url: `${route}${target.search}${hash}`, section: hash.slice(1) }
}

/** 个人笔记离开前可取消本次跳转，等到最后一次写入成功再继续。 */
export const BEFORE_PAGE_CHANGE = 'smbot:before-page-change'

/**
 * 程序跳转到页内锚点（如全局搜索命中作战地图的小类）后通知页面落点。
 * pushState 不触发 hashchange，页面靠这个事件展开并高亮目标。
 */
export const PAGE_ANCHOR_EVENT = 'smbot:page-anchor'

/**
 * 一次站内导航的落点：
 * - native：同页锚点，交给浏览器原生滚动，地址由浏览器改写；
 * - unchanged：目标地址与当前完全一致，不新增历史记录；
 * - push：改写地址栏并切换路由，section 为落点页内分区（地址栏锚点去掉 #）。
 */
export type NavOutcome =
  | { type: 'native' }
  | { type: 'unchanged'; redirect?: WorkspaceRedirect }
  | ({ type: 'push' } & AuthorizedLocation)

/** 解析一次站内导航：侧栏入口与页面内链接共用，保证地址栏、路由与分区高亮始终一致。 */
export function resolveNav(target: LocationLike, current: LocationLike, role?: AuthRole): NavOutcome {
  const next = resolveAuthorizedLocation(target, role)
  // 同页原生锚点照常滚动；旧链接需要改写地址，即使当前就在助手管理。
  if (next.route === target.pathname && next.route === current.pathname && target.hash) return { type: 'native' }
  if (next.url === `${current.pathname}${current.search}${current.hash}`) {
    return next.redirect ? { type: 'unchanged', redirect: next.redirect } : { type: 'unchanged' }
  }
  return { type: 'push', ...next }
}

/**
 * 程序导航（侧栏入口、全局搜索、站内链接）用 pushState 改写地址，不触发 hashchange。
 * 落点仍是当前页时页面不会重新挂载，要派发 PAGE_ANCHOR_EVENT 让页内内容按新地址同步（同页再点入口即清掉锚点）；
 * 跨页由页面挂载时读地址栏初值，不需要通知。
 */
export function needsAnchorNotify(outcome: NavOutcome, current: LocationLike): boolean {
  return outcome.type === 'push' && outcome.route === current.pathname
}
