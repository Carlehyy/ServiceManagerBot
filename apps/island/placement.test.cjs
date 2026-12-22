const test = require('node:test')
const assert = require('node:assert/strict')
const place = require('./placement.cjs')
const area = { x: -1600, y: 24, width: 1600, height: 1000 }

test('上方展开向下、下方展开向上，收回仍在原处', () => {
  for (const y of [40, 945]) {
    const anchor = { x: -800, y }
    const open = place(area, anchor, true)
    assert.equal(open.bounds.y, y === 40 ? y : y + 48 - 704)
    assert.deepEqual(place(area, open.anchor, false).anchor, anchor)
  }
})

test('屏幕边缘、小屏、移除外接显示器后，窗口不越过工作区', () => {
  for (const a of [area, { x: 0, y: 0, width: 360, height: 600 }]) {
    for (const x of [-3000, -200, 0, 3200]) for (const y of [-200, 400, 1500]) {
      for (const open of [true, false]) {
        const b = place(a, { x, y }, open).bounds
        assert.ok(b.x >= a.x && b.y >= a.y)
        assert.ok(b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height)
      }
    }
  }
})

test('调整左上角保持右下角不动，收起后恢复尺寸', () => {
  const b = { x: -800, y: 120, width: 450, height: 704 }
  const resized = place.resize(area, b, 'nw', -90, 80)
  assert.deepEqual(resized, { x: -890, y: 200, width: 540, height: 624 })
  const anchor = { x: -736, y: 200 }
  const folded = place(area, anchor, false, resized)
  assert.equal(folded.bounds.width, 232)
  assert.deepEqual(place(area, folded.anchor, true, resized).bounds, resized)
})

test('边缘仅改变单轴，受工作区和最小尺寸限制，忽略损坏的偏好', () => {
  const b = { x: -800, y: 120, width: 450, height: 704 }
  assert.deepEqual(place.resize(area, b, 'e', 2000, 80), { ...b, width: 800 })
  assert.deepEqual(place.resize(area, b, 'se', -2000, -2000), { ...b, width: 360, height: 440 })
  assert.deepEqual(place(area, null, true, {width: 'bad', height: -1}), place(area, null, true))
})

test('收放在同一个锚点轻微回弹，精确落到目标尺寸', () => {
  for (const y of [50, 925]) {
    const anchor = { x: -800, y }
    const pill = place(area, anchor, false).bounds
    const card = place(area, anchor, true).bounds
    for (const [start, end] of [[pill, card], [card, pill]]) {
      const frames = Array.from({length: 101}, (_, i) => place.spring(area, start, end, i / 100))
      assert.deepEqual(frames[0], start)
      assert.deepEqual(frames[100], end)
      assert.ok(frames.some(b => end === card ? b.height > card.height : b.height < pill.height))
      for (const b of frames) {
        assert.ok(b.height >= 44 && b.height <= card.height + 10)
        assert.ok(Math.abs(b.x + b.width / 2 - (pill.x + pill.width / 2)) <= 1)
        assert.equal(y === 50 ? b.y : b.y + b.height, y === 50 ? y : y + pill.height)
      }
    }
  }
})

test('小屏边缘或中途反向收放不越界', () => {
  const screen = { x: -390, y: 0, width: 390, height: 580 }
  const anchor = { x: -232, y: 532 }
  const pill = place(screen, anchor, false).bounds
  const card = place(screen, anchor, true).bounds
  const mid = place.spring(screen, pill, card, .2)
  assert.deepEqual(place.spring(screen, mid, pill, 0), mid)
  for (const end of [pill, card]) for (let i = 0; i <= 100; i++) {
    const b = place.spring(screen, mid, end, i / 100)
    assert.ok(b.x >= -390 && b.x + b.width <= 0 && b.y >= 0 && b.y + b.height <= 580)
  }
})
