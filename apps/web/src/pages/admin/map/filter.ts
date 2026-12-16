import type { MapTile } from './tiles'

function termsOf(query: string): string[] {
  return Array.from(new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean)))
}

function matches(text: string, terms: string[]): boolean {
  const haystack = text.toLowerCase()
  return terms.every(term => haystack.includes(term))
}

/**
 * 按关键词筛选地图条目：空格分词，所有词都出现在条目的标题或内容里才算命中。
 * 返回命中的条目 id；页面据此把没命中的条目变淡，布局保持不动。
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

export interface TextSegment {
  text: string
  hit: boolean
}

/** 把文本按命中的词切成片段，供页面高亮；长词优先，避免「演练」抢了「演练体系」。 */
export function splitByTerms(text: string, query: string): TextSegment[] {
  const terms = termsOf(query).sort((a, b) => b.length - a.length)
  if (terms.length === 0) return [{ text, hit: false }]
  const pattern = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  const wanted = new Set(terms)
  return text
    .split(pattern)
    .filter(part => part !== '')
    .map(part => ({ text: part, hit: wanted.has(part.toLowerCase()) }))
}
