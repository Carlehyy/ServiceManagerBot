import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConversationView } from './DigitalEmployeeView'

// 隔离冷启动，保证其它用例没有提前解析 React.lazy。首屏应能独立于管理表单加载。
vi.mock('../users/AcpWorkspacePanels', () => { throw Error('名册不应加载助手管理表单') })
vi.mock('./EmployeeQuickInputSettings', () => { throw Error('发送框不应加载排序和编辑表单') })

it('助手管理和快捷内容设置不可用时仍能进入数字员工，富文本就绪前先显示转义后的原文', async () => {
  const { DigitalEmployeePage } = await import('./DigitalEmployeePage')
  expect(DigitalEmployeePage).toBeTypeOf('function')
  const noop = () => {}
  const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ConversationView, {
    agent: { id: 'writer', name: '合成助手', description: 'zcode' },
    conversation: { id: 'c1', agentId: 'writer', title: '示例', status: 'idle', createdAt: 1, updatedAt: 1 },
    messages: [{ id: 'm1', conversationId: 'c1', role: 'assistant', status: 'complete', createdAt: 1,
      text: '<img src=x onerror=alert(1)> **合成回复**' }],
    asks: [], notice: null, askHistory: [], draft: '', quickInputsFor: 'member',
    loading: false, error: null, pollingError: null, sendError: null, sending: false, cancelling: false,
    answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
    onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
  })))
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; **合成回复**')
  expect(html).not.toContain('<img src=x')
  expect(html).toContain('id="employee-message"')
})
