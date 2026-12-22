// Anchor is always the top-left of the collapsed pill, in screen DIP coordinates.
module.exports = function placement(area, anchor, open, size) {
  const clamp = (v, min, max) => Math.round(Math.max(min, Math.min(max, v)))
  const w = Math.min(232, area.width)
  const h = Math.min(48, area.height)
  const right = area.x + area.width
  const bottom = area.y + area.height
  const x = clamp(anchor?.x ?? area.x + (area.width - w) / 2, area.x, right - w)
  const y = clamp(anchor?.y ?? area.y, area.y, bottom - h)
  const valid = v => Number.isSafeInteger(v) && v > 0
  const width = open ? Math.min(area.width, clamp(valid(size?.width) ? size.width : 450, 360, 960)) : w
  const height = open ? Math.min(area.height, Math.max(440, valid(size?.height) ? size.height : 704)) : h
  const side = x === area.x || x === right - w
  const above = bottom - y < height && y - area.y > bottom - y - h
  return {
    anchor: { x, y },
    bounds: {
      x: clamp(x + (w - width) / 2, area.x, right - width),
      y: clamp(side ? y - Math.round((height - h) / 2) : above ? y + h - height : y, area.y, bottom - height),
      width, height,
    },
  }
}

// Keep the opposite edge fixed, including on monitors with a negative origin.
module.exports.resize = function resize(area, b, edge, dx, dy) {
  const right = b.x + b.width
  const bottom = b.y + b.height
  const west = edge.includes('w')
  const north = edge.includes('n')
  const maxWidth = west ? right - area.x : area.x + area.width - b.x
  const maxHeight = north ? bottom - area.y : area.y + area.height - b.y
  const width = Math.min(960, maxWidth, Math.max(360, b.width + (west ? -dx : edge.includes('e') ? dx : 0)))
  const height = Math.min(maxHeight, Math.max(440, b.height + (north ? -dy : edge.includes('s') ? dy : 0)))
  return { x: west ? right - width : b.x, y: north ? bottom - height : b.y, width, height }
}

// Damped step response. Compress overshoot in DIP so tall windows only bounce a few pixels.
module.exports.spring = function spring(area, from, to, t) {
  if (t <= 0) return from
  if (t >= 1) return to
  const progress = 1 - (1 - t) ** 2 * (1 + 2 * t) * Math.cos(2.12 * t)
  function axis(origin, available, start, length, end, target, limit) {
    const delta = target - length
    const travel = progress <= 1 ? delta * progress : delta + limit * Math.tanh(delta * (progress - 1) / limit)
    const size = Math.min(available, Math.round(length + travel))
    // Use the same fraction for the origin and extent to keep a shared edge stationary.
    const offset = Math.round(start + (end - start) * (delta ? (size - length) / delta : Math.min(1, progress)))
    return [Math.max(origin, Math.min(origin + available - size, offset)), size]
  }
  const [x, width] = axis(area.x, area.width, from.x, from.width, to.x, to.width, 6)
  const [y, height] = axis(area.y, area.height, from.y, from.height, to.y, to.height, to.height <= 48 ? 4 : 10)
  return { x, y, width, height }
}

// Work in screen DIP, including negative monitor origins. A docked pill anchors at the same edge.
module.exports.snap = function snap(area, bounds, threshold = 20, held = '') {
  const { width, height } = bounds
  const right = area.x + area.width - width
  const bottom = area.y + area.height - height
  // A slightly wider release zone keeps the dock stable when the pointer jitters.
  const align = (v, a, b, start, end) => {
    const first = v - a <= b - v
    const radius = threshold + (held.includes(first ? start : end) ? 10 : 0)
    return Math.min(v - a, b - v) > radius ? v : first ? a : b
  }
  const x = align(bounds.x, area.x, right, 'l', 'r')
  const y = align(bounds.y, area.y, bottom, 't', 'b')
  const edges = (x === area.x ? 'l' : '') + (x === right ? 'r' : '') + (y === area.y ? 't' : '') + (y === bottom ? 'b' : '')
  const dx = Math.max(0, width - 232)
  const dy = Math.max(0, height - 48)
  return { bounds: { x, y, width, height }, edges, anchor: {
    x: x + (x === area.x ? 0 : x === right ? dx : Math.round(dx / 2)),
    y: y + (y === area.y ? 0 : y === bottom ? dy : x === area.x || x === right ? Math.round(dy / 2) : 0),
  } }
}

// Exclude transparent corners from the native HWND too. Leave a pixel for CSS antialiasing.
module.exports.shape = function shape(width, height, edges) {
  const r = Math.min(height <= 48 ? 24 : 26, Math.floor(height / 2), Math.floor(width / 2))
  const rects = []
  for (let y = 0; y < height;) {
    const middle = y >= r && y < height - r
    const band = middle ? height - 2 * r : 1
    const d = r - Math.min(y, height - 1 - y) - .5
    const inset = middle || edges.includes(y < r ? 't' : 'b') ? 0 : Math.floor(r - Math.sqrt(r*r - d*d))
    const left = edges.includes('l') ? 0 : inset
    const right = edges.includes('r') ? 0 : inset
    rects.push({ x: left, y, width: width - left - right, height: band })
    y += band
  }
  return rects
}
