import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RESOURCES } from './data'
import { parseMapAnchor } from './anchors'
import { DetailBody } from './components/DetailDialog'
import { MapRows } from './components/MapRows'
import { allSubcategories, resourceHref } from './links'
import { Dialog } from '@/components/ui/dialog'
import MapPage from './MapPage'
import { allTiles, MAP_ROWS, moduleBasis, tileById, tileFlex, tileTextWidth } from './tiles'

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 全部资料，连同所在分组：资料的去向由条目地址或分组地址决定。 */
const REFS = RESOURCES.flatMap(group => group.entries.map(entry => ({ group, entry })))

const detailOf = (id: string) => {
  const tile = tileById(id)
  if (!tile) throw new Error(`缺少条目 ${id}`)
  return renderToStaticMarkup(createElement(DetailBody, { tile, onJump: () => {} }))
}

/** 详情里的外部链接：去向与去掉标签后的文字（静态渲染里的 &amp; 还原成 &）。 */
const anchorsOf = (html: string) =>
  Array.from(html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs), match => ({ href: match[1]!.replace(/&amp;/g, '&'), text: match[2]!.replace(/<[^>]+>/g, ''), tag: match[0] }))

const ROWS = { overview: '岗位使命', work: '工作地图', domain: '领域地图', growth: '成长路径' }

/** 作战地图弹窗的静态渲染回归：分区顺序、落点、链接去向与详情内容在 node 环境即可锁定。 */
describe('作战地图弹窗（静态渲染）', () => {
  const out = renderToStaticMarkup(createElement(Dialog, null, createElement(MapPage, { anchor: null, onTarget: () => {} })))

  it('页面标题是作战地图，默认不打开详情', () => {
    expect(out).toContain('>作战地图</h2>')
    expect(out).not.toContain('data-slot="dialog-content"')
  })

  it('整列限宽 1180px 并居中', () => {
    const root = out.match(/^<div\s([^>]*)>/)?.[1] ?? ''
    expect(root).toContain('mx-auto')
    expect(root).toContain('max-w-[1180px]')
  })

  it('页头渲染搜索触发按钮，浮层内容在打开前不渲染', () => {
    // 按钮的可访问名称就是它显示的文字，不另写 aria-label。
    expect(out).toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*搜索条目，如：变更、演练、财报/)
    expect(out).not.toContain('aria-label="搜索并定位条目"')
    expect(out).not.toContain('data-slot="popover-content"')
  })

  it('不再输出旧筛选的状态提示行与命中说明', () => {
    expect(out).not.toContain('role="status"')
    expect(out).not.toContain('命中')
  })

  it('四个分区按岗位使命、工作、领域、成长的顺序出现，各带竖排标题', () => {
    let last = -1
    for (const [id, label] of Object.entries(ROWS)) {
      const at = out.indexOf(`<section id="${id}" aria-labelledby="${id}-title"`)
      expect(at, id).toBeGreaterThan(last)
      last = at
      expect(out).toContain(`id="${id}-title"`)
      expect(out).toContain(`>${label}</h2>`)
    }
  })

  it('资料索引与资料来源不再是分区，页面上也不再有这两个词', () => {
    expect(out).not.toContain('id="resources"')
    expect(out).not.toContain('id="sources"')
    expect(out).not.toContain('资料索引')
    expect(out).not.toContain('资料来源')
  })

  it('页内 id 互不重复，地址栏锚点才能唯一定位', () => {
    const ids = Array.from(out.matchAll(/ id="([^"]+)"/g), match => match[1]!)
    expect(ids.length).toBeGreaterThan(80)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('工作地图有 14 个小类条目，点击打开详情', () => {
    for (let i = 1; i <= 14; i++) {
      const id = `work-s${String(i).padStart(2, '0')}`
      expect(out, id).toMatch(new RegExp(`<button[^>]*id="${id}"`))
      expect(out, id).toContain('aria-haspopup="dialog"')
    }
  })

  it('四层共 66 个条目，每个都是页内落点，深链按条目解析', () => {
    expect(allTiles()).toHaveLength(66)
    for (const tile of allTiles()) {
      expect(out, tile.id).toMatch(new RegExp(`<button[^>]*id="${tile.id}"`))
      expect(parseMapAnchor(`#${tile.id}`), tile.id).toEqual({ kind: 'tile', id: tile.id })
    }
  })

  it('地图上的条目都是打开详情的按钮，页面本身没有整页跳转的链接', () => {
    expect(out).not.toMatch(/<a [^>]*href="/)
  })
})

describe('版式模型', () => {
  it('条目按自身文字定宽：标题越长伸展权重越大，最小宽度略高于单行文字宽的一半', () => {
    const short = tileFlex(tileById('work-s07')!)
    const long = tileFlex(tileById('work-s05')!)
    expect(long.grow).toBeGreaterThan(short.grow * 3)
    expect(short.minWidth).toBeGreaterThan(Math.ceil(short.grow / 2))
    // 带序号的工作条目把序号的宽度也算进去。
    const plain = tileTextWidth({ ...tileById('work-s07')!, index: undefined })
    expect(short.grow - plain).toBeGreaterThan(0)
  })

  it('文字宽度按字形估算：汉字最宽，大写字母比小写宽，符号最窄', () => {
    const widthOf = (label: string) => tileTextWidth({ ...tileById('growth-t2')!, label })
    expect(widthOf('中中中')).toBeGreaterThan(widthOf('AAA'))
    expect(widthOf('AAA')).toBeGreaterThan(widthOf('aaa'))
    expect(widthOf('aaa')).toBeGreaterThan(widthOf('///'))
  })

  it('模块的基准宽度是条目单行宽度加余量之和，再加上条目间距与模块内边距', () => {
    const module = MAP_ROWS.find(row => row.id === 'work')!.lines[0][1]!
    const expected = module.tiles.reduce((sum, tile) => sum + tileTextWidth(tile) + 6, 10 * (module.tiles.length - 1)) + 20
    expect(moduleBasis(module)).toBe(expected)
  })

  it('条目靠上排、保持一行文字的高度，不跟着等高的模块拉伸', () => {
    const html = renderToStaticMarkup(createElement(MapRows, { rows: MAP_ROWS, active: null, flash: null, onOpen: () => {} }))
    // 每个模块的条目容器都带 content-start；没有条目写死高度。
    const containers = Array.from(html.matchAll(/<div class="([^"]*content-start[^"]*)"/g), match => match[1]!)
    expect(containers).toHaveLength(MAP_ROWS.flatMap(row => row.lines.flat()).length)
    expect(html).not.toMatch(/<button[^>]*class="[^"]*\bh-\d+/)
  })

  it('条目不再随筛选变淡', () => {
    const html = renderToStaticMarkup(createElement(MapRows, { rows: MAP_ROWS, active: null, flash: null, onOpen: () => {} }))
    expect(html).not.toContain('opacity-40')
  })

  it('深链落点的高亮落在分区、模块或条目自己身上，没有落点时不高亮', () => {
    const render = (flash: string | null) => renderToStaticMarkup(createElement(MapRows, { rows: MAP_ROWS, active: null, flash, onOpen: () => {} }))
    // 逐个开标签取 id 与 class：ReUI 的按钮把 class 排在 id 前面，不能按固定顺序匹配。
    const ringed = (html: string) => Array.from(html.matchAll(/<(?:section|div|button)\s([^>]*)>/g), match => match[1]!)
      .filter(attrs => /\bring-2\b/.test((attrs.match(/ class="([^"]*)"/) ?? [])[1] ?? ''))
      .map(attrs => (attrs.match(/(?:^|\s)id="([^"]+)"/) ?? [])[1])
    expect(ringed(render(null))).toEqual([])
    expect(ringed(render('work'))).toEqual(['work'])
    expect(ringed(render('work-c1'))).toEqual(['work-c1'])
    expect(ringed(render('work-s03'))).toEqual(['work-s03'])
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

  it('资料跟着工作走：相关资料挂在对应小类的详情里，有去向的在新窗口打开', () => {
    const linked = REFS.find(ref => resourceHref(ref) && ref.entry.workRefs.length > 0)!
    const anchors = anchorsOf(detailOf(linked.entry.workRefs[0]!))
    expect(anchors.length).toBeGreaterThan(0)
    for (const { tag } of anchors) {
      expect(tag).toContain('target="_blank"')
      expect(tag).toContain('rel="noopener noreferrer"')
    }
    expect(anchors.some(({ text }) => text.includes(linked.entry.title))).toBe(true)
  })

  it('有自己地址的资料用自己的地址，没有任何地址的只列名称', () => {
    const own = REFS.find(ref => ref.entry.url && ref.entry.workRefs.length > 0)!
    const bare = REFS.find(ref => !resourceHref(ref) && ref.entry.workRefs.length > 0)!
    expect(bare).toBeDefined()
    expect(anchorsOf(detailOf(own.entry.workRefs[0]!)).some(({ href }) => href === own.entry.url)).toBe(true)
    const html = detailOf(bare.entry.workRefs[0]!)
    expect(html).toContain(escapeHtml(bare.entry.title))
    expect(anchorsOf(html).some(({ text }) => text.includes(bare.entry.title))).toBe(false)
  })

  it('没有对应到具体工作的岗位资料挂在使命的详情里', () => {
    const html = detailOf('role-mission-1')
    expect(html).toContain('岗位资料')
    const loose = RESOURCES.flatMap(group => group.entries).filter(entry => entry.workRefs.length === 0)
    expect(loose.length).toBeGreaterThan(0)
    for (const entry of loose) expect(html).toContain(escapeHtml(entry.title))
  })
  it('材料未定论与尚未核实的内容分别标出口径', () => {
    const every = allTiles().map(tile => detailOf(tile.id)).join('')
    expect(every).toContain('口径待确认')
    expect(every).toContain('待补充')
  })
})
