import { describe, expect, it } from 'vitest'
import { PAGE_ANCHOR_EVENT, resolveNav } from '@/lib/router'
import { parseMapAnchor } from './anchors'
import { allDomainEntries, allGrowthTopics, allSubcategories } from './links'
import { buildMapSearchEntries } from './search'

/** 顶栏全局搜索里的作战地图条目与页内锚点解析。 */
describe('全局搜索的地图条目', () => {
  const entries = buildMapSearchEntries()

  it('包含 4 个分区、14 个小类、12 个学习主题与全部领域条目', () => {
    expect(entries.filter(entry => entry.kind === 'section')).toHaveLength(4)
    expect(entries.filter(entry => entry.kind === 'work')).toHaveLength(allSubcategories().length)
    expect(entries.filter(entry => entry.kind === 'growth')).toHaveLength(allGrowthTopics().length)
    expect(entries.filter(entry => entry.kind === 'domain')).toHaveLength(allDomainEntries().length)
  })

  it('锚点都是页内登记过的落点且互不重复', () => {
    const hashes = entries.map(entry => entry.hash)
    expect(new Set(hashes).size).toBe(hashes.length)
    for (const hash of hashes) expect(parseMapAnchor(`#${hash}`), hash).not.toBeNull()
  })

  it('匹配文本以锚点开头，保证命令面板里的条目唯一', () => {
    const values = entries.map(entry => entry.value)
    expect(new Set(values).size).toBe(values.length)
    for (const entry of entries) expect(entry.value.startsWith(entry.hash)).toBe(true)
  })

  it('输入原页面名称可以找到全部地图分区', () => {
    expect(entries.filter(entry => entry.kind === 'section' && entry.value.includes('作战地图'))).toHaveLength(4)
  })

  it('按工作项标题、学习要点也能搜到对应条目', () => {
    const work = entries.filter(entry => entry.kind === 'work')
    for (const { sub } of allSubcategories()) {
      const entry = work.find(item => item.hash === sub.id)
      expect(entry?.value).toContain(sub.items[0].title)
    }
    expect(entries.some(entry => entry.kind === 'growth' && entry.value.includes('WarRoom'))).toBe(true)
  })
})

describe('页内锚点解析', () => {
  it('分区、模块、条目各有类型，其余登记过的节点只滚动定位', () => {
    expect(parseMapAnchor('#work')).toEqual({ kind: 'section', id: 'work' })
    expect(parseMapAnchor('#overview')).toEqual({ kind: 'section', id: 'overview' })
    expect(parseMapAnchor('#work-s03')).toEqual({ kind: 'tile', id: 'work-s03' })
    expect(parseMapAnchor('#growth-t7')).toEqual({ kind: 'tile', id: 'growth-t7' })
    expect(parseMapAnchor('#duty-1')).toEqual({ kind: 'tile', id: 'duty-1' })
    expect(parseMapAnchor('#role-duty')).toEqual({ kind: 'module', id: 'role-duty' })
    expect(parseMapAnchor('#work-c2')).toEqual({ kind: 'module', id: 'work-c2' })
    expect(parseMapAnchor('#domain-flow-sales')).toEqual({ kind: 'tile', id: 'domain-flow-sales' })
  })

  it('没有登记的锚点不处理', () => {
    expect(parseMapAnchor('')).toBeNull()
    expect(parseMapAnchor('#')).toBeNull()
    expect(parseMapAnchor('#work-s99')).toBeNull()
    expect(parseMapAnchor('#admin-main')).toBeNull()
  })

  it('路由为带锚点的站内导航提供落点，壳子用事件通知页面', () => {
    const current = { pathname: '/map', search: '', hash: '' }
    // 同页锚点：程序跳转时由壳子自己改写地址。
    expect(resolveNav({ pathname: '/map', search: '', hash: '#work-s03' }, current)).toEqual({ type: 'native' })
    // 跨页带锚点：落点是作战地图的页内分区。
    expect(resolveNav({ pathname: '/map', search: '', hash: '#work-s03' }, { pathname: '/users', search: '', hash: '' }))
      .toEqual({ type: 'push', url: '/map#work-s03', route: '/map', section: 'work-s03' })
    expect(PAGE_ANCHOR_EVENT).toBe('smbot:page-anchor')
  })
})
