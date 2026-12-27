import { describe, expect, it } from 'vitest'
import { railSizes } from './EmployeeRail'

describe('数字员工两侧栏宽度', () => {
  it('左右各自恢复默认值，收起右栏时腾出的空间可以分给名册', () => {
    expect(railSizes(1200, true, undefined, 390).roster.width).toBe(252)
    expect(railSizes(1200, true, 344)).toMatchObject({ roster: { width: 344 }, history: { width: 328 } })
    expect(railSizes(1000, false, 380, 360)).toMatchObject({ roster: { width: 380 }, history: { width: 0 } })
  })

  it('从大窗口恢复到小窗口时保留聊天空间，放大后可恢复偏好', () => {
    const small = railSizes(920, true, 450, 480)
    expect(small.roster.width).toBeGreaterThanOrEqual(216)
    expect(920 - small.roster.max - small.history.width).toBeGreaterThanOrEqual(320)
    expect(920 - small.roster.width - small.history.max).toBeGreaterThanOrEqual(320)
    expect(railSizes(1600, true, 450, 480)).toMatchObject({ roster: { width: 450 }, history: { width: 480 } })
  })

  it('越界偏好不能隐藏名册或让右栏占满页面', () => {
    expect(railSizes(1200, true, 1, 9999)).toMatchObject({ roster: { width: 216 }, history: { width: 480 } })
  })
})
