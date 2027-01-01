import type { RGB } from 'pdf-lib'
import { unitOf, type ChartSpec } from '@/components/ai-content/chartData'
import { plots, type PlotSurface } from '@/pages/admin/digital-employee/employeePdfChart'
import { ink, secondary } from '@/pages/admin/digital-employee/employeePrintColors'

export type Picture = { blob: Blob; width: number; height: number }

function canvas(width: number, height: number, factor: number) {
  if (!(width > 0 && height > 0)) throw Error('Empty figure')
  const scale = Math.min(factor, 8192 / width, 8192 / height, Math.sqrt(16000000 / (width * height)))
  const el = document.createElement('canvas')
  el.width = Math.ceil(width * scale)
  el.height = Math.ceil(height * scale)
  const ctx = el.getContext('2d')!
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, el.width, el.height)
  ctx.scale(scale, scale)
  return {
    ctx,
    async picture(): Promise<Picture> {
      const blob = await new Promise<Blob>((resolve, reject) =>
        el.toBlob(data => data ? resolve(data) : reject(Error('PNG encoding failed')), 'image/png'))
      el.width = el.height = 0
      return { blob, width, height }
    },
  }
}

// Sources are produced by our diagram worker, KaTeX or serialized Recharts
// surface. Never load a file or URL from user text into this canvas.
export async function raster(src: string) {
  if (!src.startsWith('data:image/svg+xml;')) throw Error('Expected a local SVG')
  const image = new Image()
  image.src = src
  await image.decode()
  const { naturalWidth: width, naturalHeight: height } = image
  const { ctx, picture } = canvas(width, height, Math.max(3, 1400 / Math.max(width, height)))
  ctx.drawImage(image, 0, 0, width, height)
  return picture()
}

const paint = ({ red, green, blue }: RGB) =>
  'rgb(' + [red, green, blue].map(c => Math.round(c * 255)).join(',') + ')'

// Adapt the same vector layout as the print view. PDF coordinates increase
// upwards, while a browser canvas increases downwards.
function surface(ctx: CanvasRenderingContext2D): PlotSurface {
  return {
    drawRectangle({ x, y, width, height, color }) {
      ctx.fillStyle = paint(color)
      ctx.fillRect(x, -y - height, width, height)
    },
    drawLine({ start, end, thickness, color }) {
      ctx.beginPath()
      ctx.moveTo(start.x, -start.y)
      ctx.lineTo(end.x, -end.y)
      ctx.lineWidth = thickness
      ctx.strokeStyle = paint(color)
      ctx.stroke()
    },
    drawCircle({ x, y, size, color, borderColor, borderWidth }) {
      ctx.beginPath()
      ctx.arc(x, -y, size, 0, 2 * Math.PI)
      ctx.fillStyle = paint(color)
      ctx.fill()
      if (borderWidth && borderColor) {
        ctx.lineWidth = borderWidth
        ctx.strokeStyle = paint(borderColor)
        ctx.stroke()
      }
    },
    drawSvgPath(path, { x, y, color, opacity }) {
      ctx.save()
      ctx.translate(x, -y)
      ctx.globalAlpha = opacity ?? 1
      ctx.fillStyle = paint(color)
      ctx.fill(new Path2D(path))
      ctx.restore()
    },
  }
}

export async function chartImage(spec: ChartSpec, source: string) {
  const width = 560
  const face = (size: number) => size + 'px system-ui, sans-serif'
  const measureCtx = document.createElement('canvas').getContext('2d')!
  const measure = (s: string, size: number) => {
    measureCtx.font = face(size)
    return measureCtx.measureText(s).width
  }
  const shorten = (s: string, size: number, limit: number) => {
    if (measure(s, size) <= limit) return s
    let line = ''
    for (const char of s) {
      if (measure(line + char + '…', size) > limit) break
      line += char
    }
    return line + '…'
  }
  const panels = plots<PlotSurface>(spec, 22, width - 44, {
    measure, shorten,
    async put(_, value, x, y, size, color = ink) {
      ctx.fillStyle = paint(color)
      ctx.font = face(size)
      ctx.fillText(value, x, -y)
    },
  })
  const title = ['']
  for (const char of spec.title) {
    if (measure(title.at(-1) + char, 16) > width - 56) title.push('')
    title[title.length - 1] += char
  }
  const start = 47 + title.length * 21
  const { ctx, picture } = canvas(width, start + panels.reduce((n, p) => n + p.height + 10, 0), 3)
  ctx.fillStyle = paint(ink)
  ctx.font = '600 ' + face(16)
  title.forEach((line, i) => ctx.fillText(line, 22, 28 + 21 * i))
  ctx.fillStyle = paint(secondary)
  ctx.font = face(10)
  const unit = unitOf(spec)
  ctx.fillText(source + (unit ? '    ·    单位 ' + unit : ''), 22, start - 19)
  const page = surface(ctx)
  let y = start
  for (const panel of panels) {
    await panel.draw(page, -y)
    y += panel.height + 10
  }
  return picture()
}
