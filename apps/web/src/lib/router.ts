/**
 * 管理后台最小 history 路由（00 壳子专用，勿在业务页面扩展）。
 *
 * 说明：本仓库未引入 react-router。内网镜像下新增依赖会写入主仓库 node_modules
 * （worktree 通过 junction 复用主仓库依赖），因此按任务书约定自研此最小路由：
 * 仅支持后台一级路径 + history pushState/popstate，刷新与深链均由静态站
 * SPA fallback（apps/smbot/src/http/server.ts 的 setNotFoundHandler）保证。
 *
 * 旧地址兼容（书签 / 历史记录里的旧链接仍可达）：
 * - /schedule（定时任务）→ /overview；/models（模型配置）→ /assistants。
 * - 旧权限配置的分区锚点按去向映射：#users-roles / #users-role-capabilities / #users-push
 *   → /roles；#users-people / #users-access-lists / #users-bindings / #users-command-permits → /users。
 */

/** 后台一级路由与显示名称，顺序与左侧导航一致。 */
export const ADMIN_TABS = [
  ['/overview', '运行总览'],
  ['/sessions', '会话记录'],
  ['/push', '消息推送'],
  ['/users', '用户配置'],
  ['/roles', '角色配置'],
  ['/assistants', '助手配置'],
  ['/knowledge', '知识治理'],
  ['/system', '系统配置'],
] as const

export type RoutePath = (typeof ADMIN_TABS)[number][0]

const ROUTE_PATHS = new Set<string>(ADMIN_TABS.map(([p]) => p))
export const DEFAULT_ROUTE: RoutePath = '/overview'

/** 已退役页面的一级路径 → 现行路由。 */
const LEGACY_PATH_REDIRECTS: Record<string, RoutePath> = {
  '/schedule': '/overview',
  '/models': '/assistants',
}

/** 旧「权限配置」页的分区锚点 → 现行独立页面。 */
const LEGACY_USERS_HASH_ROUTES: Record<string, RoutePath> = {
  '#users-roles': '/roles',
  '#users-role-capabilities': '/roles',
  '#users-push': '/roles',
  '#users-people': '/users',
  '#users-access-lists': '/users',
  '#users-bindings': '/users',
  '#users-command-permits': '/users',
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

/** 连旧锚点一起解析：/users 上的旧分区锚点映射到对应独立页面，其余路径与 normalizeRoute 一致。 */
export function resolveRoute(pathname: string, hash?: string): RoutePath {
  const p = cleanPath(pathname)
  if (p === '/users' && hash) {
    const mapped = LEGACY_USERS_HASH_ROUTES[hash]
    if (mapped) return mapped
  }
  return normalizeRoute(p)
}
