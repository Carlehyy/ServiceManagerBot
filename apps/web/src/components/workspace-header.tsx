import type { ReactNode } from 'react'
import { demoPages } from '@/pages/admin/coming-soon/navigation'
import { routeLabel, type RoutePath } from '@/lib/router'
import { isAdminWorkspaceRoute } from '@/lib/nav'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { SidebarTrigger, useSidebar } from '@/components/ui/sidebar'

/**
 * 工作区顶栏：当前页面导航在最左；平台搜索居中，
 * 主题切换因此落在页面的右上角。账户入口不在这里，在侧栏左下角（见 app-sidebar.tsx）。
 */
export function WorkspaceHeader({ route, section, children }: { route: RoutePath; section?: string; children?: ReactNode }) {
  const { open } = useSidebar()
  return <header aria-label="工作区工具栏" className="relative flex h-14 shrink-0 items-center gap-2 border-b bg-card px-3 sm:px-6">
    <SidebarTrigger type="button" size="icon" className={open ? 'md:hidden' : ''} aria-label="打开导航" />
    {/* 窄屏只留页名；页名过长时截断，不把右侧按钮挤出顶栏。 */}
    <Breadcrumb aria-label="面包屑" className="min-w-0 max-w-[calc(50%-4rem)] sm:max-w-[calc(50%-10rem)]">
      <BreadcrumbList className="flex-nowrap gap-2">
        <BreadcrumbItem className="hidden sm:inline-flex">{isAdminWorkspaceRoute(route) ? '管理员工作区' : '平台工作区'}</BreadcrumbItem>
        <BreadcrumbSeparator className="hidden sm:inline-flex">/</BreadcrumbSeparator>
        <BreadcrumbItem className="min-w-0"><BreadcrumbPage className="truncate font-semibold">{(route === '/todo' && demoPages.find(page => page.key === section)?.label) || routeLabel(route)}</BreadcrumbPage></BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
    {children && <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>}
  </header>
}
