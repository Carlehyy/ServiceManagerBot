/**
 * 管理后台最小 history 路由（00 壳子专用，勿在业务页面扩展）。
 *
 * 说明：本仓库未引入 react-router。内网镜像下新增依赖会写入主仓库 node_modules
 * （worktree 通过 junction 复用主仓库依赖），因此按任务书约定自研此最小路由：
 * 仅支持 7 个一级路径 + history pushState/popstate，刷新与深链均由静态站
 * SPA fallback（apps/smbot/src/http/server.ts 的 setNotFoundHandler）保证。
 */

/** 权限配置页面的分区锚点。两个正式分区：角色配置（roles）、用户配置（people）；其余为旧五分区锚点，保留用于旧书签映射。 */
export const ADMIN_PERMISSION_HASHES = {
  roles: '#users-roles',
  people: '#users-people',
  accessLists: '#users-access-lists',
  roleCapabilities: '#users-role-capabilities',
  push: '#users-push',
  bindings: '#users-bindings',
} as const

export const ADMIN_PERMISSION_LINKS = {
  roles: `/users${ADMIN_PERMISSION_HASHES.roles}`,
  people: `/users${ADMIN_PERMISSION_HASHES.people}`,
  accessLists: `/users${ADMIN_PERMISSION_HASHES.accessLists}`,
  roleCapabilities: `/users${ADMIN_PERMISSION_HASHES.roleCapabilities}`,
  push: `/users${ADMIN_PERMISSION_HASHES.push}`,
  bindings: `/users${ADMIN_PERMISSION_HASHES.bindings}`,
} as const

/** 7 个核心 Tab 的路由 path（顺序 = 顶部导航顺序，勿改） */
export const ADMIN_TABS = [
  ['/overview', '运行总览'],
  ['/schedule', '定时任务'],
  ['/knowledge', '知识治理'],
  ['/users', '权限配置'],
  ['/sessions', '会话记录'],
  ['/models', '模型配置'],
  ['/system', '系统配置'],
] as const

export type RoutePath = (typeof ADMIN_TABS)[number][0]

const ROUTE_PATHS = new Set<string>(ADMIN_TABS.map(([p]) => p))
export const DEFAULT_ROUTE: RoutePath = '/overview'

/** 把浏览器 pathname 归一成 7 条路由之一：未知路径（含 / 与尾斜杠）一律落到运行总览 */
export function normalizeRoute(pathname: string): RoutePath {
  const p = (pathname || '/').split('?')[0].replace(/\/+$/, '') || '/'
  return ROUTE_PATHS.has(p) ? (p as RoutePath) : DEFAULT_ROUTE
}
