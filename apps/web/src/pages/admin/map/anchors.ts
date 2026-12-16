import { useEffect } from 'react'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { MAP_ROWS } from './tiles'

/** 页内可定位的落点：分区行、模块，或点开有详情的条目。 */
export type MapAnchor =
  | { kind: 'section'; id: string }
  | { kind: 'module'; id: string }
  | { kind: 'tile'; id: string }

const SECTION_IDS = new Set(MAP_ROWS.map(row => row.id))
const MODULE_IDS = new Set(MAP_ROWS.flatMap(row => row.lines.flat().map(module => module.id)))
const TILE_IDS = new Set(MAP_ROWS.flatMap(row => row.lines.flat().flatMap(module => module.tiles.map(tile => tile.id))))

/** 解析地址栏锚点：只认本页登记过的 id，其余交给浏览器原生行为。 */
export function parseMapAnchor(hash: string): MapAnchor | null {
  const id = hash.replace(/^#/, '')
  if (SECTION_IDS.has(id)) return { kind: 'section', id }
  if (MODULE_IDS.has(id)) return { kind: 'module', id }
  if (TILE_IDS.has(id)) return { kind: 'tile', id }
  return null
}

/**
 * 地址栏锚点与全局搜索跳转的落点处理：进入页面、锚点变化、前进后退时，把落点交给调用方滚动、高亮。
 * 锚点为空或不是本页落点时交回 null，调用方据此收起已打开的详情。
 */
export function useMapAnchor(onReveal: (anchor: MapAnchor | null) => void) {
  useEffect(() => {
    const apply = () => onReveal(parseMapAnchor(window.location.hash))
    apply()
    window.addEventListener('hashchange', apply)
    // 经由 pushState 写入的锚点在前进、后退时只触发 popstate，不会触发 hashchange。
    window.addEventListener('popstate', apply)
    window.addEventListener(PAGE_ANCHOR_EVENT, apply)
    return () => {
      window.removeEventListener('hashchange', apply)
      window.removeEventListener('popstate', apply)
      window.removeEventListener(PAGE_ANCHOR_EVENT, apply)
    }
    // onReveal 由调用方用 useCallback 保持稳定，监听只注册一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
