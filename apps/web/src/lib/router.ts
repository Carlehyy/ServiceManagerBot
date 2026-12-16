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
 * - /overview（运行总览）、/schedule（定时任务）、/system（系统配置）→ /map（作战地图）；
 *   /roles（角色配置）→ /users（消息路由）；/models（模型配置）→ /assistants（助手管理）。
 * - 旧「权限配置」页的分区锚点（/users#users-roles 等）不再跨页映射，一律落在 /users。
 */

/** 后台一级路由与显示名称，顺序与左侧导航、全局搜索一致；末尾的隐藏页面不在侧栏（见 nav.ts）。 */
export const ADMIN_TABS = [
  ['/map', '作战地图'],
  ['/digital-employee', '数字员工'],
  ['/todo', '待办事项'],
  ['/community', '开放社区'],
  ['/knowledge', '服务经理知识库'],
  ['/users', '消息路由'],
  ['/assistants', '助手管理'],
  ['/integrations', '外部集成'],
  ['/sessions', '会话记录'],
  ['/push', '消息推送'],
] as const

export type RoutePath = (typeof ADMIN_TABS)[number][0]

const ROUTE_PATHS = new Set<string>(ADMIN_TABS.map(([p]) => p))
export const DEFAULT_ROUTE: RoutePath = '/map'

/** 已退役页面的一级路径 → 现行路由。 */
const LEGACY_PATH_REDIRECTS: Record<string, RoutePath> = {
  '/overview': '/map',
  '/schedule': '/map',
  '/system': '/map',
  '/roles': '/users',
  '/models': '/assistants',
}

function cleanPath(pathname: string): string {
  return (pathname || '/').split('?')[0].replace(/\/+$/, '') || '/'
}

/** 该一级路径是否由后台壳子接管（现行路由或已退役的旧路由，均不做整页跳转）。 */
export function isManagedPath(pathname: string): boolean {
  const p = cleanPath(pathname)
  return ROUTE_PATHS.has(p) || Object.hasOwn(LEGACY_PATH_REDIRECTS, p)
}

/** 把浏览器 pathname 归一成一级路由：未知路径（含 / 与尾斜杠）与旧路由一律映射到现行路由。 */
export function normalizeRoute(pathname: string): RoutePath {
  const p = cleanPath(pathname)
  if (ROUTE_PATHS.has(p)) return p as RoutePath
  return LEGACY_PATH_REDIRECTS[p] ?? DEFAULT_ROUTE
}

/** 一级路由的显示名称（面包屑与空态页共用）。 */
export function routeLabel(path: RoutePath): string {
  return ADMIN_TABS.find(([routePath]) => routePath === path)?.[1] ?? path
}

/** 地址栏的路径、查询串与锚点（不含 origin）。 */
export interface LocationLike {
  pathname: string
  search: string
  hash: string
}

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
  | { type: 'unchanged' }
  | { type: 'push'; url: string; route: RoutePath; section: string }

/** 解析一次站内导航：侧栏入口与页面内链接共用，保证地址栏、路由与分区高亮始终一致。 */
export function resolveNav(target: LocationLike, current: LocationLike): NavOutcome {
  const route = normalizeRoute(target.pathname)
  // 同页锚点保留浏览器原生滚动（分区高亮由 hashchange 同步）；跨页面链接不再整页刷新。
  if (route === current.pathname && target.hash && target.pathname === current.pathname) return { type: 'native' }
  // 路由被旧地址映射改写时丢弃旧锚点，直接落到现行页面。
  const keepsHash = route === target.pathname
  const url = `${route}${target.search}${keepsHash ? target.hash : ''}`
  if (url === `${current.pathname}${current.search}${current.hash}`) return { type: 'unchanged' }
  return { type: 'push', url, route, section: keepsHash ? target.hash.slice(1) : '' }
}
