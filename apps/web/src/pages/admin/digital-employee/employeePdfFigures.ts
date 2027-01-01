import type { PDFDocument, PDFImage } from 'pdf-lib'

export type Picture = { image: PDFImage; width: number; height: number }

// Only the existing diagram worker or the local KaTeX renderer can supply an
// image. Never interpret a URL, SVG, or image supplied in a message as a source.
export function diagram(source: string) {
  return new Promise<string | undefined>(resolve => {
    const worker = new Worker(new URL('../../../components/diagram/flowchart.worker.ts', import.meta.url), { type: 'module' })
    const finish = (src?: string) => {
      clearTimeout(timer)
      worker.terminate()
      resolve(src)
    }
    const timer = window.setTimeout(() => finish(), 6000)
    worker.onmessage = event => finish(event.data?.src)
    worker.onerror = () => finish()
    worker.postMessage({ source, chat: true, preview: false })
  })
}

async function raster(pdf: PDFDocument, src: string, maxWidth: number, maxHeight: number, scale: number) {
  const image = new Image()
  image.src = src
  await image.decode()
  if (!image.naturalWidth || !image.naturalHeight) return
  const ratio = Math.min(scale, maxWidth / image.naturalWidth, maxHeight / image.naturalHeight)
  if (ratio < scale * 0.32) return // keep readable code instead of an illegible thumbnail
  const width = image.naturalWidth * ratio, height = image.naturalHeight * ratio
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(width * 4)
  canvas.height = Math.ceil(height * 4)
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  return { image: await pdf.embedPng(canvas.toDataURL()), width, height }
}

export function figures(pdf: PDFDocument) {
  const cache = new Map<string, Picture | undefined>()
  return async (kind: 'math' | 'mermaid' | 'inline', text: string, width: number) => {
    const key = JSON.stringify([kind, text, width])
    if (cache.has(key)) return cache.get(key)
    let picture: Picture | undefined
    try {
      if (kind === 'mermaid') {
        const src = await diagram(text)
        if (src) picture = await raster(pdf, src, width, 500, 0.85)
      } else if (text.length <= 4096) {
        const { equation } = await import('./employeePdfMath')
        const display = kind === 'math'
        const src = await equation(text, display)
        picture = await raster(pdf, src, width, display ? 180 : 45, display ? 0.38 : 0.30)
      }
    } catch { /* Fall back per block. A broken figure must not lose the rest of a report. */ }
    cache.set(key, picture)
    return picture
  }
}
