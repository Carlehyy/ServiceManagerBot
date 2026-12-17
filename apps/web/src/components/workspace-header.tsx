import type { ReactNode } from 'react'
import { routeLabel, type RoutePath } from '@/lib/router'
import { isAdminWorkspaceRoute } from '@/lib/nav'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { SidebarTrigger } from '@/components/ui/sidebar'

/**
 * 工作区顶栏：当前页面导航在最左；右侧由调用方从左到右放入搜索（仅平台工作区）与主题切换，
 * 主题切换因此落在页面的右上角。账户入口不在这里，在侧栏左下角（见 app-sidebar.tsx）。
 */
export function WorkspaceHeader({ route, children }: { route: RoutePath; children?: ReactNode }) {
  return <header aria-label="工作区工具栏" className="flex h-16 shrink-0 items-center gap-2 border-b bg-card px-3 sm:px-6">
    {/* 窄屏下与右侧的搜索、主题按钮同排：安装版触发器默认 28px，这里提到与默认按钮相同的 32px；侧栏从 md 起固定展开，所以按钮到 md 就隐藏。 */}
    <SidebarTrigger type="button" size="icon" className="md:hidden" aria-label="打开导航" />
    {/* 窄屏只留页名；页名过长时截断，不把右侧按钮挤出顶栏。 */}
    <Breadcrumb aria-label="面包屑" className="min-w-0">
      <BreadcrumbList className="flex-nowrap gap-2">
        <BreadcrumbItem className="hidden sm:inline-flex">{isAdminWorkspaceRoute(route) ? '管理员工作区' : '平台工作区'}</BreadcrumbItem>
        <BreadcrumbSeparator className="hidden sm:inline-flex">/</BreadcrumbSeparator>
        <BreadcrumbItem className="min-w-0"><BreadcrumbPage className="truncate font-medium">{routeLabel(route)}</BreadcrumbPage></BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
    {children && <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>}
  </header>
}
