import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AssistantLauncher, assistantState } from './assistant-launcher'
import { TooltipProvider } from './ui/tooltip'

describe('超级助理常驻入口', () => {
  const delegated = { run: { state: 'running' as const, text: '私人问题' }, executor: { name: '执行者姓名' } }
  function render(compact: boolean) {
    return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AssistantLauncher, {
      name: '团团', compact, state: assistantState(delegated, true), mode: 'minimized', trigger: { current: null }, toggle: () => {},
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
    expect(html).toContain('执行中')
    expect(html).toContain('继续对话')
    expect(html).not.toContain(delegated.run.text)
    expect(html).not.toContain(delegated.executor.name)
    expect(html.match(/<button\b/g)).toHaveLength(1)
  })
})
