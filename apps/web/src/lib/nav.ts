import {
  Activity,
  Cat,
  BookOpen,
  Flame,
  FolderOpen,
  Blocks,
  Bot,
  Cpu,
  Boxes,
  Library,
  ListTodo,
  NotebookPen,
  Fingerprint,
  LayoutDashboard,
  Megaphone,
  MessageSquareText,
  MessagesSquare,
  Plug,
  Send,
  UsersRound,
  LogIn,
  Map as MapIcon,
  Waypoints,
  type LucideIcon,
} from 'lucide-react'
import type { RoutePath } from '@/lib/router'

/** 页内分区：侧栏二级菜单的落点，id 同时是页面内对应区块的锚点。 */
export interface PageSection {
  id: string
  label: string
}

/** 带分区的页面及其分区（顺序即侧栏二级菜单顺序）。未列出的页面没有二级菜单。 */
export const PAGE_SECTIONS: Partial<Record<RoutePath, readonly PageSection[]>> = {}

const NO_SECTIONS: readonly PageSection[] = []

/** 某页面的分区列表；没有分区的页面返回稳定的空数组。 */
export function sectionsOf(path: RoutePath): readonly PageSection[] {
  return PAGE_SECTIONS[path] ?? NO_SECTIONS
}

export const ROUTE_ICONS: Record<RoutePath, LucideIcon> = {
  '/map': LayoutDashboard,
  '/digital-employee': Cpu,
  '/todo': ListTodo,
  '/notes': NotebookPen,
  '/user-portrait': Fingerprint,
  '/personal-assistant': Cat,
  '/community': Megaphone,
  '/knowledge': BookOpen,
  '/apps': Blocks,
  '/smart-routing': Waypoints,
  '/assistants': Bot,
  '/models': Boxes,
  '/integrations': Plug,
  '/sessions': MessagesSquare,
  '/push': Send,
  '/admin/users': UsersRound,
  '/admin/feedback': MessageSquareText,
  '/admin/operations': Activity,
  '/admin/knowledge': Library,
  '/admin/team/login': LogIn,
  '/admin/team/map': MapIcon,
  '/admin/team/hot-topics': Flame,
  '/admin/team/practices': BookOpen,
  '/admin/team/materials': FolderOpen,
  '/admin/team/plugins': Plug,
}

export interface NavGroup {
  label: string
  paths: RoutePath[]
}

/** 平台工作区侧栏分组与页面顺序，保持原有入口与 Ctrl+K 页面范围。 */
export const NAV_GROUPS: NavGroup[] = [
  { label: '服务', paths: ['/map', '/digital-employee', '/todo', '/notes'] },
  { label: '共享', paths: ['/community', '/knowledge', '/apps'] },
  { label: '配置', paths: ['/smart-routing', '/assistants', '/models', '/integrations'] },
]

/** 管理员工作区维护平台账号、用户反馈与共享知识库。 */
export const USER_MANAGEMENT_NAV_GROUPS: NavGroup[] = [
  { label: '账号管理', paths: ['/admin/users'] },
  { label: '反馈管理', paths: ['/admin/feedback'] },
  { label: '运行管理', paths: ['/admin/operations'] },
  { label: '知识管理', paths: ['/admin/knowledge'] },
  { label: '团队配置', paths: ['/admin/team/login', '/admin/team/map', '/admin/team/hot-topics', '/admin/team/practices', '/admin/team/materials', '/admin/team/plugins'] },
]

/**
 * 管理员工作区的全部一级路由：侧栏分组、顶栏面包屑与搜索入口都据此判断“当前在管理员工作区”，
 * 新增管理员页面只改 USER_MANAGEMENT_NAV_GROUPS 即可。
 */
export const ADMIN_WORKSPACE_PATHS: readonly RoutePath[] = USER_MANAGEMENT_NAV_GROUPS.flatMap(group => group.paths)

export function isAdminWorkspaceRoute(route: RoutePath): boolean {
  return ADMIN_WORKSPACE_PATHS.includes(route)
}

/** 不在侧栏、只经全局搜索「更多页面」进入的页面。 */
export const HIDDEN_ROUTES: readonly RoutePath[] = ['/sessions', '/push']
export const MORE_GROUP_LABEL = '更多页面'
