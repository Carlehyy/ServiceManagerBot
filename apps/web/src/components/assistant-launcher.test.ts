import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AssistantLauncher, assistantState, heatLevel } from './assistant-launcher'
import { TooltipProvider } from './ui/tooltip'

describe('超级助理常驻入口', () => {
  const delegated = { run: { state: 'running' as const, text: '私人问题' }, executor: { name: '执行者姓名' } }
  function render(compact: boolean, name = '团团') {
    return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AssistantLauncher, {
      name, compact, retry: () => {}, activity: { today: '2026-12-24', counts: [...Array(27).fill(0), 9] }, state: assistantState(delegated, true), mode: 'minimized', trigger: { current: null }, toggle: () => {},
    })))
  }

  it('发送请求先显示处理中，服务端排队和连接异常优先，结束后恢复待命', () => {
    expect(assistantState({}, true)).toBe('running')
    expect(assistantState({ run: { state: 'queued' } }, true)).toBe('queued')
    expect(assistantState(null, true)).toBe('unavailable')
    expect(assistantState({}, false)).toBe('idle')
  })
  it.each([true, false])('收起侧栏 %s 时仍可继续对话，只展示委派状态', compact => {
    const html = render(compact)
    expect(html).toContain('团团')
    expect(html).not.toContain('小满')
    expect(html).toContain('兴奋')
    expect(html).toContain('继续对话')
    expect(html).not.toContain(delegated.run.text)
    expect(html).not.toContain(delegated.executor.name)
    expect(html.match(/<button\b/g)).toHaveLength(compact ? 1 : 2)
  })
  it('默认标题、心情和按天分级的工作投入', () => {
    const html = render(false, '')
    expect(html).toContain('>超级助理</div>')
    expect(render(false)).toContain('>团团</div>')
    expect(html).not.toContain('我是小满')
    expect(html.match(/data-level="0"/g)).toHaveLength(27)
    expect(html).toContain('data-level="4"')
    expect(html).toContain('今天 · 9 轮')
    expect(render(true)).not.toContain('data-level')
    expect([0, 1, 2, 3, 4, 7, 8, 29].map(heatLevel)).toEqual([0, 1, 2, 2, 3, 3, 4, 4])
  })
})
