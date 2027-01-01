import { rgb, type PDFPage, type RGB } from 'pdf-lib'
import { unitOf, type ChartSpec } from '@/components/ai-content/chartData'
import { accent, hairline, ink, pale, secondary } from './employeePrintColors'
import type { Typesetter } from './employeePdfText'

// The first five print inks keep the series order of the interactive legend.
// They are stable on white paper regardless of the current screen theme.
const inks = [
  rgb(0.09, 0.38, 0.70), rgb(0.85, 0.43, 0.03), rgb(0.03, 0.52, 0.36),
  rgb(0.45, 0.30, 0.72), rgb(0.77, 0.21, 0.36), rgb(0.16, 0.59, 0.68),
  rgb(0.54, 0.38, 0.24), rgb(0.68, 0.54, 0.05), rgb(0.25, 0.42, 0.19),
  rgb(0.65, 0.33, 0.62), rgb(0.30, 0.35, 0.43), rgb(0.73, 0.33, 0.22),
]

export function axis(values: number[]) {
  const low = Math.min(0, ...values), high = Math.max(0, ...values)
  const range = high - low || 1
  const order = 10 ** Math.floor(Math.log10(range / 4)) || Number.MIN_VALUE
  const step = [1, 2, 2.5, 5, 10].map(n => n * order).find(n => n >= range / 4) ?? range
  const first = Math.floor(low / step), last = Math.ceil(high / step) || (low ? 0 : 4)
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step)
  return { ticks, ratio: (value: number) => (value / step - first) / (last - first) }
}

// Shared vector geometry for PDF and the browser canvas used in Word and PNG.
type Point = { x: number; y: number }
export type PlotSurface = {
  drawRectangle(options: Point & { width: number; height: number; color: RGB }): void
  drawLine(options: { start: Point; end: Point; thickness: number; color: RGB }): void
  drawCircle(options: Point & { size: number; color: RGB; borderColor?: RGB; borderWidth?: number }): void
  drawSvgPath(path: string, options: Point & { color: RGB; opacity?: number }): void
}
type Plot<Page> = { height: number; draw: (page: Page, top: number) => Promise<void> }
type Labels<Page> = Pick<Typesetter, 'measure' | 'shorten'> & {
  put(page: Page, value: string, x: number, y: number, size: number, color?: RGB): Promise<void>
}
export function plots<Page extends PlotSurface = PDFPage>(spec: ChartSpec, left: number, width: number, type: Labels<Page>): Plot<Page>[] {
  const { put, measure, shorten } = type
  const unit = unitOf(spec)
  const total = spec.points.length
  const panels: Plot<Page>[] = []
  if (spec.type === 'metric' || spec.type === 'progress') {
    const points = spec.points
    for (let from = 0; from < total; from += 12) {
      const section = points.slice(from, from + 12)
      const col = section.length === 1 ? width : width / 2
      panels.push({ height: Math.ceil(section.length / 2) * 52, async draw(page, top) {
        for (const [i, point] of section.entries()) {
          const x = left + i % 2 * col, y = top - Math.floor(i / 2) * 52
          await put(page, shorten(point.label, 10, col - 16), x, y - 11, 10, secondary)
          await put(page, shorten(point.value + unit, 15, col - 12), x, y - 31, 15, accent)
          if (spec.type === 'progress') {
            page.drawRectangle({ x, y: y - 42, width: col - 12, height: 4, color: hairline })
            page.drawRectangle({ x, y: y - 42, width: (col - 12) * point.value / 100, height: 4, color: inks[0] })
          }
        }
      } })
    }
    return panels
  }
  if (spec.type === 'pie' || spec.type === 'donut') {
    const sum = spec.points.reduce((n, p) => n + p.value, 0)
    const height = Math.max(174, total * 17 + 8)
    return [{ height, async draw(page, top) {
      const cx = left + 95, cy = top - height / 2, radius = 78
      let angle = -Math.PI / 2
      for (const [i, point] of spec.points.entries()) {
        const share = point.value / sum
        const sweep = share * 2 * Math.PI
        const color = inks[i]
        if (share === 1) page.drawCircle({ x: cx, y: cy, size: radius, color })
        else if (share > 0) {
          const steps = Math.ceil(share * 180)
          let path = 'M 0 0'
          for (let n = 0; n <= steps; n++) {
            const a = angle + sweep * n / steps
            path += ' L ' + (Math.cos(a) * radius).toFixed(3) + ' ' + (Math.sin(a) * radius).toFixed(3)
          }
          page.drawSvgPath(path + ' Z', { x: cx, y: cy, color })
        }
        angle += sweep
        const x = left + 205, y = cy + total * 8.5 - 12 - i * 17
        page.drawCircle({ x, y: y + 3, size: 3.5, color })
        const number = shorten(String(point.value) + unit, 9, 154)
        const end = left + width - 4 - measure(number, 9)
        await put(page, shorten(point.label, 9, end - x - 20), x + 10, y, 9)
        await put(page, number, end, y, 9, ink)
      }
      if (spec.type === 'donut') page.drawCircle({ x: cx, y: cy, size: radius * 0.55, color: rgb(1, 1, 1) })
    } }]
  }

  const series = spec.version === 2 ? spec.series : []
  const matrix = spec.points.map(p => 'values' in p ? p.values : [p.value])
  const { ticks, ratio } = axis(matrix.flat())
  const legend: { x: number; y: number; label: string }[] = []
  let x = 6, y = 0
  for (const label of series) {
    const slot = measure(label, 9) + 27
    if (x + slot > width) { x = 6; y += 16 }
    legend.push({ x: x + left, y: y + 10, label })
    x += slot
  }
  const legendHeight = series.length ? y + 25 : 0
  const labels = ticks.map(tick => String(Number(tick.toPrecision(6))))
  const start = left + Math.max(...labels.map(label => measure(label, 8))) + 12
  const right = left + width - 4
  const plotWidth = right - start
  const depth = 142
  const count = matrix[0].length
  // Separate dense groups into readable panels, always using the global axis.
  const limit = spec.type === 'bar' ? Math.floor(plotWidth / (count * 5 + 8)) : total
  const perPanel = Math.ceil(total / Math.ceil(total / limit))
  for (let from = 0; from < total; from += perPanel) {
    const rows = matrix.slice(from, from + perPanel)
    panels.push({ height: depth + legendHeight + 33, async draw(page, top) {
      for (const [s, key] of legend.entries()) {
        page.drawRectangle({ x: key.x, y: top - key.y, width: 9, height: 7, color: inks[s] })
        await put(page, key.label, key.x + 13, top - key.y, 9)
      }
      const bottom = top - legendHeight - depth - 6
      const lineAt = (v: number) => bottom + ratio(v) * depth
      for (const [i, tick] of ticks.entries()) {
        const y = lineAt(tick)
        page.drawLine({ start: { x: start, y }, end: { x: right, y }, thickness: tick ? 0.7 : 1, color: tick ? hairline : secondary })
        await put(page, labels[i], start - measure(labels[i], 8) - 6, y - 3, 8, secondary)
      }
      const step = plotWidth / rows.length
      const stride = Math.ceil(42 / step)
      const center = (i: number) => start + (i + 0.5) * step
      let previousEnd = start - 4
      for (let i = 0; i < rows.length; i++) {
        if (i % stride && i !== rows.length - 1) continue
        const label = shorten(spec.points[from + i].label, 8, step * stride - 4)
        const w = measure(label, 8)
        const x = Math.min(right - w, Math.max(start, center(i) - w / 2))
        if (x < previousEnd + 4) continue
        await put(page, label, x, bottom - 15, 8, secondary)
        previousEnd = x + w
      }
      const baseline = lineAt(0)
      const bar = Math.min(44, step * 0.74 / count)
      for (let s = 0; s < count; s++) {
        const color = inks[s]
        const points = rows.map((row, i) => ({ x: center(i), y: lineAt(row[s]) }))
        if (spec.type === 'area' && rows.length > 1) {
          const path = points.map(p => 'L ' + p.x.toFixed(3) + ' ' + (baseline - p.y).toFixed(3)).join(' ')
          page.drawSvgPath('M ' + points[0].x + ' 0 ' + path + ' L ' + points.at(-1)!.x + ' 0 Z',
            { x: 0, y: baseline, color, opacity: 0.15 })
        }
        for (const [i, p] of points.entries()) {
          if (spec.type === 'bar') {
            page.drawRectangle({ x: p.x + (s - count / 2) * bar, y: Math.min(baseline, p.y),
              width: bar * 0.92, height: Math.abs(p.y - baseline), color })
          } else {
            if (i) page.drawLine({ start: points[i - 1], end: p, thickness: 1.6, color })
            page.drawCircle({ ...p, size: rows.length > 32 ? 1.5 : 2.6, color, borderColor: pale, borderWidth: 0.6 })
          }
        }
      }
    } })
  }
  return panels
}
