import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ConversationView } from './DigitalEmployeeView'
import { EmployeeCatalogContext } from './useEmployeeCatalog'

// Render the portal inline so the dialog body is observable without a browser.
vi.mock('@/components/ui/popover', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/ui/popover')>(),
  PopoverContent: ({ children }: { children: ReactNode }) => children,
}))

const noop = () => {}
function dialog({ compact = true, shared = false, queued = false, running = false, text = '提问', used = 128 } = {}) {
  return renderToStaticMarkup(createElement(TooltipProvider, null,
    createElement(EmployeeCatalogContext.Provider, { value: { state: { key: 'writer', started: 0, compact }, refresh: noop } },
      createElement(ConversationView, {
        agent: { id: 'writer', name: '写作助手', description: 'codex', shared, online: true, enabled: true },
        conversation: { id: 'c', agentId: 'writer', title: '草稿', status: running ? 'running' : 'idle',
          createdAt: 1, updatedAt: 2, usage: { used, size: 512 } },
        messages: [{ id: 'q', role: 'user', text, conversationId: 'c', createdAt: 1, status: 'complete' }],
        queue: queued ? [{ clientMessageId: 'next', text: '追问' }] : [],
        asks: [], askHistory: [], draft: '', notice: null, loading: false, error: null, pollingError: null,
        sendError: null, sending: false, cancelling: false, answeringAskId: null, askError: null, onRetry: noop,
        onRetryPolling: noop, onDraftChange: noop, onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
      }))))
}

describe('上下文窗口', () => {
  it('用量、剩余与总容量取自同一条上报，超过容量时剩余为零', () => {
    const html = dialog()
    expect(html).toContain('128 tokens')
    expect(html).toContain('384 tokens')
    expect(html).toContain('512 tokens')
    expect(dialog({ used: 610 })).toContain('>0 tokens<')
  })
  it('只向获准的助手本人提供压缩操作，有任务或排队时禁用', () => {
    const action = (html: string) => html.split('<button').find(part => part.includes('压缩上下文</button>'))
    const available = action(dialog())
    expect(available).toBeDefined()
    expect(available).not.toContain('disabled=""')
    expect(action(dialog({ shared: true }))).toBeUndefined()
    expect(action(dialog({ compact: false }))).toBeUndefined()
    expect(action(dialog({ queued: true }))).toContain('disabled=""')
    expect(action(dialog({ running: true }))).toContain('disabled=""')
    const compressing = dialog({ running: true, text: '/compact' })
    expect(compressing).toContain('正在压缩上下文')
    expect(action(compressing)).toBeUndefined()
  })
})
