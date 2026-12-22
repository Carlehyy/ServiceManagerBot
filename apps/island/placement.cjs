// Anchor is always the top-left of the collapsed pill, in screen DIP coordinates.
module.exports = function placement(area, anchor, open, size) {
  const clamp = (v, min, max) => Math.round(Math.max(min, Math.min(max, v)))
  const w = Math.min(232, area.width)
  const h = Math.min(48, area.height)
  const right = area.x + area.width
  const bottom = area.y + area.height
  const x = clamp(anchor?.x ?? area.x + (area.width - w) / 2, area.x, right - w)
  const y = clamp(anchor?.y ?? area.y + 6, area.y, bottom - h)
  const valid = v => Number.isSafeInteger(v) && v > 0
  const width = open ? Math.min(area.width, clamp(valid(size?.width) ? size.width : 450, 360, 960)) : w
  const height = open ? Math.min(area.height, Math.max(440, valid(size?.height) ? size.height : 704)) : h
  const above = bottom - y < height && y - area.y > bottom - y - h
  return {
    anchor: { x, y },
    bounds: {
      x: clamp(x + (w - width) / 2, area.x, right - width),
      y: clamp(above ? y + h - height : y, area.y, bottom - height),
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
