import { useEffect } from 'react'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { GROWTH, RESOURCES, WORK } from './data'
import { MAP_SECTIONS } from './labels'
import { allDomainEntries, allGrowthTopics, allSubcategories } from './links'

/** 页内可定位的落点：分区、工作小类、学习主题需要展开，其余节点只滚动定位。 */
export type MapAnchor =
  | { kind: 'section'; id: string }
  | { kind: 'subcategory'; id: string }
  | { kind: 'growth-topic'; id: string }
  | { kind: 'node'; id: string }

const SECTION_IDS = new Set(MAP_SECTIONS.map(section => section.id))
const SUBCATEGORY_IDS = new Set(allSubcategories().map(({ sub }) => sub.id))
const TOPIC_IDS = new Set(allGrowthTopics().map(({ topic }) => topic.id))
const NODE_IDS = new Set<string>([
  'role',
  'sources',
  ...WORK.map(category => category.id),
  ...GROWTH.map(stage => stage.id),
  ...allDomainEntries().map(({ entry }) => entry.id),
  ...RESOURCES.map(group => group.id),
])

/** 解析地址栏锚点：只认本页登记过的 id，其余交给浏览器原生行为。 */
export function parseMapAnchor(hash: string): MapAnchor | null {
  const id = hash.replace(/^#/, '')
  if (SECTION_IDS.has(id)) return { kind: 'section', id }
  if (SUBCATEGORY_IDS.has(id)) return { kind: 'subcategory', id }
  if (TOPIC_IDS.has(id)) return { kind: 'growth-topic', id }
  if (NODE_IDS.has(id)) return { kind: 'node', id }
  return null
}

/** 地址栏锚点与全局搜索跳转的落点处理：等一帧让页面渲染完，再把目标交给调用方展开、滚动、高亮。 */
export function useMapAnchor(onReveal: (anchor: MapAnchor, el: HTMLElement) => void) {
  useEffect(() => {
    let frame = 0
    const apply = () => {
      const anchor = parseMapAnchor(window.location.hash)
      if (!anchor) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const el = document.getElementById(anchor.id)
        if (el) onReveal(anchor, el)
      })
    }
    apply()
    window.addEventListener('hashchange', apply)
    // 经由 pushState 写入的锚点在前进、后退时只触发 popstate，不会触发 hashchange。
    window.addEventListener('popstate', apply)
    window.addEventListener(PAGE_ANCHOR_EVENT, apply)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('hashchange', apply)
      window.removeEventListener('popstate', apply)
      window.removeEventListener(PAGE_ANCHOR_EVENT, apply)
    }
    // onReveal 由调用方用 useCallback 保持稳定，监听只注册一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
