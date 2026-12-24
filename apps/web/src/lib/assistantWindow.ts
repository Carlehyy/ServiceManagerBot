export const ratios = { free: 0, '3:4': 3 / 4, '1:1': 1, '4:3': 4 / 3 }
export type Ratio = keyof typeof ratios
export type Bounds = { width: number; height: number }
export type WindowBox = Bounds & { left: number; top: number; ratio: Ratio }
export type Gesture = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'

const margin = 16
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function readWindowBox(raw: string | null): WindowBox | null {
  if (!raw) return null
  try {
    const { width, height, left, top, ratio } = JSON.parse(raw)
    if ([width, height, left, top].every(Number.isFinite) && width > 0 && height > 0 &&
        typeof ratio === 'string' && Object.hasOwn(ratios, ratio)) {
      return { width, height, left, top, ratio: ratio as Ratio }
    }
  } catch { /* Ignore damaged browser preferences. */ }
  return null
}

// Do not offer presets that would hide the toolbar or composer on this viewport.
export function fitsRatio(ratio: Ratio, view: Bounds) {
  const r = ratios[ratio]
  return !r || Math.min(view.width - 2 * margin, (view.height - 2 * margin) * r) >= Math.max(352, 340 * r)
}

export function fitWindow(box: WindowBox | null, view: Bounds): WindowBox {
  const maxW = Math.max(1, view.width - 2 * margin)
  const maxH = Math.max(1, view.height - 2 * margin)
  const ratio = box && fitsRatio(box.ratio, view) ? box.ratio : 'free'
  const r = ratios[ratio]
  let width = clamp(box?.width ?? 416, 352, maxW)
  let height = clamp(box?.height ?? 640, 340, maxH)
  if (r) {
    width = clamp(width, Math.max(352, 340 * r), Math.min(maxW, maxH * r))
    height = width / r
  }
  const left = clamp(box?.left ?? maxW, margin, margin + maxW - width)
  const top = clamp(box?.top ?? maxH, margin, margin + maxH - height)
  return { width, height, left, top, ratio }
}

export function dragWindow(box: WindowBox, view: Bounds, gesture: Gesture, dx: number, dy: number): WindowBox {
  if (gesture === 'move') return fitWindow({ ...box, left: box.left + dx, top: box.top + dy }, view)
  const x = gesture.includes('w') ? -1 : gesture.includes('e') ? 1 : 0
  const y = gesture.includes('n') ? -1 : gesture.includes('s') ? 1 : 0
  const right = box.left + box.width
  const bottom = box.top + box.height
  // Clamp against the fixed opposite edge before applying the aspect ratio.
  const maxW = (x < 0 ? right : view.width - (x ? box.left : margin)) - margin
  const maxH = (y < 0 ? bottom : view.height - (y ? box.top : margin)) - margin
  const r = ratios[box.ratio]
  let width = clamp(box.width + x * dx, 352, maxW)
  let height = clamp(box.height + y * dy, 340, maxH)
  if (r) {
    const delta = Math.abs(y * dy) > Math.abs(x * dx) ? y * dy * r : x * dx
    width = clamp(box.width + delta, Math.max(352, 340 * r), Math.min(maxW, maxH * r))
    height = width / r
  }
  // A locked single edge grows around the perpendicular midpoint until it hits a boundary.
  const left = x < 0 ? right - width : x ? box.left : box.left + (box.width - width) / 2
  const top = y < 0 ? bottom - height : y ? box.top : box.top + (box.height - height) / 2
  return fitWindow({ ...box, left, top, width, height }, view)
}
