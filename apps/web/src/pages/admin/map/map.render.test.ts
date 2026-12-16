import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { parseMapAnchor } from './anchors'
import { DetailBody } from './components/DetailDialog'
import { allSubcategories } from './links'
import MapPage from './MapPage'
import { allTiles, tileById } from './tiles'

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const detailOf = (id: string) => {
  const tile = tileById(id)
  if (!tile) throw new Error(`缺少条目 ${id}`)
  return renderToStaticMarkup(createElement(DetailBody, { tile, onJump: () => {} }))
}

const ROWS = { overview: '岗位使命', work: '工作地图', domain: '领域地图', growth: '成长路径', resources: '资料索引', sources: '资料来源' }

/** 作战地图单页的静态渲染回归：分区顺序、落点、链接去向与详情内容在 node 环境即可锁定。 */
describe('作战地图单页（静态渲染）', () => {
  const out = renderToStaticMarkup(createElement(MapPage))

  it('页面标题是作战地图，默认不打开详情', () => {
    expect(out).toContain('>作战地图</h1>')
    expect(out).not.toContain('data-slot="dialog-content"')
  })

  it('六个分区按岗位使命、工作、领域、成长、资料、来源的顺序出现，各带竖排标题', () => {
    let last = -1
    for (const [id, label] of Object.entries(ROWS)) {
      const at = out.indexOf(`<section id="${id}" aria-labelledby="${id}-title"`)
      expect(at, id).toBeGreaterThan(last)
      last = at
      expect(out).toContain(`id="${id}-title"`)
      expect(out).toContain(`>${label}</h2>`)
    }
  })

  it('页内 id 互不重复，地址栏锚点才能唯一定位', () => {
    const ids = Array.from(out.matchAll(/ id="([^"]+)"/g), match => match[1])
    expect(ids.length).toBeGreaterThan(100)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('工作地图有 14 个小类条目，点击打开详情', () => {
    for (let i = 1; i <= 14; i++) {
      const id = `work-s${String(i).padStart(2, '0')}`
      expect(out, id).toMatch(new RegExp(`<button[^>]*id="${id}"`))
      expect(out, id).toContain('aria-haspopup="dialog"')
    }
  })

  it('每个条目都是页内落点，深链按条目解析', () => {
    expect(allTiles().length).toBeGreaterThan(80)
    for (const tile of allTiles()) {
      expect(out, tile.id).toMatch(new RegExp(`<(button|a)[^>]*id="${tile.id}"`))
      expect(parseMapAnchor(`#${tile.id}`), tile.id).toEqual({ kind: 'tile', id: tile.id })
    }
  })

  it('外部链接一律在新窗口打开', () => {
    const external = Array.from(out.matchAll(/<a [^>]*href="https?:[^"]*"[^>]*>/g), match => match[0])
    expect(external.length).toBeGreaterThan(5)
    for (const tag of external) {
      expect(tag).toContain('target="_blank"')
      expect(tag).toContain('rel="noopener noreferrer"')
    }
  })

  it('没有地址的条目置灰显示，不渲染成链接', () => {
    const pending = allTiles().filter(tile => tile.pending)
    expect(pending.length).toBeGreaterThan(5)
    for (const tile of pending) {
      expect(tile.href, tile.id).toBeUndefined()
      expect(out, tile.id).toMatch(new RegExp(`<button[^>]*id="${tile.id}"`))
    }
  })
})

describe('条目详情', () => {
  it('每个小类的详情渲染全部 64 项工作', () => {
    let count = 0
    for (const { sub } of allSubcategories()) {
      const html = detailOf(sub.id)
      for (const item of sub.items) {
        expect(html, `${sub.id} 缺少工作项 ${item.title}`).toContain(escapeHtml(item.title))
        count += 1
      }
      // 工作内容排在最前，出处收在最后。
      expect(html.indexOf('工作内容')).toBeLessThan(html.indexOf('相关内容') === -1 ? Infinity : html.indexOf('相关内容'))
    }
    expect(count).toBe(64)
  })

  it('详情里的相关内容是页内跳转按钮，不产生会整页跳转的链接', () => {
    const html = detailOf('work-s01')
    expect(html).toContain('相关内容')
    expect(html).toContain('<button')
    expect(html).not.toContain('href="#')
  })

  it('带地址的资料在详情里提供新窗口打开的入口', () => {
    const linked = allTiles().find(tile => tile.ref.kind === 'resource' && tile.href)
    expect(linked).toBeDefined()
    const html = detailOf(linked!.id)
    expect(html).toContain(`href="${linked!.href}"`)
    expect(html).toContain('target="_blank"')
  })

  it('材料未定论与尚未核实的内容分别标出口径', () => {
    const every = allTiles().map(tile => detailOf(tile.id)).join('')
    expect(every).toContain('口径待确认')
    expect(every).toContain('待补充')
  })

  it('资料来源的详情解释两种口径标记，版本号只在标题区', () => {
    const html = detailOf('source-checklist-v2')
    expect(html).toContain('两种标记的含义')
    expect(html).not.toContain('v2.0')
  })
})
