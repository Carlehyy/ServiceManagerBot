import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { parseMapAnchor } from './anchors'
import { WorkSection } from './components/WorkSection'
import { allSubcategories } from './links'
import MapPage from './MapPage'

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 作战地图单页的静态渲染回归：分区顺序、落点、链接去向与展开后的内容在 node 环境即可锁定。 */
describe('作战地图单页（静态渲染）', () => {
  const out = renderToStaticMarkup(createElement(MapPage))

  it('页面标题是作战地图，默认收起所有小类与主题', () => {
    expect(out).toContain('>作战地图</h1>')
    expect(out).not.toContain('data-state="open"')
  })

  it('五个分区按总览、工作、领域、成长、资料的顺序出现，各带标题关联', () => {
    let last = -1
    for (const id of ['overview', 'work', 'domain', 'growth', 'resources']) {
      const at = out.indexOf(`<section id="${id}" aria-labelledby="${id}-title"`)
      expect(at, id).toBeGreaterThan(last)
      last = at
      expect(out).toContain(`id="${id}-title"`)
    }
  })

  it('页顶分区导航列出五个分区，不依赖侧栏二级菜单', () => {
    expect(out).toContain('aria-label="作战地图分区"')
    for (const label of ['总览', '工作地图', '领域地图', '成长路径', '资料索引']) {
      expect(out).toContain(`>${label}</a>`)
    }
  })

  it('工作地图有 14 个小类落点，作战总图里每个小类都能点过去', () => {
    for (let i = 1; i <= 14; i++) {
      const id = `work-s${String(i).padStart(2, '0')}`
      expect(out, id).toMatch(new RegExp(`<div[^>]*id="${id}"`))
      expect(out, id).toContain(`href="#${id}"`)
    }
  })

  it('页内链接都指向本页登记过的落点', () => {
    const hrefs = Array.from(out.matchAll(/href="#([^"]+)"/g), match => match[1])
    expect(hrefs.length).toBeGreaterThan(40)
    for (const hash of hrefs) expect(parseMapAnchor(`#${hash}`), hash).not.toBeNull()
  })

  it('外部链接一律在新窗口打开', () => {
    const external = Array.from(out.matchAll(/<a [^>]*href="https?:[^"]*"[^>]*>/g), match => match[0])
    expect(external.length).toBeGreaterThan(5)
    for (const tag of external) {
      expect(tag).toContain('target="_blank"')
      expect(tag).toContain('rel="noopener noreferrer"')
    }
  })

  it('材料未定论与尚未核实的内容分别标出口径', () => {
    expect(out).toContain('口径待确认')
    expect(out).toContain('待补充')
    expect(out).toContain('出处与口径')
  })

  it('展开小类后渲染全部 64 项工作', () => {
    const open = new Set(allSubcategories().map(({ sub }) => sub.id))
    const expanded = renderToStaticMarkup(createElement(WorkSection, { open, setOpen: () => {}, flash: null }))
    let count = 0
    for (const { sub } of allSubcategories()) {
      for (const item of sub.items) {
        expect(expanded, `${sub.id} 缺少工作项 ${item.title}`).toContain(escapeHtml(item.title))
        count += 1
      }
    }
    expect(count).toBe(64)
    // 每个小类的折叠根、触发器、内容各带一个 open 状态。
    expect(expanded.match(/data-state="open"/g)).toHaveLength(42)
  })
})
