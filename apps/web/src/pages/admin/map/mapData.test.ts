import { describe, expect, it } from 'vitest'
import { DOMAINS, GROWTH, RESOURCES, ROLE, SOURCES, WORK } from './data'
import type { SourceRef } from './data/types'
import { configuredRows, mapWithCurrentCopy } from './configured'
import { allDomainEntries, allGrowthTopics, allSubcategories, sourceLabel } from './links'

const pad = (n: number) => String(n).padStart(2, '0')

/** 作战地图数据的硬约束：结构、编号、交叉引用、出处与内容边界。 */
describe('作战地图数据', () => {
  it('旧模板副本使用现行名称，保留定制内容、链接和原始发布数据', () => {
    const legacyLabel = 'MetaERP服务经理JD与两次汇报材料'
    const legacySummary = '服务经理统筹目标、进展与问题闭环，产品 SRE Leader 与产品团队负责可用性措施的实际落地和技术执行。'
    const map = [{ id: 'growth', label: '成员学习', modules: [{
      id: 'growth-s1', label: '一、服务经理职责', note: '团队补充',
      tiles: [
        { id: 'growth-t1', label: legacyLabel, description: '管理员补充的说明', links: [{ label: '资料', url: '/knowledge' }], keepDetails: true },
        { id: 'boundary-2', label: '已编辑的标题', description: legacySummary, links: [], keepDetails: false },
        { id: 'custom-topic', label: legacyLabel, description: legacySummary, links: [], keepDetails: false },
      ],
    }] }]
    const saved = structuredClone(map)
    const view = mapWithCurrentCopy(map)
    const module = view[0]!.modules[0]!
    expect(module.label).toBe('一、岗位职责')
    expect(module.tiles[0]).toEqual({ ...saved[0]!.modules[0]!.tiles[0]!, label: 'MetaERP 岗位说明与两次汇报材料' })
    expect(module.tiles[1]).toEqual({ ...saved[0]!.modules[0]!.tiles[1]!, description: legacySummary.replace('服务经理', '业务负责人') })
    expect(module.tiles[2]).toEqual(saved[0]!.modules[0]!.tiles[2])
    expect(configuredRows(map)[0]!.lines[0]![0]!.tiles[0]!.detail?.path).toBe('成员学习 › 一、岗位职责')
    expect(map).toEqual(saved)
  })
  it('工作地图是 5 大类、14 小类、64 项，各大类项数为 18/20/6/12/8', () => {
    expect(WORK.map(category => category.id)).toEqual([1, 2, 3, 4, 5].map(i => `work-c${i}`))
    expect(allSubcategories()).toHaveLength(14)
    expect(WORK.map(category => category.subcategories.reduce((sum, sub) => sum + sub.items.length, 0))).toEqual([18, 20, 6, 12, 8])
  })

  it('小类编号连续，id 按序号生成', () => {
    expect(allSubcategories().map(({ sub }) => sub.index)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1))
    expect(allSubcategories().map(({ sub }) => sub.id)).toEqual(Array.from({ length: 14 }, (_, i) => `work-s${pad(i + 1)}`))
  })

  it('成长路径是 4 阶段 12 个学习主题，讲次与主题序号一致', () => {
    expect(GROWTH.map(stage => stage.id)).toEqual([1, 2, 3, 4].map(i => `growth-s${i}`))
    const topics = allGrowthTopics()
    expect(topics).toHaveLength(12)
    expect(topics.map(({ topic }) => topic.id)).toEqual(Array.from({ length: 12 }, (_, i) => `growth-t${i + 1}`))
  })

  it('所有 id 全局唯一', () => {
    const ids = [
      ...WORK.flatMap(category => [category.id, ...category.subcategories.map(sub => sub.id)]),
      ...ROLE.duties.map(duty => duty.id),
      ...ROLE.boundaries.map(boundary => boundary.id),
      ...GROWTH.flatMap(stage => [stage.id, ...stage.topics.map(topic => topic.id)]),
      ...DOMAINS.flatMap(domain => [domain.id, ...(['flows', 'products', 'moments', 'themes'] as const).flatMap(kind => domain[kind].map(entry => entry.id))]),
      ...RESOURCES.flatMap(group => [group.id, ...group.entries.map(entry => entry.id)]),
    ]
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('交叉引用都能解析到真实条目', () => {
    const subIds = new Set(allSubcategories().map(({ sub }) => sub.id))
    const entryIds = new Set(allDomainEntries().map(({ entry }) => entry.id))
    const holders = [
      ...allGrowthTopics().map(({ topic }) => topic),
      ...allDomainEntries().map(({ entry }) => entry),
      ...RESOURCES.flatMap(group => group.entries),
    ]
    for (const holder of holders) {
      for (const id of holder.workRefs) expect(subIds.has(id), `${holder.id} 引用了不存在的工作小类 ${id}`).toBe(true)
    }
    for (const { topic } of allGrowthTopics()) {
      for (const id of topic.domainRefs) expect(entryIds.has(id), `${topic.id} 引用了不存在的领域条目 ${id}`).toBe(true)
    }
  })

  it('每条内容都带出处，且出处都登记在资料表里', () => {
    const docs = new Set(SOURCES.map(doc => doc.id))
    const refs: SourceRef[] = [
      ...ROLE.sources,
      ...ROLE.duties.flatMap(duty => duty.sources),
      ...ROLE.boundaries.flatMap(boundary => boundary.sources),
      ...ROLE.partners.flatMap(partner => partner.sources),
      ...allSubcategories().flatMap(({ sub }) => sub.sources),
      ...allGrowthTopics().flatMap(({ topic }) => topic.sources),
      ...allDomainEntries().flatMap(({ entry }) => entry.sources),
    ]
    expect(refs.length).toBeGreaterThan(60)
    for (const ref of refs) {
      expect(docs.has(ref.doc), `未登记的出处 ${ref.doc}`).toBe(true)
      expect(ref.loc.length, '出处定位不能为空').toBeGreaterThan(0)
    }
    // 工作地图里每个小类都有出处，岗位说明里每条职责与边界都有出处。
    for (const { sub } of allSubcategories()) expect(sub.sources.length).toBeGreaterThan(0)
    for (const duty of ROLE.duties) expect(duty.sources.length).toBeGreaterThan(0)
    for (const boundary of ROLE.boundaries) expect(boundary.sources.length).toBeGreaterThan(0)
  })

  it('出处标签把页码标记转成可读说法', () => {
    expect(sourceLabel({ doc: 'ppt-duty-v13', loc: 'A23—A24' })).toBe('职责汇报 V1.3 第 23—24 页')
    expect(sourceLabel({ doc: 'ppt-org-v13', loc: 'B6、B8—B9' })).toBe('组织运作 V1.3 第 6、8—9 页')
    expect(sourceLabel({ doc: 'checklist-v2', loc: '大类五 · 连接与协同' })).toBe('工作 Checklist v2.0 · 大类五 · 连接与协同')
    // 定位里已经带了资料名时不重复前缀。
    expect(sourceLabel({ doc: 'plan-metaerp', loc: '培养计划 · 第4讲' })).toBe('培养计划 · 第4讲')
  })

  it('不出现工号、手机号、个人称谓与课程日期', () => {
    const text = JSON.stringify({ WORK, ROLE, GROWTH, DOMAINS, RESOURCES, SOURCES })
    expect(text).not.toMatch(/[a-zA-Z]\d{7}/)
    expect(text).not.toMatch(/\b1[3-9]\d{9}\b/)
    expect(text).not.toMatch(/祝总|导师|师傅|我的老师/)
    // 日期有三种写法都要拦：2026-12-16、2026年12月、文件名里的 20261216；年份简称（26年）同样不进数据。
    expect(text).not.toMatch(/20\d\d\s*[-/.年]\s*\d{1,2}/)
    expect(text).not.toMatch(/(?<!\d)20\d{2}(?:0[1-9]|1[0-2])[0-3]\d(?!\d)/)
    expect(text).not.toMatch(/\d{2}年/)
  })

  it('文本没有首尾空白，没有换行符', () => {
    const texts: string[] = []
    const walk = (value: unknown) => {
      if (typeof value === 'string') texts.push(value)
      else if (Array.isArray(value)) value.forEach(walk)
      else if (value && typeof value === 'object') Object.values(value).forEach(walk)
    }
    walk({ WORK, ROLE, GROWTH, DOMAINS, RESOURCES, SOURCES })
    expect(texts.length).toBeGreaterThan(500)
    for (const text of texts) expect(text, JSON.stringify(text)).toBe(text.trim())
  })

  it('领域地图每条泳道都有内容，岗位说明的定位、使命与协作方齐全', () => {
    for (const domain of DOMAINS) {
      for (const kind of ['flows', 'products', 'moments', 'themes'] as const) {
        expect(domain[kind].length, `${domain.name} 的 ${kind} 为空`).toBeGreaterThan(0)
        for (const entry of domain[kind]) expect(entry.points.length).toBeGreaterThan(0)
      }
    }
    expect(ROLE.positioning.length).toBeGreaterThan(0)
    expect(ROLE.mission).toHaveLength(3)
    expect(ROLE.duties).toHaveLength(5)
    expect(ROLE.partners.length).toBeGreaterThan(0)
  })
})
