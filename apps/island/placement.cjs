// Anchor is always the top-left of the collapsed pill, in screen DIP coordinates.
module.exports = function placement(area, anchor, open) {
  const clamp = (v, min, max) => Math.round(Math.max(min, Math.min(max, v)))
  const w = Math.min(232, area.width)
  const h = Math.min(48, area.height)
  const right = area.x + area.width
  const bottom = area.y + area.height
  const x = clamp(anchor?.x ?? area.x + (area.width - w) / 2, area.x, right - w)
  const y = clamp(anchor?.y ?? area.y + 6, area.y, bottom - h)
  const width = open ? Math.min(450, area.width) : w
  const height = open ? Math.min(704, area.height) : h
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
