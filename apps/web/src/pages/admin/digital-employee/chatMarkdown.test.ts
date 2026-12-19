import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ChatMarkdown, parseChatBlocks, renderChatInline } from './chatMarkdown'

describe('助手回复排版', () => {
  it('切分段落、标题、列表、代码块、引用和表格，单个换行保留在段落内', () => {
    const blocks = parseChatBlocks([
      '# 本周计划',
      '第一行',
      '第二行',
      '',
      '- 要点一',
      '- 要点二',
      '',
      '1. 第一步',
      '2) 第二步',
      '',
      '> 引用内容',
      '',
      '```ts',
      'const a = 1',
      '```',
      '',
      '之后的一段',
    ].join('\n'))
    expect(blocks.map(block => block.type)).toEqual(['heading', 'paragraph', 'list', 'list', 'quote', 'code', 'paragraph'])
    expect(blocks[1]).toEqual({ type: 'paragraph', text: '第一行\n第二行' })
    expect(blocks[2]).toMatchObject({ ordered: false, items: ['要点一', '要点二'] })
    expect(blocks[3]).toMatchObject({ ordered: true, items: ['第一步', '第二步'] })
    expect(blocks[5]).toEqual({ type: 'code', language: 'ts', code: 'const a = 1' })
  })

  it('列表项之间带空行、每项有续行时仍是同一个列表，序号连续；空行后的普通段落不属于列表', () => {
    const text = [
      '1. **速度较慢**：说明第一行',
      '   续行说明',
      '',
      '2. **占用较高**：说明',
      '',
      '3. **发布依赖**：说明',
      '',
      '以上是主要缺点。',
    ].join('\n')
    const blocks = parseChatBlocks(text)
    expect(blocks.map(block => block.type)).toEqual(['list', 'paragraph'])
    expect(blocks[0]).toMatchObject({ ordered: true, items: ['**速度较慢**：说明第一行\n续行说明', '**占用较高**：说明', '**发布依赖**：说明'] })
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }))
    expect(html.match(/<ol/g)).toHaveLength(1)
    expect(html.match(/<li/g)).toHaveLength(3)
    // 每项里的续行在页面上换行显示，而不是挤成一行。
    expect(html).toContain('说明第一行<br/>续行说明')
  })

  it('表格按表头分隔行识别，未闭合的代码围栏按代码块处理到结尾', () => {
    const [table, tail, open] = parseChatBlocks('| 名称 | 数量 |\n| --- | ---: |\n| 苹果 | 3 |\n\n收尾\n\n```md\n# 还没写完')
    expect(table).toEqual({ type: 'table', head: ['名称', '数量'], rows: [['苹果', '3']] })
    expect(tail).toEqual({ type: 'paragraph', text: '收尾' })
    expect(open).toEqual({ type: 'code', language: 'md', code: '# 还没写完' })
  })

  it('行内代码、粗体、斜体和链接只输出文本，危险协议不会变成链接', () => {
    const html = renderToStaticMarkup(createElement('p', null, renderChatInline('用 `npm test` 运行，**重要**，*注意*，[文档](https://example.com/a) 和 [坏链接](javascript:alert(1))')))
    expect(html).toContain('<code')
    expect(html).toContain('npm test')
    expect(html).toContain('<strong')
    expect(html).toContain('<em')
    expect(html).toContain('href="https://example.com/a"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('[坏链接](javascript:alert(1))')
  })

  it('回复里的 HTML 标记按文字显示，代码块带复制入口，表格可横向滚动', () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: '<script>alert(1)</script>\n\n```\n<b>hi</b>\n```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |' }))
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<pre')
    expect(html).toContain('复制')
    expect(html).toContain('<table')
    expect(html).toContain('overflow-x-auto')
  })
})
