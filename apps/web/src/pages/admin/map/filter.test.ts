import { describe, expect, it } from 'vitest'
import { filterTiles, splitByTerms } from './filter'
import { allTiles, tileById } from './tiles'

const ids = (query: string) => filterTiles(query, allTiles())

/** 作战地图的关键词筛选与高亮切分。 */
describe('作战地图筛选', () => {
  it('空查询不筛选', () => {
    expect(ids('')).toEqual(new Set())
    expect(ids('   ')).toEqual(new Set())
  })

  it('按工作项命中时，所在的小类条目算命中', () => {
    expect(ids('账号纳管').has('work-s02')).toBe(true)
    expect(ids('T级').has('work-s01')).toBe(true)
  })

  it('空格分词，所有词都命中才算', () => {
    const hits = ids('准入 集中作业')
    expect(hits.size).toBeGreaterThan(0)
    expect(hits.has('work-s02')).toBe(true)
    for (const id of hits) {
      const text = tileById(id)?.text
      expect(text, id).toContain('准入')
      expect(text, id).toContain('集中作业')
    }
  })

  it('岗位、领域、成长、资料各分区的条目都能筛到', () => {
    expect(ids('职责').size).toBeGreaterThan(0)
    expect([...ids('职责')].some(id => id.startsWith('duty-') || id.startsWith('boundary-'))).toBe(true)
    expect(ids('销售业务').has('domain-flow-sales')).toBe(true)
    expect([...ids('WarRoom')].some(id => id.startsWith('growth-t'))).toBe(true)
    expect([...ids('团队空间')].some(id => tileById(id)?.ref.kind === 'resource')).toBe(true)
  })

  it('没有命中返回空集合', () => {
    expect(ids('不存在的词xyzq')).toEqual(new Set())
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
