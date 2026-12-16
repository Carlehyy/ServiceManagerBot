import {
  BookOpen,
  Bot,
  Cpu,
  ListTodo,
  Map as MapIcon,
  Megaphone,
  MessagesSquare,
  Plug,
  Route as RouteIcon,
  Send,
  UsersRound,
  type LucideIcon,
} from 'lucide-react'
import type { RoutePath } from '@/lib/router'

/** 页内分区：侧栏二级菜单的落点，id 同时是页面内对应区块的锚点。 */
export interface PageSection {
  id: string
  label: string
}

/** 带分区的页面及其分区（顺序即侧栏二级菜单顺序）。未列出的页面没有二级菜单。 */
export const PAGE_SECTIONS: Partial<Record<RoutePath, readonly PageSection[]>> = {
  '/digital-employee': [
    { id: 'schedule', label: '定时任务' },
    { id: 'materials', label: '资料空间' },
  ],
  '/todo': [
    { id: 'projects', label: '项目清单' },
    { id: 'calendar', label: '日历展示' },
  ],
  '/community': [
    { id: 'hot-topics', label: '热点话题速览' },
    { id: 'best-practices', label: '优秀实践分享' },
    { id: 'feedback', label: '优化意见反馈' },
  ],
}

const NO_SECTIONS: readonly PageSection[] = []

/** 某页面的分区列表；没有分区的页面返回稳定的空数组。 */
export function sectionsOf(path: RoutePath): readonly PageSection[] {
  return PAGE_SECTIONS[path] ?? NO_SECTIONS
}

export const ROUTE_ICONS: Record<RoutePath, LucideIcon> = {
  '/map': MapIcon,
  '/digital-employee': Cpu,
  '/todo': ListTodo,
  '/community': Megaphone,
  '/knowledge': BookOpen,
  '/users': RouteIcon,
  '/assistants': Bot,
  '/integrations': Plug,
  '/sessions': MessagesSquare,
  '/push': Send,
  '/admin/users': UsersRound,
}

export interface NavGroup {
  label: string
  paths: RoutePath[]
}

/** 平台工作区侧栏分组与页面顺序，保持原有入口与 Ctrl+K 页面范围。 */
export const NAV_GROUPS: NavGroup[] = [
  { label: '服务', paths: ['/map', '/digital-employee', '/todo'] },
  { label: '共享', paths: ['/community'] },
  { label: '知识治理', paths: ['/knowledge'] },
  { label: '配置', paths: ['/users', '/assistants', '/integrations'] },
]

/** 管理员工作区只维护平台登录账号，与消息路由的人员名单互不混用。 */
export const USER_MANAGEMENT_NAV_GROUPS: NavGroup[] = [
  { label: '账号管理', paths: ['/admin/users'] },
]

/** 不在侧栏、只经全局搜索「更多页面」进入的页面。 */
export const HIDDEN_ROUTES: readonly RoutePath[] = ['/sessions', '/push']
export const MORE_GROUP_LABEL = '更多页面'
