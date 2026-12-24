import { describe, expect, it } from 'vitest'
import { activity, percentage } from './activitySeries'

describe('事项处理动态', () => {
  const asOf = 1_700_000_000_000
  const row = { completed: 1, closed: 0, following: 0, decision: 0, blocked: 0 }
  const hours = [0, 1, 23, 24, 47, 48, 167].map(age => ({ ...row, age }))
  it('按经过的小时划分时段，窗口外的事项不进入总量，空段保留原位', () => {
    const day = activity({ asOf, hours }, 'day')
    expect(day.totals.total).toBe(3)
    expect(day.buckets[0]).toMatchObject({ start: asOf - 24 * 3_600_000, total: 1 })
    expect(day.buckets[1].total).toBe(0)
    expect(day.buckets.at(-1)).toMatchObject({ end: asOf, completed: 1 })
    const two = activity({ asOf, hours }, 'twoDays')
    expect(two.totals.total).toBe(5)
    expect(two.buckets.at(-1)?.total).toBe(2)
    const week = activity({ asOf, hours }, 'week')
    expect(week.totals.total).toBe(7)
    expect(week.buckets).toHaveLength(28)
    expect(week.buckets[0].completed).toBe(1)
  })
  it('每个状态只加一次，峰值包含同一时段内多种状态', () => {
    const result = activity({ asOf, hours: [
      { ...row, age: 0, following: 2, decision: 3 }, { ...row, age: 5, closed: 4, blocked: 5 },
    ] }, 'week')
    expect(result.peak).toBe(16)
    expect(result.totals).toEqual({ total: 16, completed: 2, following: 2, decision: 3, closed: 4, blocked: 5 })
  })
  it('空时段没有虚构的完成率，极小或极大的比例不取整为零或全部', () => {
    expect(activity({ asOf, hours: [] }, 'week').totals.total).toBe(0)
    expect(percentage(0, 0)).toBe('—')
    expect(percentage(1, 500)).toBe('<1%')
    expect(percentage(499, 500)).toBe('>99%')
    expect(percentage(500, 500)).toBe('100%')
  })
})
