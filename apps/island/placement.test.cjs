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
