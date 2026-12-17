import type { MapRow, MapTile } from './tiles'

function termsOf(query: string): string[] {
  return Array.from(new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean)))
}

function matches(text: string, terms: string[]): boolean {
  const haystack = text.toLowerCase()
  return terms.every(term => haystack.includes(term))
}

/**
 * 按关键词筛选地图条目：空格分词，所有词都出现在条目的标题或内容里才算命中。
 * 返回命中的条目 id，供搜索浮层整理分组结果。
 */
export function filterTiles(query: string, tiles: readonly MapTile[]): Set<string> {
  const terms = termsOf(query)
  if (terms.length === 0) return new Set()
  const hits = new Set<string>()
  for (const tile of tiles) {
    if (matches(tile.text, terms)) hits.add(tile.id)
  }
  return hits
}

const rowTiles = (row: MapRow): MapTile[] => row.lines.flat().flatMap(module => module.tiles)

/**
 * 搜索浮层的结果：空关键词列出全部条目，有关键词时只保留命中项。
 * 分区和条目都沿用地图原有顺序，没有命中条目的分区不出现在结果里。
 */
export function groupHits(query: string, rows: readonly MapRow[]): Array<{ row: MapRow; tiles: MapTile[] }> {
  const hits = query.trim() === '' ? null : filterTiles(query, rows.flatMap(rowTiles))
  return rows.flatMap(row => {
    const tiles = rowTiles(row).filter(tile => hits === null || hits.has(tile.id))
    return tiles.length > 0 ? [{ row, tiles }] : []
  })
}
