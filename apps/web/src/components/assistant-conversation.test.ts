import { createElement } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SidebarProvider } from '@/components/ui/sidebar'
import { AssistantMessageBody, ConversationList, type Conversation } from './assistant-conversation'

describe('超级助理对话', () => {
  it('只渲染助理的 Markdown，过滤脚本、危险链接和远程图片', async () => {
    const text = [
      '## 周报', '', '- **已交付**', '', '| 日期 | 项目 |', '|---|---|', '| 周一 | 归档 |', '',
      '```js', 'const count = 1', '```', '', '<script>alert(1)</script>',
      '<a href="javascript:alert(2)">查看</a>', '![截图](https://example.invalid/image)',
    ].join('\n')
    const body = (role: 'assistant' | 'user') => createElement(AssistantMessageBody, { message: { role, text } })
    const pending = renderToStaticMarkup(body('assistant'))
    expect(pending).toContain('&lt;script&gt;')
    expect(pending).not.toMatch(/<script|<img|<table/)
    const stream = await renderToReadableStream(body('assistant'))
    await stream.allReady
    const reply = await new Response(stream).text()
    expect(reply).toContain('<h2>周报</h2>')
    expect(reply).toContain('<li><strong>已交付</strong></li>')
    expect(reply).toContain('<table')
    expect(reply).toContain('复制')
    expect(reply).toContain('data-slot="code-block-header"')
    expect(reply.replace(/<[^>]*>/g, '')).toContain('const count = 1')
    expect(reply).not.toMatch(/<script|<img|javascript:/)
    expect(renderToStaticMarkup(body('user'))).toContain('## 周报')
    expect(renderToStaticMarkup(body('user'))).not.toMatch(/<h2|<table|<script/)
  })

  it('直接显示打开空间时返回的历史摘要并保留归档分页入口', () => {
    const html = renderToStaticMarkup(createElement(SidebarProvider, null, createElement(ConversationList, {
      rooms: [], busy: false, select: () => {}, forget: () => {},
      source: { username: 'member', revision: 7, total: 2, visible: true, refresh: () => {},
        recent: { items: [{ id: 'one', title: '最近会话', preview: '昨天的回复' }], total: 2, next: { offset: 1 } } },
    })))
    expect(html).toContain('昨天的回复')
    expect(html).toContain('加载更多')
    expect(html).not.toContain('加载对话')
  })

  it('主会话置顶，当前项展示最新摘要，每个会话都提供菜单且不平铺删除按钮', () => {
    const rooms: Conversation[] = [
      { id: 'current', title: '交付清单', messages: [{ role: 'user', text: '旧消息' }, { role: 'assistant', text: '## 结论\n**已交付**' }] },
      { id: 'main', title: '固定对话', messages: [] },
    ]
    const html = renderToStaticMarkup(createElement(SidebarProvider, null, createElement(ConversationList, {
      rooms, room: 'current', main: 'main', busy: false, select: () => {}, forget: () => {},
    })))
    expect(html).not.toContain('删除对话')
    expect(html.match(/aria-haspopup="menu"/g)).toHaveLength(2)
    expect(html.indexOf('固定对话')).toBeLessThan(html.indexOf('交付清单'))
    expect(html.match(/aria-label="固定对话"/g)).toHaveLength(1)
    expect(html).toMatch(/aria-current="true"[^>]+aria-label="交付清单"/)
    expect(html).toContain('结论 已交付')
    expect(html).not.toContain('旧消息')
  })
})
