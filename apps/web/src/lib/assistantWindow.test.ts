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

describe('调整边缘时的锚点', () => {
  const box = { ...start, left: 360, top: 120, width: 480, height: 460 }
  it.each([
    ['n', 360, 140, 480, 440], ['s', 360, 120, 480, 480],
    ['w', 390, 120, 450, 460], ['e', 360, 120, 510, 460],
    ['nw', 390, 140, 450, 440], ['ne', 360, 140, 510, 440],
    ['sw', 390, 120, 450, 480], ['se', 360, 120, 510, 480],
  ] as const)('%s 只移动拖拽的边', (edge, left, top, width, height) => {
    expect(dragWindow(box, desktop, edge, 30, 20)).toEqual({ ...box, left, top, width, height })
  })
  it('到达边界或最小尺寸后保持对边不动', () => {
    expect(dragWindow(box, desktop, 'ne', 4000, -4000)).toMatchObject({ left: 360, top: 16, width: 1064, height: 564 })
    expect(dragWindow(box, desktop, 'sw', 4000, -4000)).toMatchObject({ left: 488, top: 120, width: 352, height: 340 })
  })
  it('单边锁定比例时忽略垂直于缩放方向的位移，保持对边位置', () => {
    const square = fitWindow({ ...box, ratio: '1:1' }, desktop)
    expect(dragWindow(square, desktop, 'w', -20, 500)).toMatchObject({ left: 340, width: 500, height: 500 })
    expect(dragWindow(square, desktop, 's', -500, 20)).toMatchObject({ top: 120, height: 500, width: 500 })
    expect(dragWindow(square, desktop, 'ne', 5000, -5000)).toMatchObject({ left: 360, top: 16, width: 584, height: 584 })
  })
})
