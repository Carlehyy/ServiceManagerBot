import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TodoPage } from './pages'
import { demoPages } from './navigation'
import { parseHashTab } from '@/hooks/use-hash-tabs'
import { sectionsOf } from '@/lib/nav'

describe('待办演示', () => {
  it('默认视图明确标记数据来源，保留已有分区并展示可勾选的待办', () => {
    const html = renderToStaticMarkup(createElement(TodoPage))
    expect(html).toContain('演示数据')
    for (const section of sectionsOf('/todo')) expect(html).toContain(section.label)
    expect(html).toContain('aria-label="复核支付网关限流参数"')
    expect(html).not.toContain('新功能尚未开放')
  })
  it('演示分区与原有待办深链不冲突', () => {
    const ids = [...sectionsOf('/todo').map((s) => s.id), ...demoPages.map((p) => p.key)]
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(parseHashTab('#' + id, ids, 'projects')).toBe(id)
    expect(parseHashTab('#unknown', ids, 'projects')).toBe('projects')
  })
})
