import { expect, it } from 'vitest'
import { replyScrollStep } from './useReplyScroll'

it('大段输出和切回前台都限制单帧距离，小步追上后停止且不反向', () => {
  expect(replyScrollStep(6000, 3000)).toBeLessThan(22)
  expect(replyScrollStep(-5, 16)).toBe(0)
  let distance = 240
  for (let i = 0; i < 60; i++) {
    const step = replyScrollStep(distance, 16)
    expect(step).toBeLessThanOrEqual(distance)
    distance -= step
  }
  expect(distance).toBe(0)
})

it('在常见刷新率下追赶相同时间的距离接近', () => {
  const advance = (frames: number) => {
    let distance = 1000
    for (let i = 0; i < frames; i++) distance -= replyScrollStep(distance, 500 / frames)
    return distance
  }
  expect(advance(30)).toBeCloseTo(advance(60))
})
