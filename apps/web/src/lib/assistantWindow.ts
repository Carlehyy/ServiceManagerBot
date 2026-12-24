export const ratios = { free: 0, '3:4': 3 / 4, '1:1': 1, '4:3': 4 / 3 }
export type Ratio = keyof typeof ratios
export type Bounds = { width: number; height: number }
export type WindowBox = Bounds & { left: number; top: number; ratio: Ratio }
export type Gesture = 'move' | 'nw' | 'se'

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
  const reverse = gesture === 'nw'
  const sign = reverse ? -1 : 1
  const r = ratios[box.ratio]
  const width = box.width + sign * (r && Math.abs(dy) > Math.abs(dx) ? dy * r : dx)
  const next = fitWindow({ ...box, width, height: box.height + sign * dy }, view)
  // Keep the opposite corner still until the dragged edge reaches the viewport.
  return reverse ? fitWindow({ ...next, left: box.left + box.width - next.width, top: box.top + box.height - next.height }, view) : next
}
