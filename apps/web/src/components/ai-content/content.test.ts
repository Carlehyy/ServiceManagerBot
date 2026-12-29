import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AIContent } from '@/components/ai-content/AIContent'

const render = (text: string) => renderToStaticMarkup(createElement(AIContent, { text }))

describe('共享回复正文', () => {
  it('中文标点不阻断强调，保留表格内的强调', () => {
    const html = render('**风险：**延期三天， 请**今天（周五）**完成\n\n|状态|\n|---|\n|**结果：**完成|')
    expect(html).toContain('<strong>风险：</strong>延期三天')
    expect(html).toContain('请<strong>今天（周五）</strong>完成')
    expect(html).toContain('<strong>结果：</strong>完成')
  })
  it('链接不吞掉中文说明，保留显式链接内的中文括号', () => {
    const html = render('参考 https://example.org/docs，接着操作。 [说明](https://example.org/项目（更新）)')
    expect(html).toContain('href="https://example.org/docs"')
    expect(html).toContain('>https://example.org/docs</a>，接着操作。')
    expect(html).toContain('href="' + encodeURI('https://example.org/项目（更新）') + '"')
  })
})

it('自动链接保留路径中成对的括号，标点后的中文仍为正文', () => {
  expect(render('查看 https://example.org/项目（更新），已归档。'))
    .toContain('>https://example.org/项目（更新）</a>，已归档。')
})

it('代码、金额和原始文本保持字面含义，未完成的公式不加载排版', () => {
  const html = renderToStaticMarkup(createElement(AIContent, {
    text: '预算 $5 到 $10，`$foo$`。公式 $a^2+b^2$。\n\n```text\n**原文：**$x$\n```', streaming: true,
  }))
  expect(html).toContain('预算 $5 到 $10')
  expect(html).toContain('<code>$foo$</code>')
  expect(html).toContain('>$a^2+b^2$</span>')
  expect(html.replace(/<[^>]*>/g, '')).toContain('**原文：**$x$')
})

it('未知语言和超长代码始终可读、可复制，不为每一行创建节点', () => {
  const html = render('```other\n' + 'hello\n'.repeat(1600) + '```')
  expect(html).toContain('复制代码')
  expect(html).toContain('下载代码')
  expect(html.match(/hello/g)).toHaveLength(1600)
  expect(html).not.toContain('data-slot="code-block-header"')
})

it('表格、图片和富文本无法绕过链接白名单或注入可执行节点', () => {
  const html = render('<table><tr><td><a href="javascript:alert(1)">标题</a></td></tr></table>\n\n' +
    '<iframe src="https://example.org"></iframe><img src="file:///tmp/x" onerror="bad()"><svg onload="bad()"></svg>\n\n' +
    '[内部](/admin) [邮件](mailto:x@example.org) ![图片](https://example.org/test)')
  expect(html).toContain('放大表格')
  expect(html).toContain('href="mailto:x@example.org"')
  expect(html).toContain('href="https://example.org/test"')
  expect(html).not.toMatch(/<img|<iframe|bad\(\)|href="\/admin|javascript:|file:\/\//)
})

it('代码块可展开，复制、换行与下载彼此独立', () => {
  const html = render('```ts\n' + 'const x = 1\n'.repeat(22) + '```')
  expect(html).toContain('展开全部 22 行')
  for (const label of ['自动换行', '复制代码', '下载代码']) expect(html).toContain('aria-label="' + label + '"')
})

it('差异行只展示一个加减号，保留补丁文件头', () => {
  const html = render('```diff\n--- a/file\n+++ b/file\n- const before = 1\n+ const now = 2\n```')
  expect(html).toContain('data-diff="remove"')
  expect(html).toContain('data-diff="add"')
  const text = html.replace(/<[^>]*>/g, '')
  expect(text).toContain('--- a/file')
  expect(text).not.toContain('- const before')
  expect(text).not.toContain('+ const now')
})

it('支持常见的反斜杠公式分隔符且不误处理代码', () => {
  const html = renderToStaticMarkup(createElement(AIContent, {
    text: '代入 \\(x_1+x_2\\)，输出：\n\n\\[\nx_1=1\n\\]\n\n`\\(x\\)`\n\n```txt\n\\[x\\]\n```', streaming: true,
  }))
  expect(html).toContain('>$x_1+x_2$</span>')
  expect(html).toContain('>$$\nx_1=1\n$$</span>')
  expect(html).toContain('<code>\\(x\\)</code>')
  expect(html.replace(/<[^>]*>/g, '')).toContain('\\[x\\]')
})
