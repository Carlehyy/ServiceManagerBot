import { expect, it } from 'vitest'
import { printBlocks } from '@/pages/admin/digital-employee/employeePdfBlocks'
import { parseChart, chartSource, types } from './chartData'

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

it('exports validated points in a PDF table and retains malformed source', () => {
  const print = (value: string) => printBlocks('```smbot-chart\n' + value + '\n```')
  expect(print(JSON.stringify(spec)).at(-1)).toMatchObject({ kind: 'table', rows: [['类别', '数值'], ['甲', '5'], ['乙', '10']] })
  expect(print('broken')[0]).toMatchObject({ kind: 'code', text: 'broken' })
})
