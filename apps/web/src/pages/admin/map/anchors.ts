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
