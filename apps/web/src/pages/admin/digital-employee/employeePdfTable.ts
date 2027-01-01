import type { PDFPage } from 'pdf-lib'
import type { Cell } from './employeePdfBlocks'
import { accent, hairline, ink, pale } from './employeePrintColors'
import type { Typesetter } from './employeePdfText'

export type Band = { height: number; draw: (page: PDFPage, top: number) => Promise<void> }
export type Section = Band & { repeat?: Band; keepNext?: boolean; heading?: string; newPage?: boolean }

// Wide tables repeat the identifying column alongside each group of columns.
export function splitColumns(rows: Cell[][]) {
  let count = 0
  for (const row of rows) count = Math.max(count, row.length)
  if (count <= 8) return [rows]
  const groups: Cell[][][] = []
  for (let i = 1; i < count; i += 7) groups.push(rows.map(row => [row[0] ?? '', ...row.slice(i, i + 7)]))
  return groups
}

export async function tableSections(rows: Cell[][], left: number, width: number, type: Typesetter) {
  const result: Section[] = []
  for (const group of splitColumns(rows)) {
    const count = group.reduce((n, row) => Math.max(n, row.length), 0)
    if (!count) continue
    const size = count > 5 ? 9 : 10
    const col = width / count
    const wrap = (row: Cell[]) => Promise.all(row.map(cell => type.wrap(cell, size, col - 14)))
    type Columns = Awaited<ReturnType<typeof wrap>>
    function bands(cells: Columns, header: boolean, odd = false) {
      const parts: Band[] = []
      const lines = Math.max(1, ...cells.map(cell => cell.length))
      let start = 0
      while (start < lines) {
        const first = start, heights: number[] = []
        let height = 10
        // Keep ordinary rows together. A single oversized row continues by
        // aligned lines so each fragment still fits below a repeated header.
        while (start < lines) {
          const h = Math.max(size * 1.55, ...cells.map(c => c[start]?.height ?? 0))
          if (height + h > 525) break
          height += h
          heights.push(h)
          start++
        }
        parts.push({ height, async draw(page, top) {
          if (header || odd) page.drawRectangle({ x: left, y: top - height, width, height, color: pale })
          page.drawLine({ start: { x: left, y: top - height }, end: { x: left + width, y: top - height },
            thickness: header ? 1 : 0.45, color: header ? accent : hairline })
          let y = top - 5
          for (const [offset, lineHeight] of heights.entries()) {
            for (const [i, cell] of cells.entries()) {
              const line = cell[first + offset]
              if (line) await type.write(page, line, left + i * col + 7, y, size, header ? accent : ink)
            }
            y -= lineHeight
          }
        } })
      }
      return parts
    }
    const head = bands(await wrap(group[0]), true)
    // An unusually tall header is itself content. Show it in full, followed
    // by numbered columns on subsequent pages rather than overflowing paper.
    const compact = head.length === 1 && head[0].height <= 160
    const repeat = compact ? head[0] : bands(await wrap(Array.from({ length: count }, (_, i) => '列 ' + (i + 1))), true)[0]
    if (!compact) result.push(...head)
    result.push({ ...repeat, keepNext: group.length > 1 })
    for (let i = 1; i < group.length; i++) {
      for (const row of bands(await wrap(group[i]), false, i % 2 === 0)) result.push({ ...row, repeat })
    }
    result.at(-1)!.height += 12
  }
  return result
}
