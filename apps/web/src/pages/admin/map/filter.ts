import { allSubcategories, type SubcategoryRef } from './links'

export interface WorkFilterHit {
  ref: SubcategoryRef
  /** 命中的工作项标题；小类自身命中但没有工作项命中时为空，表示全部展示。 */
  items: Set<string>
}

function termsOf(query: string): string[] {
  return Array.from(new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean)))
}

function matches(text: string, terms: string[]): boolean {
  const haystack = text.toLowerCase()
  return terms.every(term => haystack.includes(term))
}

/**
 * 按关键词筛工作地图：空格分词，所有词都出现在小类的标题、概述、优秀实践或工作项里才算命中。
 * 命中的工作项标题单独返回，用来给没命中的工作项变淡。
 */
export function filterWork(query: string): WorkFilterHit[] {
  const terms = termsOf(query)
  if (terms.length === 0) return []
  const hits: WorkFilterHit[] = []
  for (const ref of allSubcategories()) {
    const own = [ref.sub.title, ref.sub.summary, ...ref.sub.practices]
    const items = ref.sub.items.flatMap(item => [item.title, item.detail])
    if (!matches([...own, ...items].join('\n'), terms)) continue
    const matched = new Set(ref.sub.items.filter(item => matches(`${item.title} ${item.detail}`, terms)).map(item => item.title))
    // 小类自身命中，或关键词分散在多个工作项里时，全部工作项照常展示。
    const whole = own.some(text => matches(text, terms)) || matched.size === 0
    hits.push({ ref, items: whole ? new Set<string>() : matched })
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
