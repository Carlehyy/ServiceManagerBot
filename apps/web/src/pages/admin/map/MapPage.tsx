import { useCallback, useEffect, useState } from 'react'
import { PageHead } from '@/components/layout'
import { type MapAnchor, useMapAnchor } from './anchors'
import { DomainSection } from './components/DomainSection'
import { GrowthSection } from './components/GrowthSection'
import { MapBoard } from './components/MapBoard'
import { ResourcesSection } from './components/ResourcesSection'
import { RolePanel } from './components/RolePanel'
import { SectionNav } from './components/SectionNav'
import { SourcesCard } from './components/SourcesCard'
import { WorkSection } from './components/WorkSection'

/** 深链落点高亮的停留时长。 */
const FLASH_MS = 2200

/**
 * 作战地图：服务经理团队的单页面地图。
 * 自上而下是总览（作战总图与岗位说明）、工作地图、领域地图、成长路径、资料索引；
 * 页内锚点可直达任意小类或主题，深链与全局搜索跳转会自动展开并高亮落点。
 */
export default function MapPage() {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const [flash, setFlash] = useState<string | null>(null)

  const reveal = useCallback((anchor: MapAnchor, el: HTMLElement) => {
    if (anchor.kind === 'subcategory' || anchor.kind === 'growth-topic') {
      const id = anchor.id
      setOpen(prev => {
        if (prev.has(id)) return prev
        const next = new Set(prev)
        next.add(id)
        return next
      })
    }
    el.scrollIntoView({ block: 'start' })
    setFlash(anchor.id)
  }, [])

  useMapAnchor(reveal)

  useEffect(() => {
    if (!flash) return
    const timer = window.setTimeout(() => setFlash(null), FLASH_MS)
    return () => window.clearTimeout(timer)
  }, [flash])

  return <div className="flex flex-col gap-8">
    <PageHead title="作战地图" desc="服务经理的岗位、工作与领域知识，一张图看清；可按关键词筛选，也可从顶栏搜索直达。" />
    <SectionNav />
    <MapBoard />
    <RolePanel flash={flash} />
    <WorkSection open={open} setOpen={setOpen} flash={flash} />
    <DomainSection flash={flash} />
    <GrowthSection open={open} setOpen={setOpen} flash={flash} />
    <ResourcesSection flash={flash} />
    <SourcesCard />
  </div>
}
