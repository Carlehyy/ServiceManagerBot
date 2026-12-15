import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MessageBubble } from './TurnTimeline'
import type { DetailMessage } from './sessionsApi'

function message(role: DetailMessage['role']): DetailMessage {
  return { ts: '2026-12-05T07:00:00Z', role, sender: role === 'user' ? 'user-a' : 'bot', text: role === 'user' ? '用户提问' : 'Bot 回复', fromKb: false, meta: {} }
}

describe('会话详情消息视角', () => {
  it('站在用户视角：用户消息靠右，Bot 回复靠左', () => {
    const user = renderToStaticMarkup(createElement(MessageBubble, { message: message('user') }))
    const bot = renderToStaticMarkup(createElement(MessageBubble, { message: message('bot') }))
    expect(user).toContain('justify-end')
    expect(user).not.toContain('justify-start')
    expect(bot).toContain('justify-start')
    expect(bot).not.toContain('justify-end')
  })
})
