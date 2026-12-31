import { printBlocks, type PrintBlock } from './employeePdfBlocks'
import { grayscale, PDFDocument, type PDFImage } from 'pdf-lib'
import { unzlibSync } from 'fflate'
import fontkit from '@pdf-lib/fontkit'
import fontUrl from '@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-400-normal.woff?url'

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

type PdfEntry = { text: string; question?: string }

export function transcriptPdf(title: string, blocks: PdfEntry[]) {
  return createPdf(title, blocks)
}

export function reportPdf(title: string, markdown: string, evidence?: { question?: string; summary: string }) {
  return createPdf(title, [{ text: markdown, question: evidence?.question }], true, evidence?.summary)
}

async function createPdf(title: string, blocks: PdfEntry[], report = false, summary?: string) {
  const response = await fetch(fontUrl)
  if (!response.ok) throw Error('font')
  const pdf = await PDFDocument.create()
  pdf.setTitle(title)
  pdf.registerFontkit(fontkit)
  const font = await pdf.embedFont(unpackFont(new Uint8Array(await response.arrayBuffer())))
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

  const margin = 46
  let page = pdf.addPage()
  let y = page.getHeight() - 64
  const right = page.getWidth() - margin
  const width = right - margin
  const ensure = (height: number) => {
    if (y >= margin + height) return
    page = pdf.addPage()
    y = page.getHeight() - 54
  }
  const known = (char: string) => chars.has(char.codePointAt(0)!)
  const measure = (char: string, size: number) => {
    if (!widths.has(char)) widths.set(char, known(char) ? font.widthOfTextAtSize(char, 1) : 1)
    return widths.get(char)! * size
  }
  const wrap = (value: string, size: number, max: number) => {
    const lines: string[] = []
    let line = '', used = 0
    for (const char of value.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')) {
      const w = char === '\n' ? 0 : measure(char, size)
      if (char === '\n' || used + w > max) {
        lines.push(line)
        line = ''
        used = 0
        if (char === '\n') continue
      }
      line += char
      used += w
    }
    lines.push(line)
    return lines
  }
  const draw = async (line: string, x: number, size: number, shade: number) => {
    let start = x, run = ''
    const flush = () => {
      if (run) page.drawText(run, { x: start, y, font, size, color: grayscale(shade) })
      run = ''
    }
    for (const char of line) {
      const w = measure(char, size)
      if (known(char)) run += char
      else {
        flush()
        page.drawImage(await symbol(char), { x, y: y - 2, width: w, height: size })
        start = x + w
      }
      x += w
    }
    flush()
  }
  const table = async (rows: string[][]) => {
    const count = rows.reduce((n, row) => Math.max(n, row.length), 0)
    if (!count) return
    // Very wide tables use labelled records instead of unreadably thin columns.
    if (count > 8) {
      for (const row of rows.slice(rows.length > 1 ? 1 : 0)) {
        for (const [i, cell] of row.entries()) {
          await render({ kind: 'text', text: (rows[0][i] || String(i + 1)) + '　' + cell })
        }
        y -= 6
      }
      return
    }
    const column = width / count
    const wrapped = rows.map(row => row.map(text => wrap(text, 10, column - 12)))
    const line = async (cells: string[][], index: number, header: boolean) => {
      for (let i = 0; i < count; i++) {
        const x = margin + i * column
        page.drawRectangle({ x, y: y - 5, width: column, height: 18, color: grayscale(header ? 0.90 : 0.99),
          borderColor: grayscale(0.80), borderWidth: 0.45 })
        await draw(cells[i]?.[index] ?? '', x + 6, 10, 0.12)
      }
      y -= 18
    }
    const headerHeight = Math.max(...wrapped[0].map(cell => cell.length))
    ensure(Math.min(12, headerHeight + 1) * 18)
    for (const [r, row] of wrapped.entries()) {
      const height = Math.max(...row.map(cell => cell.length))
      for (let i = 0; i < height; i++) {
        if (y < margin + 6) {
          ensure(6)
          if (r && headerHeight <= 4)
            for (let j = 0; j < headerHeight; j++) await line(wrapped[0], j, true)
        }
        await line(row, i, r === 0)
      }
    }
    y -= 8
  }
  const render = async (block: PrintBlock): Promise<void> => {
    if (block.kind === 'table') return table(block.rows)
    const { kind, text } = block
    const size = { title: 18, speaker: 10, heading: 14, text: 11, quote: 10, code: 10 }[kind]
    const step = size * 1.6
    const inset = Math.min(block.depth ?? 0, 6) * 13
    const pad = kind === 'code' || kind === 'quote' ? 9 : 0
    const lines = wrap(text, size, width - inset - pad * 2)
    if (kind === 'speaker' || kind === 'heading') y -= 8
    ensure(kind === 'speaker' || kind === 'heading' ? step + 26 : step)
    if (kind === 'speaker') page.drawLine({ start: { x: margin, y: y + 14 }, end: { x: right, y: y + 14 }, thickness: 0.6, color: grayscale(0.8) })
    for (const line of lines) {
      ensure(5)
      if (kind === 'code' || kind === 'quote') page.drawRectangle({
        x: margin + inset, y: y - 4, width: kind === 'quote' ? 2 : width - inset, height: step,
        color: grayscale(kind === 'quote' ? 0.6 : 0.95),
      })
      await draw(line, margin + inset + pad, size, kind === 'speaker' || kind === 'quote' ? 0.34 : 0.10)
      y -= step
    }
    y -= 5
  }
  if (report) {
    for (const block of printBlocks(blocks[0].text, blocks[0].question)) await render(block)
    if (summary) await render({ kind: 'quote', text: '报告来源 · ' + summary })
  } else {
    await render({ kind: 'title', text: blocks[0].text.replace(/^# /, '') })
    for (const { text: message, question } of blocks.slice(1)) {
      const split = message.indexOf('\n')
      await render({ kind: 'speaker', text: message.slice(0, split) })
      const content = message.slice(split + 1)
      for (const block of printBlocks(content, question)) await render(block)
    }
  }
  const pages = pdf.getPages()
  pages.forEach((p, i) => p.drawText((i + 1) + ' / ' + pages.length, { x: right - 36, y: 24, size: 9, font }))
  return new Blob([new Uint8Array(await pdf.save())], { type: 'application/pdf' })
}
