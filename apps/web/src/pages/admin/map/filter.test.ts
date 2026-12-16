import { describe, expect, it } from 'vitest'
import { filterWork, splitByTerms, type WorkFilterHit } from './filter'

const textOf = (hit: WorkFilterHit) => {
  const { sub } = hit.ref
  return [sub.title, sub.summary, ...sub.practices, ...sub.items.flatMap(item => [item.title, item.detail])].join(' ')
}

/** 工作地图的关键词筛选与高亮切分。 */
describe('工作地图筛选', () => {
  it('空查询不筛选', () => {
    expect(filterWork('')).toEqual([])
    expect(filterWork('   ')).toEqual([])
  })

  it('按工作项命中时，返回命中的工作项标题', () => {
    const hit = filterWork('账号纳管').find(item => item.ref.sub.id === 'work-s02')
    expect(hit).toBeDefined()
    expect(hit?.items.has('账号纳管&问题整改')).toBe(true)
    expect(hit?.items.size ?? 99).toBeLessThan(7)
  })

  it('小类自身（标题、概述、优秀实践）命中时展示全部工作项', () => {
    const hit = filterWork('T级').find(item => item.ref.sub.id === 'work-s01')
    expect(hit).toBeDefined()
    expect(hit?.items.size).toBe(0)
  })

  it('空格分词，所有词都命中才算', () => {
    const hits = filterWork('准入 集中作业')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.some(hit => hit.ref.sub.id === 'work-s02')).toBe(true)
    for (const hit of hits) {
      expect(textOf(hit)).toContain('准入')
      expect(textOf(hit)).toContain('集中作业')
    }
    // 两个词分别只出现在不同工作项里时，小类仍算命中，工作项全部照常展示。
    const spread = filterWork('账号纳管 集中作业').find(hit => hit.ref.sub.id === 'work-s02')
    expect(spread).toBeDefined()
    expect(spread?.items.size).toBe(0)
  })

  it('没有命中返回空数组', () => {
    expect(filterWork('不存在的词xyzq')).toEqual([])
  })
})

describe('高亮切分', () => {
  it('长词优先，避免短词抢了长词的开头', () => {
    expect(splitByTerms('集中作业推行', '作业 集中作业')).toEqual([
      { text: '集中作业', hit: true },
      { text: '推行', hit: false },
    ])
  })

  it('切分后拼回原文，命中片段确实包含关键词', () => {
    const text = '围绕账务月结、半年结与年结开展保障，ITGC 与 SRE 协同。'
    const query = '月结 itgc sre'
    const parts = splitByTerms(text, query)
    expect(parts.map(part => part.text).join('')).toBe(text)
    expect(parts.filter(part => part.hit).map(part => part.text.toLowerCase())).toEqual(['月结', 'itgc', 'sre'])
  })

  it('关键词里的正则符号按字面匹配', () => {
    expect(splitByTerms('a.b axb', 'a.b')).toEqual([
      { text: 'a.b', hit: true },
      { text: ' axb', hit: false },
    ])
  })

  it('空查询整段返回', () => {
    expect(splitByTerms('任意文本', '  ')).toEqual([{ text: '任意文本', hit: false }])
  })
})
