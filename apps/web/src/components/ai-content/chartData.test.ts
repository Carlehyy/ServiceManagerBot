import { expect, it } from 'vitest'
import { printBlocks } from '@/pages/admin/digital-employee/employeePdfBlocks'
import { chartGuidance } from '../../../../smbot/src/chart-guidance'
import { serializeTable } from './table'
import { chartTable, parseChart, chartSource, types } from './chartData'

const spec = { version: 1, type: 'bar', title: '汇总', points: [{ label: '甲', value: 5 }, { label: '乙', value: 10 }] } as const
const parse = (extra: object) => parseChart(JSON.stringify({ ...spec, ...extra }))

it('accepts bounded chart data only and never authorizes actions or model source labels', () => {
  for (const type of types) expect(parse({ type })?.type).toBe(type)
  for (const change of [{ version: 2 }, { type: 'script' }, { source: '平台' }, { href: '/todo' },
    { points: [] }, { points: [null] }, { points: [spec.points[0], spec.points[0]] },
    { points: Array.from({ length: 61 }, (_, i) => ({ label: String(i), value: i })) },
    { type: 'pie', points: [{ label: '空', value: 0 }] }, { type: 'progress', points: [{ label: '超标', value: 101 }] },
    { points: [{ label: '诱导', value: 1, url: 'file:' }] }, { points: [{ label: '大', value: 1e20 }] }])
    expect(parse(change)).toBeUndefined()
  expect(parseChart('{"type":"line"')).toBeUndefined()
})

it('checks all labels, units, duplicate keys and exact values against the user turn', () => {
  const data = parse({})!
  expect(chartSource(data, '请画柱状图：甲 5，乙：10')).toContain('本轮输入')
  for (const q of ['甲 5，乙 10.5', '甲 5，乙 100', '甲 5，丙乙 10', '甲 5，乙 10%', '甲 5，乙 10，乙 11', ''])
    expect(chartSource(data, q)).toContain('未核实')
  expect(chartSource(parse({ type: 'progress' })!, '甲 5%，乙 10%')).toContain('本轮输入')
})

it('retains the validated series for the PDF chart and appendix, preserving malformed source', () => {
  const print = (value: string) => printBlocks('```smbot-chart\n' + value + '\n```')
  expect(print(JSON.stringify(spec))).toMatchObject([{ kind: 'chart', spec }])
  expect(print('broken')[0]).toMatchObject({ kind: 'code', text: 'broken' })
})

it('only prompts for charts on a chart request and supplies parseable examples of both formats', () => {
  expect(chartGuidance('比较各班次，列出原始数据')).toBe('')
  for (const prompt of ['请画分组柱状图', '多折线对比', '面积对比图']) {
    const hint = chartGuidance(prompt)
    const examples = Array.from(hint.matchAll(/\{.+\}/g), m => parseChart(m[0])?.version)
    expect(examples.sort()).toEqual([1, 2])
  }
})

const comparison = {
  version: 2, type: 'bar', title: '月度交付', unit: '件', series: ['计划', '实际'],
  points: [{ label: '一月', values: [12, 10] }, { label: '二月', values: [18, 19] }],
}
const multi = (change: object = {}) => parseChart(JSON.stringify({ ...comparison, ...change }))

it('keeps category and series order from the original chart through the table, CSV and report', () => {
  const rows = [['类别', '计划（件）', '实际（件）'], ['一月', '12', '10'], ['二月', '18', '19']]
  for (const type of ['bar', 'line', 'area']) {
    const data = multi({ type })!
    expect(data).toMatchObject({ type, version: 2 })
    expect(chartTable(data)).toEqual(rows)
  }
  const body = '```smbot-chart\n' + JSON.stringify(comparison) + '\n```'
  const figure = printBlocks(body)[0]
  expect(figure.kind === 'chart' && chartTable(figure.spec)).toEqual(rows)
  const untrusted = multi({ series: ['=1+1', '实际'], points: [{ label: '@甲', values: [-1.5, 0] }] })!
  expect(serializeTable(chartTable(untrusted), 'csv')).toContain('"\'=1+1（件）","实际（件）"\r\n"\'@甲","-1.5","0"')
})

it('rejects ambiguous dimensions, mixed formats and unsupported or untrusted properties', () => {
  for (const change of [
    { type: 'pie' }, { type: 'metric' }, { type: 'progress' }, { version: 1 }, { version: 3 },
    { source: '平台' }, { color: 'red' }, { series: ['甲', ' 甲'] }, { series: ['A', ''] },
    { series: ['甲', null] }, { series: ['A'], points: [{ label: '甲', values: [1] }] },
    { series: [...'ABCDEF'], points: [{ label: '甲', values: [1, 2, 3, 4, 5, 6] }] },
    { points: [{ label: '甲', values: [1, 2], href: '/todo' }] },
    { points: [comparison.points[0], comparison.points[0]] }, { points: [null] },
    { points: Array.from({ length: 61 }, (_, i) => ({ label: String(i), values: [0, 1] })) },
    ...[[1], [1, 2, 3], [null, 1], ['2', 3], [1e13, 1], '12'].map(values => ({ points: [{ label: '甲', values }] })),
  ]) expect(multi(change)).toBeUndefined()
  expect(multi({ series: [...'ABCDE'], points: Array.from({ length: 60 }, (_, i) =>
    ({ label: String(i), values: [0, -1, 2.5, 3, 4] })) })).toBeDefined()
})

it('attributes a comparison only when each category, series, value and unit matches the same turn', () => {
  const data = multi()!
  const input = '画分组柱状图：一月 计划 12件 实际 10件；二月 计划 18件 实际 19件'
  expect(chartSource(data, input)).toBe('数据点来自本轮输入')
  const markdown = '```smbot-chart\n' + JSON.stringify(data) + '\n```'
  expect(printBlocks(markdown, input)[0]).toMatchObject({ source: expect.stringContaining('数据点来自本轮输入') })
  expect(printBlocks(markdown, '这一版请再修订')[0]).toMatchObject({ source: expect.stringContaining('数据未核实') })
  expect(chartSource(data, input.replace('12件', '12.0件'))).toBe('数据点来自本轮输入')
  const misleading = multi({ unit: '0件', points: [{ label: '一月', values: [1, 2] }] })!
  expect(chartSource(misleading, '一月 计划 10件 实际 20件')).toContain('未核实')
  for (const text of [input.replace('实际 19', '实际 190'), input.replace('一月', '十一月'),
    input.replace('计划 12', '实际 12'), input.replace('10件', '10%'), input.replace('实际 10件', ''),
    input.replace('计划 12件 实际 10件', '计划 10件 实际 12件'), input + '；二月 计划 18件 实际 19件', ''])
    expect(chartSource(data, text)).toContain('未核实')
})
