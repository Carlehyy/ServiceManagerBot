import { expect, it } from 'vitest'
import { questionAtViewport } from './QuestionRail'

it('末尾三轮同时可见时，定位补白保留目标轮次，自然到底选最后一轮', () => {
  const top = (index: number) => 20 + (index - 13) * 184
  expect(questionAtViewport(16, top, true, 78)).toBe(13)
  expect(questionAtViewport(16, top, true, 0)).toBe(15)
  expect(questionAtViewport(16, top, false, 0)).toBe(13)
  expect(questionAtViewport(16, index => top(index) - 184, true, 262)).toBe(14)
})
