import { rgb, type Color, type PDFDocument, type PDFImage, type PDFPage } from 'pdf-lib'
import { unzlibSync } from 'fflate'
import fontkit from '@pdf-lib/fontkit'
import fontUrl from '@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-400-normal.woff?url'
import type { Cell } from './employeePdfBlocks'
import type { figures, Picture } from './employeePdfFigures'

// Convert the bundled WOFF 1.0 asset to sfnt once. PDF readers require
// unwrapped font data, and subsetting this CJK font drops some glyphs.
function unpackFont(bytes: Uint8Array) {
  const woff = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = woff.getUint16(12)
  const result = new Uint8Array(woff.getUint32(16))
  const out = new DataView(result.buffer)
  out.setUint32(0, woff.getUint32(4))
  out.setUint16(4, count)
  const power = Math.floor(Math.log2(count))
  out.setUint16(6, 16 << power)
  out.setUint16(8, power)
  out.setUint16(10, 16 * count - (16 << power))
  let offset = 12 + count * 16
  for (let i = 0; i < count; i++) {
    const src = 44 + i * 20
    const dest = 12 + i * 16
    const start = woff.getUint32(src + 4)
    const length = woff.getUint32(src + 8)
    const original = woff.getUint32(src + 12)
    out.setUint32(dest, woff.getUint32(src))
    out.setUint32(dest + 4, woff.getUint32(src + 16))
    out.setUint32(dest + 8, offset)
    out.setUint32(dest + 12, original)
    const data = bytes.subarray(start, start + length)
    result.set(length === original ? data : unzlibSync(data), offset)
    offset += (original + 3) & ~3
  }
  return result
}

export const ink = rgb(0.09, 0.16, 0.24)
export const secondary = rgb(0.31, 0.38, 0.46)
export const accent = rgb(0.02, 0.36, 0.42)
export const hairline = rgb(0.82, 0.86, 0.89)
export const pale = rgb(0.95, 0.97, 0.98)

type Fragment = { text: string; width: number } | Picture
type Line = { parts: Fragment[]; height: number }
export type Typesetter = Awaited<ReturnType<typeof typesetter>>

export async function typesetter(pdf: PDFDocument, picture: ReturnType<typeof figures>) {
  const response = await fetch(fontUrl)
  if (!response.ok) throw Error('font')
  pdf.registerFontkit(fontkit)
  // Localized alternate digits following Latin letters (e.g. V52) have no
  // ToUnicode entry in the embedded font. Keep the searchable base glyphs.
  const font = await pdf.embedFont(unpackFont(new Uint8Array(await response.arrayBuffer())), { features: { locl: false } })
  const chars = new Set(font.getCharacterSet())
  const widths = new Map<string, number>()
  const symbols = new Map<string, PDFImage>()
  async function symbol(char: string) {
    const old = symbols.get(char)
    if (old) return old
    const tile = document.createElement('canvas')
    tile.width = tile.height = 64
    const ctx = tile.getContext('2d')!
    ctx.font = '54px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(char, 32, 51, 64)
    const image = await pdf.embedPng(tile.toDataURL())
    symbols.set(char, image)
    return image
  }

  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
  function* graphemes(text: string) {
    if (!/[\p{Mark}\u200d\ud800-\udfff]|[\u{10000}-\u{10ffff}]/u.test(text)) { yield* text; return }
    for (const part of segmenter.segment(text)) yield part.segment
  }
  const known = (char: string) => char.length === 1 && chars.has(char.codePointAt(0)!)
  const widthOf = (char: string, size: number) => {
    if (!widths.has(char)) widths.set(char, known(char) ? font.widthOfTextAtSize(char, 1) : 1)
    return widths.get(char)! * size
  }
  function measure(value: string, size: number) {
    let total = 0
    for (const c of graphemes(value)) total += widthOf(c, size)
    return total
  }
  function shorten(value: string, size: number, limit: number) {
    const text = value.replace(/[\x00-\x1f\x7f]/g, ' ')
    if (measure(text, size) <= limit) return text
    let result = '', used = widthOf('…', size)
    for (const c of graphemes(text)) {
      used += widthOf(c, size)
      if (used > limit) break
      result += c
    }
    return result + '…'
  }
  async function put(page: PDFPage, value: string, x: number, y: number, size: number, color: Color = ink) {
    let run = '', start = x
    const flush = () => {
      if (run) page.drawText(run, { x: start, y, font, size, color })
      run = ''
    }
    for (const c of graphemes(value)) {
      const w = widthOf(c, size)
      if (known(c)) run += c
      else {
        flush()
        page.drawImage(await symbol(c), { x, y: y - size * 0.18, width: w, height: size })
        start = x + w
      }
      x += w
    }
    flush()
  }
  async function wrap(content: Cell, size: number, width: number) {
    const lines: Line[] = []
    const row = (): Line => ({ height: size * 1.55, parts: [] })
    let line = row(), used = 0
    const next = () => { lines.push(line); line = row(); used = 0 }
    for (const run of typeof content === 'string' ? [content] : content) {
      if (typeof run !== 'string') {
        const formula = await picture('inline', run.math, width)
        if (formula) {
          if (used && used + formula.width > width) next()
          line.parts.push(formula)
          line.height = Math.max(line.height, formula.height + 3)
          used += formula.width
          continue
        }
      }
      const text = typeof run === 'string' ? run : '$' + run.math + '$'
      for (const char of graphemes(text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ''))) {
        if (char === '\n') { next(); continue }
        const w = widthOf(char, size)
        if (used + w > width) next()
        const last = line.parts.at(-1)
        if (last && 'text' in last) { last.text += char; last.width += w }
        else line.parts.push({ text: char, width: w })
        used += w
      }
    }
    next()
    return lines
  }
  async function write(page: PDFPage, line: Line, x: number, top: number, size: number, color = ink) {
    for (const part of line.parts) {
      const middle = top - line.height / 2
      if ('image' in part) page.drawImage(part.image, { x, y: middle - part.height / 2, width: part.width, height: part.height })
      else await put(page, part.text, x, middle - size * 0.34, size, color)
      x += part.width
    }
  }
  return { put, wrap, write, measure, shorten }
}
