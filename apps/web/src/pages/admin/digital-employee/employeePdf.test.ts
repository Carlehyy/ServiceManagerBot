import { describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { printBlocks } from './employeePdfBlocks'
import { axis, plots } from './employeePdfChart'
import { splitColumns } from './employeePdfTable'

describe('printable content', () => {
  it('retains formulas inside text and table cells while keeping currency and code literal', () => {
    const blocks = printBlocks([
      '## 交付', '', '预算 $5 到 $10，指标 \\(x^2\\)。', '',
      '| 项目 | 比例 |', '| --- | --- |', '| 甲 | $a/b$ |', '',
      '\\[\\frac{1}{2}\\]', '', '~~~txt', '$x$ 与 \\(y\\)', '~~~',
    ].join('\n'))
    expect(blocks).toMatchObject([
      { kind: 'heading', level: 2, text: '交付' },
      { kind: 'text', text: '预算 $5 到 $10，指标 $x^2$。', runs: expect.arrayContaining([{ math: 'x^2' }]) },
      { kind: 'table', rows: [['项目', '比例'], ['甲', [{ math: 'a/b' }]]] },
      { kind: 'math', text: '\\frac{1}{2}' },
      { kind: 'code', text: '$x$ 与 \\(y\\)' },
    ])
  })

  it('keeps diagram source and readable image labels, discards active content and remote images', () => {
    const blocks = printBlocks('~~~mermaid\nflowchart LR\nA-->B\n~~~\n\n![说明](https://example.org/remote)\n\n<script>no</script><svg>no</svg>')
    expect(blocks).toMatchObject([{ kind: 'mermaid', text: 'flowchart LR\nA-->B' }, { kind: 'text', text: '说明' }])
  })

  it('repeats the identifying column and loses no data when a wide table is split', () => {
    const rows = [Array.from({ length: 16 }, (_, i) => '列' + i), Array.from({ length: 16 }, (_, i) => '数值' + i)]
    const groups = splitColumns(rows)
    expect(groups.map(g => g[0].length)).toEqual([8, 8, 2])
    for (const [i, row] of rows.entries()) {
      expect(groups.every(g => g[i][0] === row[0])).toBe(true)
      expect(groups.flatMap(g => g[i].slice(1))).toEqual(row.slice(1))
    }
  })
})

describe('printed plots', () => {
  it.each([[0, 0], [-73, -1], [-0.1, 0.2], [0, 1e12], [0, Number.MIN_VALUE]])('fits %s and %s including the zero line', (low, high) => {
    const { ratio, ticks } = axis([low, high])
    expect(ticks).toContain(0)
    expect(ratio(low)).toBeGreaterThanOrEqual(0)
    expect(ratio(high)).toBeLessThanOrEqual(1)
    expect(ratio(ticks.at(-1)!)).toBeCloseTo(1)
  })

  it('prints all 300 bars across panels with a common vertical scale and a shared baseline', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage()
    const rect = vi.spyOn(page, 'drawRectangle')
    const type = { put: async () => {}, measure: (s: string) => s.length * 8, shorten: (s: string) => s }
    const panels = plots({
      title: '全部系列', type: 'bar', version: 2, series: ['甲', '乙', '丙', '丁', '戊'],
      points: Array.from({ length: 60 }, (_, i) => ({ label: String(i), values: [-5, 5, 0, i, -i] })),
    }, 48, 499, type)
    expect(panels.length).toBeGreaterThan(1)
    const bars = []
    for (const panel of panels) {
      rect.mockClear()
      await panel.draw(page, 770)
      bars.push(...rect.mock.calls.map(([r]) => r!).filter(r => r.width !== 9).sort((a, b) => a.x! - b.x!))
    }
    expect(bars).toHaveLength(300)
    for (let i = 0; i < bars.length; i += 5) {
      expect(bars[i].height).toBeCloseTo(bars[1].height!)
      expect(bars[i].y! + bars[i].height!).toBeCloseTo(bars[i + 1].y!)
      expect(bars[i + 2].height).toBe(0)
    }
  })
})
