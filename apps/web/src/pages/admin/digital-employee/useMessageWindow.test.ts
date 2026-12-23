import { describe, expect, it } from 'vitest'
import { joinMessagePages } from './useMessageWindow'

function page(start: number, end: number) {
  const messages = Array.from({ length: end - start + 1 }, (_, i) => ({
    id: String(start + i), conversationId: 'chat', role: 'assistant' as const,
    text: '历史', status: 'complete' as const, createdAt: 1,
  }))
  return {
    messages, hasOlder: start > 1, hasNewer: end < 300,
    askHistory: messages.map(m => ({ id: 'ask-' + m.id, messageId: m.id, questions: [] })),
  }
}

describe('聊天历史窗口', () => {
  it('双向翻页裁去远端消息及附属问答，保留另一端可继续翻页的标记', () => {
    const recent = joinMessagePages(page(101, 200), page(201, 300), 'before')
    expect(recent).toEqual(page(101, 300))
    const first = joinMessagePages(page(1, 100), recent, 'before')
    expect(first).toEqual(page(1, 200))
    expect(joinMessagePages(first, page(201, 300), 'after')).toEqual(recent)
  })

  it('重叠的实时页覆盖旧消息与问答，不能重复显示', () => {
    const live = page(201, 300)
    live.messages[0].text = '已回复'
    const result = joinMessagePages(page(101, 250), live, 'after')
    expect(result.messages.map(m => m.id)).toEqual(page(101, 300).messages.map(m => m.id))
    expect(result.messages[100].text).toBe('已回复')
    expect(result.askHistory).toEqual(page(101, 300).askHistory)
  })
})
