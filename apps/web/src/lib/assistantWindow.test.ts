import { describe, expect, it } from 'vitest'
import { dragWindow, fitWindow, ratios, readWindowBox } from './assistantWindow'

const desktop = { width: 1440, height: 900 }
const start = fitWindow(null, desktop)

describe('超级助理悬浮窗', () => {
  it('初次打开靠右下，跨越页面后仍能拿到标题栏', () => {
    expect(start.left + start.width).toBe(1424)
    expect(start.top + start.height).toBe(884)
    const corner = dragWindow(start, desktop, 'move', -2000, -2000)
    expect(corner).toMatchObject({ left: 16, top: 16 })
    expect(dragWindow(corner, desktop, 'move', 2000, 2000)).toEqual(start)
  })
  it('自由缩放时左右对角各自固定，宽高独立', () => {
    const expanded = dragWindow(start, desktop, 'nw', -150, -60)
    expect(expanded).toEqual({ ...start, left: start.left - 150, top: start.top - 60, width: start.width + 150, height: start.height + 60 })
    expect(dragWindow(expanded, desktop, 'se', -150, -60)).toEqual({ ...start, left: expanded.left, top: expanded.top })
  })
  it.each(['3:4', '1:1', '4:3'] as const)('锁定 %s 后用任意轴缩放，窗口都在可视范围内', ratio => {
    const initial = fitWindow({ ...start, ratio }, desktop)
    for (const [dx, dy] of [[5000, 0], [0, 70], [-5000, -5000]]) {
      const box = dragWindow(initial, desktop, 'se', dx, dy)
      expect(box.width / box.height).toBeCloseTo(ratios[ratio])
      expect(box.left + box.width).toBeLessThanOrEqual(1424)
      expect(box.top + box.height).toBeLessThanOrEqual(884)
      expect(box.height).toBeGreaterThanOrEqual(340)
    }
  })
  it('保存的横窗换到窄屏后仍能使用，回到桌面保留原尺寸', () => {
    const original = fitWindow({ ...start, width: 720, ratio: '4:3' }, desktop)
    const saved = readWindowBox(JSON.stringify(original))
    expect(fitWindow(saved, { width: 390, height: 844 })).toMatchObject({ left: 16, width: 358, height: 540, ratio: 'free' })
    expect(fitWindow(saved, desktop)).toEqual(original)
  })
  it('忽略损坏的窗口偏好，额外字段不会变成样式', () => {
    for (const raw of ['{', 'null', JSON.stringify({ ...start, ratio: 'constructor' }), JSON.stringify({ ...start, top: '0' })]) {
      expect(readWindowBox(raw)).toBeNull()
    }
    expect(readWindowBox(JSON.stringify({ ...start, display: 'none' }))).toEqual(start)
  })
})
