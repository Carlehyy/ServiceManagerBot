import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { addPresets, presets, sourceKey } from './newsPresets'
import { Gallery, renderContent, TeamValue } from './TeamNews'

describe('团队热点正文', () => {
  it('只呈现受控文本、链接和本站媒体，原始 HTML 与任意标签不执行', () => {
    const base = '/api/community/hot-topics/media/a/b'
    const out = renderToStaticMarkup(
      renderContent(
        [
          { tag: 'strong', nodes: ['迁移前检查'] },
          { tag: 'script', nodes: ['bad()'] },
          { tag: 'a', href: 'javascript:bad()', nodes: ['危险地址'] },
          { tag: 'a', href: 'https://example.com', nodes: ['原文'] },
          { tag: 'image', index: 1, alt: '示意图' },
          { tag: 'video', index: 2 },
          { tag: 'audio', index: 3 },
          { tag: 'p', nodes: ['<script>'] },
        ],
        base,
      ),
    )
    expect(out).toContain('<strong>迁移前检查</strong>')
    expect(out).toContain('&lt;script&gt;')
    expect(out).not.toMatch(/<script|javascript:|bad\(|autoplay/i)
    expect(out).toContain('rel="noopener noreferrer"')
    expect(out).toContain('src="' + base + '/1"')
    expect(out).toContain('src="' + base + '/2"')
    expect(out).toContain('src="' + base + '/3"')
    expect(out.match(/controls=""/g)).toHaveLength(2)
  })
})

describe('团队热点配置', () => {
  it('勾选多个信源时按地址去重，保留原设置并允许先暂停', () => {
    const url = 'https://juejin.cn/rss'
    const existing = addPresets([], [url], true)[0]!
    const edited = { ...existing, url: url + '/', name: '已有订阅', limit: 7, hasKey: true }
    const list = addPresets(
      [edited],
      [url, url, 'https://tech.meituan.com/atom.xml', 'https://unknown.example/'],
      false,
    )
    expect(list).toHaveLength(2)
    expect(list[0]).toEqual(edited)
    expect(list[1]).toMatchObject({ name: '美团技术团队', enabled: false, internal: false, format: 'rss' })
    expect(list[1]?.id).not.toBe(edited.id)
    expect(list[1]?.key).toBeUndefined()
  })
  it('预置地址互异，仅使用无凭据的公开 HTTPS 订阅', () => {
    expect(new Set(presets.map((p) => sourceKey(p.url))).size).toBe(presets.length)
    for (const p of presets)
      expect(new URL(p.url)).toMatchObject({ protocol: 'https:', username: '', password: '', search: '', hash: '' })
  })
  it('团队价值按纯文本展示，没有说明时隐藏整行', () => {
    const render = (text: string) => renderToStaticMarkup(createElement(TeamValue, { text }))
    expect(render('排查 <script>')).toContain('团队价值')
    expect(render('排查 <script>')).toContain('&lt;script&gt;')
    expect(render(' ')).toBe('')
  })
})

it('列表只加载当前配图，保留翻页与音视频控件，单图不显示翻页', () => {
  const render = (images: number[]) =>
    renderToStaticMarkup(
      createElement(Gallery, { media: { id: 'report', version: 'version', images, audio: 0, video: 1 } }),
    )
  const html = render([3, 2])
  expect(html).toContain('下一张')
  expect(html).toContain('/media/report/version/3')
  expect(html).not.toMatch(/version\/2|autoplay/i)
  expect(html.match(/preload="none"/g)).toHaveLength(2)
  expect(render([2])).not.toContain('下一张')
  expect(render([])).not.toContain('<img')
})
it('保持表格结构并转义代码', () => {
  const html = renderToStaticMarkup(
    renderContent(
      [
        {
          tag: 'table',
          nodes: ['\n', { tag: 'tbody', nodes: [{ tag: 'tr', nodes: [{ tag: 'td', nodes: ['数据'] }] }] }],
        },
        { tag: 'pre', nodes: [{ tag: 'code', nodes: ['<tag>'] }] },
      ],
      '',
    ),
  )
  expect(html).toMatch(/<table.*<tbody.*<tr.*<td.*数据.*<\/table>/)
  expect(html).toContain('<pre><code>&lt;tag&gt;</code></pre>')
})

it('原文中的分隔线和换行不会让整篇详情渲染失败', () => {
  const html = renderToStaticMarkup(
    renderContent(
      [
        { tag: 'hr', nodes: [] },
        { tag: 'p', nodes: ['分工', { tag: 'br', nodes: [] }, '协作'] },
      ],
      '',
    ),
  )
  expect(html).toBe('<hr/><p>分工<br/>协作</p>')
})

it('缺图时以纯文本呈现原文代码，原图优先', () => {
  const render = (images: number[]) =>
    renderToStaticMarkup(
      createElement(Gallery, { media: { id: 'a', version: 'b', images, code: '<script>\nexample()' } }),
    )
  expect(render([])).toContain('原文代码')
  expect(render([])).toContain('&lt;script&gt;')
  expect(render([0])).not.toContain('原文代码')
})

it('列表与详情共用流程图占位，普通代码不受影响', () => {
  const diagram = 'flowchart LR; A --> B; B --> C'
  const preview = renderToStaticMarkup(
    createElement(Gallery, { media: { images: [], id: 'x', version: 'v', diagram } }),
  )
  const detail = renderToStaticMarkup(renderContent([{ tag: 'pre', nodes: [{ tag: 'code', nodes: [diagram] }] }], ''))
  for (const html of [preview, detail]) {
    expect(html).toContain('正在绘制流程图')
    expect(html).not.toContain('flowchart LR')
  }
  const normal = renderToStaticMarkup(renderContent([{ tag: 'pre', nodes: ['graph = 1'] }], ''))
  expect(normal).toContain('<pre>graph = 1</pre>')
})
