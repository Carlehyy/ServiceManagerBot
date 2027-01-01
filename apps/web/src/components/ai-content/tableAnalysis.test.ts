import { describe, expect, it } from 'vitest'
import { analyze, buildPlot, filterError, orderRows, projectRows, selectRows, statistics, type Filter } from './tableAnalysis'
import { serializeTable } from './table'

const table = [
  ['城市', '编号', '金额（元）', '交易日', '占比', '预算'],
  ['杭州', '1002', '1,200.10', '2026/02/28', '60%', '900元'],
  ['上海', '1001', '￥0.20', '2026-01-03', '80%', '500元'],
  ['杭州', '1000', '-0.10', '2026年3月1日', '0%', '100元'],
  ['杭州', '1003', '—', '2026-02-29', '无', '0元'],
]
const { fields, data } = analyze(table)
const [city, id, amount, date, rate, budget] = fields
const filter = (index: number, op: Filter['op'], from = '', to = '') => ({ index, op, from, to })

describe('table analysis', () => {
  it('aligns multi-column ranges, numeric sorting, exact totals, filtered CSV and chart rows', () => {
    const matches = selectRows(data, fields, '杭', [filter(0, 'equal', '杭州'), filter(2, 'gt', '-1'),
      filter(3, 'between', '2026-02-28', '2026-03-01'), filter(4, 'lt', '61%')])
    const sorted = orderRows(matches, fields, { index: 2, desc: false })
    expect(sorted.map(r => r.cells[1])).toEqual(['1000', '1002'])
    expect(statistics(sorted, amount)).toEqual({ count: 2, sum: '1200', min: '-0.1', max: '1200.1', average: '600' })
    expect(serializeTable(projectRows(sorted, [id, amount], table[0]), 'csv')).toBe('\ufeff"编号","金额（元）"\r\n"1000","-0.10"\r\n"1002","1,200.10"')
    expect(buildPlot(sorted, id, [amount], 'bar').matrix).toEqual([['编号', '金额（元）'], ['1000', '-0.1'], ['1002', '1200.1']])
    expect(table[1][1]).toBe('1002')
  })

  it('rejects incompatible filters, impossible dates and partial numeric parsing', () => {
    expect(filterError(date, filter(3, 'between', '2026-02-29', '2026-05-01'))).not.toBe('')
    expect(filterError(amount, filter(2, 'gt', '1件'))).not.toBe('')
    expect(filterError(rate, filter(4, 'between', '10', '5'))).not.toBe('')
    expect(selectRows(data, fields, '', [filter(3, 'invalid')])).toEqual([data[3]])
    expect(statistics(data, id)).toBeUndefined()
    expect(statistics(data, amount)?.sum).toBe('1200.2')
    expect(orderRows(data, fields, { index: 2, desc: true }).at(-1)).toBe(data[3])
    const extra = analyze([['数量'], ['1'], ['1.2.3'], ['12,34'], ['002'], ['=SUM(1,2)'], ['NaN'], ['1e5'], [''], ['100000000000000000000']])
    expect(statistics(extra.data, extra.fields[0])?.count).toBe(1)
    expect(statistics([], amount)).toBeUndefined()
  })

  it('does not combine units, dates with amounts, or conflicting declared units', () => {
    const input = analyze([['成交', '成交', '收入（万元）'], ['5%', '1', '9元'], ['30', '2026-06-09', '10']])
    expect(input.fields.every(f => f.kind === 'text' && f.mixed)).toBe(true)
    expect(input.fields[1].name).not.toBe(input.fields[0].name)
  })

  it('rounds decimal averages symmetrically and keeps small non-zero values', () => {
    const input = analyze([['甲', '乙'], ['0.1', '-0.000000000001'], ['0.2', '0']])
    expect(statistics(input.data, input.fields[0])?.average).toBe('0.15')
    expect(statistics(input.data, input.fields[1])?.average).toBe('-0.000000000001')
  })

  it('guards filtered exports against formula prefixes after invisible characters', () => {
    expect(serializeTable([['\u200b=2+2', '-3.5', '\u2060＠abc']], 'tsv')).toBe("'\u200b=2+2\t-3.5\t'\u2060＠abc")
  })
})

describe('plots from table data', () => {
  const clean = data.slice(0, 3)
  it('uses independent, explicit axes for unlike units and one axis for equal units', () => {
    expect(buildPlot(clean, city, [budget, amount, rate], 'combo')).toMatchObject({
      axes: ['元', '%'], lines: [false, false, true],
      points: [{ label: '杭州', values: [900, 1200.1, 60] }, { label: '上海', values: [500, 0.2, 80] }, { label: '杭州', values: [100, -0.1, 0] }],
    })
    expect(buildPlot(clean, id, [budget, amount], 'combo')).toMatchObject({ axes: ['元'], lines: [false, true] })
    expect(buildPlot(clean, city, [budget, rate], 'stacked').error).toContain('单位')
    expect(buildPlot(data, id, [rate], 'line').error).toContain('第 4 行')
    expect(buildPlot(data, id, [rate], 'line').points).toBeUndefined()
  })

  it('preserves numeric categories and custom source units when replotting existing charts', () => {
    const matrix = [['类别', '效率（工单/天）'], ['2026', '120'], ['2027', '130']]
    const input = analyze(matrix, '工单/天')
    expect(input.fields[0].kind).toBe('text')
    expect(buildPlot(input.data, input.fields[0], input.fields.slice(1), 'line')).toMatchObject({
      axes: ['工单/天'], matrix,
    })
  })

  it('exports original and normalized numbers together without inventing zero denominators', () => {
    const input = analyze([['月份', '甲', '乙'], ['一月', '3', '1'], ['二月', '0', '0']])
    const plot = (end: number) => buildPlot(input.data.slice(0, end), input.fields[0], input.fields.slice(1), 'percent')
    expect(plot(1).matrix?.[1]).toEqual(['一月', '3', '1', '75', '25'])
    expect(plot(1).points?.[0].values).toEqual([75, 25])
    expect(plot(2).error).toContain('大于零')
    expect(buildPlot(clean, city, [budget, amount], 'percent').error).toContain('负数')
    expect(buildPlot(Array(61).fill(data[0]), id, [budget], 'horizontal').error).toContain('60')
  })
})
