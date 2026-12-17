import { describe, expect, it } from 'vitest'
import { filterTiles, groupHits } from './filter'
import { allTiles, MAP_ROWS, tileById } from './tiles'

const ids = (query: string) => filterTiles(query, allTiles())

/** 作战地图的关键词筛选与搜索浮层分组。 */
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

  it('岗位、工作、领域、成长各分区的条目都能筛到', () => {
    expect(ids('职责').size).toBeGreaterThan(0)
    expect([...ids('职责')].some(id => id.startsWith('duty-') || id.startsWith('boundary-'))).toBe(true)
    expect(ids('销售业务').has('domain-flow-sales')).toBe(true)
    expect([...ids('WarRoom')].some(id => id.startsWith('growth-t'))).toBe(true)
    expect(ids('演练').size).toBeGreaterThan(0)
  })

  it('没有命中返回空集合', () => {
    expect(ids('不存在的词xyzq')).toEqual(new Set())
  })
})

describe('搜索浮层分组', () => {
  it('空关键词按地图顺序列出四个分区的全部 66 个条目', () => {
    const groups = groupHits('', MAP_ROWS)
    expect(groups.map(group => group.row.id)).toEqual(MAP_ROWS.map(row => row.id))
    expect(groups.flatMap(group => group.tiles)).toHaveLength(66)
    expect(groups.flatMap(group => group.tiles).map(tile => tile.id)).toEqual(allTiles().map(tile => tile.id))
  })

  it('关键词只保留命中条目，没有命中的分区不出现', () => {
    const hits = ids('账号纳管')
    const groups = groupHits('账号纳管', MAP_ROWS)
    const expectedRows = MAP_ROWS.filter(row => row.lines.flat().some(module => module.tiles.some(tile => hits.has(tile.id))))
    expect(groups.length).toBeLessThan(MAP_ROWS.length)
    expect(groups.map(group => group.row.id)).toEqual(expectedRows.map(row => row.id))
    expect(groups.flatMap(group => group.tiles).map(tile => tile.id))
      .toEqual(allTiles().filter(tile => hits.has(tile.id)).map(tile => tile.id))
    for (const group of groups) {
      expect(group.tiles.length).toBeGreaterThan(0)
      expect(group.tiles.every(tile => hits.has(tile.id))).toBe(true)
    }
  })

  it('无意义关键词得到空数组', () => {
    expect(groupHits('不存在的词xyzq', MAP_ROWS)).toEqual([])
  })
})
