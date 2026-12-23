import { expect, it } from 'vitest'
import { createReplyFrames } from './useReplyText'

it('大块到达的中文按帧展开，完成时也不能一次倒出余量', () => {
  const text = '海边的四季'.repeat(40)
  const advance = createReplyFrames(text)
  let shown = ''
  for (let frame = 0; frame < 120 && shown !== text; frame++) {
    const next = advance(1000 / 60)
    expect(next.startsWith(shown)).toBe(true)
    expect(next.length - shown.length).toBeLessThanOrEqual(5)
    shown = next
  }
  expect(shown).toBe(text)
})

it('表情、组合音标与扩展汉字不会拆开，长帧也不瞬间输出整段', () => {
  const chars = ['👩🏽‍💻', 'é', '𠮷', '🇨🇳', '。']
  const advance = createReplyFrames(chars.join(''))
  for (let i = 1; i <= chars.length; i++) expect(advance(17)).toBe(chars.slice(0, i).join(''))
  expect(createReplyFrames('文'.repeat(2000))(5000).length).toBeLessThan(15)
})

it('不同刷新率下一秒内的显示进度相近', () => {
  const progress = (fps: number) => {
    const advance = createReplyFrames('文'.repeat(900))
    let text = ''
    for (let i = 0; i < fps; i++) text = advance(1000 / fps)
    return text.length
  }
  expect(Math.abs(progress(60) - progress(120))).toBeLessThanOrEqual(1)
})
