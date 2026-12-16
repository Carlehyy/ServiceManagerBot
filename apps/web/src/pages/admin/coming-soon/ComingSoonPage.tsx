import { useEffect } from 'react'
import { EmptyState, PageHead, SectionHead } from '@/components/layout'
import { ROUTE_ICONS, sectionsOf } from '@/lib/nav'
import { routeLabel, type RoutePath } from '@/lib/router'

/**
 * 建设中模块的占位页：只给页头与「建设中」空态，不承载业务。
 * 带分区的模块（数字员工、待办事项、开放社区）每个分区各占一块，锚点 id 与侧栏二级菜单一致；
 * 进入时按地址栏锚点定位到对应分区。
 */
export function ComingSoonPage({ path }: { path: RoutePath }) {
  const title = routeLabel(path)
  const Icon = ROUTE_ICONS[path]
  const sections = sectionsOf(path)

  useEffect(() => {
    // 页面模块异步加载，书签目标可能在浏览器初次尝试滚动后才挂载。
    const id = window.location.hash.slice(1)
    if (sections.some(item => item.id === id)) document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [sections])

  const empty = (name: string) => <EmptyState
    icon={<Icon />}
    title="新功能尚未开放"
    desc={`${name}正在建设中，上线后将在此提供。`}
  />

  return <div className="flex flex-col gap-6">
    <PageHead title={title} />
    {sections.length === 0 ? empty(title) : <div className="flex flex-col gap-6">
      {sections.map(item => <section key={item.id} id={item.id} aria-labelledby={`${item.id}-title`} className="flex scroll-mt-4 flex-col gap-3">
        <SectionHead id={`${item.id}-title`} title={item.label} />
        {empty(item.label)}
      </section>)}
    </div>}
  </div>
}
