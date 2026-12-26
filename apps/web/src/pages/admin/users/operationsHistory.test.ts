import { expect, it } from 'vitest'
import { previousPeriods, periodChange, resourceWeeks, historySummary, metricValue, validHistory, type HistoryData } from './operationsHistory'

const resources = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }]
const today = '2026-03-31'
const sample = { id: 'a', date: today, samples: 100, online: 90 }
const row = { id: 'a', date: today, accepted: 101, sent: 90, failed: 10, elapsedMs: 100_000, busy: 5, duplicates: 4, rejected: 1 }

it('跨年边界按服务端日期取 90 天，缺失日留空，在线率按有效采样加权', () => {
  const data = { today, days: [sample, { ...sample, id: 'b', date: '2026-01-01', samples: 1, online: 0 },
    { ...sample, date: '2025-12-31' }, { ...sample, id: 'deleted' }] }
  expect(validHistory('hosts', data)).toBe(true)
  const report = historySummary(data, 90, resources)
  expect(report.series).toHaveLength(90)
  expect(report.observed).toBe(2)
  expect(report.series[0].uptime).toBe(0)
  expect(report.series[1].uptime).toBeNull()
  expect(report.totals.uptime).toBeCloseTo(100 * 90 / 101)
  expect(report.most).toMatchObject({ id: 'a', offline: 10 })
  expect(historySummary(data, 30, resources).totals.uptime).toBe(90)
  expect(historySummary(data, 7, resources, 'b').totals.uptime).toBeNull()
})

it('受理量与结束量独立，均值和成功率按任务数加权，未受理、重复和未完成不计入分母', () => {
  const data = { today, days: [row, { ...row, id: 'b', accepted: 2, sent: 0, failed: 1, elapsedMs: 3500 }] }
  const report = historySummary(data, 7, resources)
  expect(report.totals).toMatchObject({ volume: 103, pending: 2, ended: 101, busy: 10, duplicates: 8, rejected: 2 })
  expect(report.totals.success).toBeCloseTo(9000 / 101)
  expect(report.totals.avgSeconds).toBeCloseTo(103.5 / 101)
  expect(report.most).toMatchObject({ id: 'a', failed: 10 })
  expect(historySummary(data, 7, resources, 'b').totals).toMatchObject({ success: 0, avgSeconds: 3.5, volume: 2 })
  expect(metricValue('success', 99.99)).not.toContain('100')
  expect(metricValue('avgSeconds', 0.026)).toBe('26 ms')
})

it('区分未观测、零消息与无完成记录，拒绝非法日期、混用指标和不可能的计数', () => {
  const idle = { ...row, accepted: 0, failed: 0, sent: 0, elapsedMs: 0 }
  const data = { today, days: [idle] }
  expect(validHistory('channels', data)).toBe(true)
  const report = historySummary(data, 7, resources)
  expect(report.series[5].volume).toBeNull()
  expect(report.series[6]).toMatchObject({ volume: 0, success: null, avgSeconds: null })
  for (const day of [null, sample, { ...row, date: '2026-02-30' }, { ...row, busy: -1 }, { ...row, accepted: 1 }]) {
    expect(validHistory('channels', { today, days: [day] } as HistoryData)).toBe(false)
  }
  expect(validHistory('hosts', { today, days: [{ ...sample, samples: 1 }] })).toBe(false)
})

it('清单固定看近七天，分开各资源、撤销期空白和真实零值', () => {
  const weeks = resourceWeeks({ today, days: [sample, { ...sample, date: '2026-03-24' },
    { ...sample, date: '2026-03-25', online: 0 }, { ...sample, id: 'deleted' }] }, resources)
  expect(weeks.get('a')?.series.map(d => d.uptime)).toEqual([0, null, null, null, null, null, 90])
  expect(weeks.get('a')?.totals.uptime).toBe(45)
  expect(weeks.get('b')?.totals.uptime).toBeNull()
  expect(weeks.has('deleted')).toBe(false)
  const channels = resourceWeeks({ today, days: [row, { ...row, id: 'b', accepted: 0, sent: 0, failed: 0, elapsedMs: 0 }] }, resources)
  expect(channels.get('a')?.totals.volume).toBe(101)
  expect(channels.get('b')?.totals).toMatchObject({ volume: 0, success: null })
})


it('周期比较排除今天，逐个资源检查两段覆盖，不将空白当作零', () => {
  const days = Array.from({ length: 15 }, (_, i) => ({
    ...row, date: new Date(Date.parse(today) - i * 86400000).toISOString().slice(0, 10),
    accepted: i === 0 ? 999 : i <= 7 ? 10 : 20, sent: i <= 7 ? 9 : 10, failed: i <= 7 ? 1 : 10,
    elapsedMs: i <= 7 ? 10_000 : 40_000,
  }))
  const data = { today, days }
  const pair = previousPeriods(data, 7, resources, 'a')!
  expect(pair.current.volume).toBe(70)
  expect(periodChange(pair, 'volume')).toBe('减少 70 条')
  expect(periodChange(pair, 'success')).toBe('增加 40.0 个百分点')
  expect(periodChange(pair, 'avgSeconds')).toBe('减少 1.0 秒')
  expect(previousPeriods(data, 7, resources, '')).toBeUndefined()
  expect(previousPeriods({ today, days: days.slice(0, 14) }, 7, resources, 'a')).toBeUndefined()
  expect(previousPeriods(data, 90, resources, 'a')).toBeUndefined()
  const idle = days.map(d => ({ ...d, sent: 0, failed: 0, accepted: 0, elapsedMs: 0 }))
  const zero = previousPeriods({ today, days: idle }, 7, resources, 'a')!
  expect(periodChange(zero, 'success')).toBeUndefined()
  expect(periodChange(zero, 'volume')).toBe('持平')
})
