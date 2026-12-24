import { MAP_ROWS, type MapRow } from './tiles'

/** 页内可定位的落点：分区行、模块，或点开有详情的条目。 */
export type MapAnchor = { kind: 'section' | 'module' | 'tile'; id: string }

export function parseMapAnchor(hash: string, rows: readonly MapRow[] = MAP_ROWS): MapAnchor | null {
  const id = hash.replace(/^#/, '')
  if (!id) return null
  for (const row of rows) {
    if (row.id === id) return { kind: 'section', id }
    for (const module of row.lines.flat()) {
      if (module.id === id) return { kind: 'module', id }
      if (module.tiles.some(tile => tile.id === id)) return { kind: 'tile', id }
    }
  }
  return null
}
