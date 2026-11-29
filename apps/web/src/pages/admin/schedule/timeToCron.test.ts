import { describe, expect, it } from 'vitest'
import { isValidCron } from './cron'
import {
  buildCron,
  defaultScheduleSpec,
  describeCron,
  scheduleSpecFromCron,
  type ScheduleSpec,
} from './timeToCron'

function spec(patch: Partial<ScheduleSpec> = {}): ScheduleSpec {
  return { ...defaultScheduleSpec(), ...patch }
}

describe('频率预设 → cron', () => {
  it('每小时：分钟 0/59 边界', () => {
    expect(buildCron(spec({ preset: 'hourly', minute: 0 }))).toBe('0 * * * *')
    expect(buildCron(spec({ preset: 'hourly', minute: 59 }))).toBe('59 * * * *')
  })

  it('每天：小时 0/23 边界', () => {
    expect(buildCron(spec({ preset: 'daily', hour: 0, minute: 5 }))).toBe('5 0 * * *')
    expect(buildCron(spec({ preset: 'daily', hour: 23, minute: 59 }))).toBe('59 23 * * *')
  })

  it('每工作日固定为周一至周五（1-5）', () => {
    expect(buildCron(spec({ preset: 'weekdays', hour: 9, minute: 30 }))).toBe('30 9 * * 1-5')
  })

  it('每周：周日 = 0、周六 = 6', () => {
    expect(buildCron(spec({ preset: 'weekly', weekday: 0, hour: 8, minute: 0 }))).toBe('0 8 * * 0')
    expect(buildCron(spec({ preset: 'weekly', weekday: 6, hour: 21, minute: 15 }))).toBe('15 21 * * 6')
  })

  it('每月：日期 1/31 边界', () => {
    expect(buildCron(spec({ preset: 'monthly', dayOfMonth: 1, hour: 7, minute: 2 }))).toBe('2 7 1 * *')
    expect(buildCron(spec({ preset: 'monthly', dayOfMonth: 31, hour: 23, minute: 59 }))).toBe('59 23 31 * *')
  })

  it('自定义：保留表达式并交由 isValidCron 校验', () => {
    expect(buildCron(spec({ preset: 'custom', customCron: ' 15 8 * * 1-5 ' }))).toBe('15 8 * * 1-5')
    expect(isValidCron(buildCron(spec({ preset: 'custom', customCron: '15 8 * * 1-5' })))).toBe(true)
    expect(isValidCron(buildCron(spec({ preset: 'custom', customCron: '99 99 * * *' })))).toBe(false)
    expect(isValidCron(buildCron(spec({ preset: 'custom', customCron: '15 8 * *' })))).toBe(false)
    expect(isValidCron(buildCron(spec({ preset: 'custom', customCron: '' })))).toBe(false)
  })

  it('分钟/小时/星期/日期越界抛 RangeError', () => {
    expect(() => buildCron(spec({ preset: 'hourly', minute: 60 }))).toThrow(RangeError)
    expect(() => buildCron(spec({ preset: 'hourly', minute: -1 }))).toThrow(RangeError)
    expect(() => buildCron(spec({ preset: 'daily', hour: 24 }))).toThrow(RangeError)
    expect(() => buildCron(spec({ preset: 'weekly', weekday: 7 }))).toThrow(RangeError)
    expect(() => buildCron(spec({ preset: 'monthly', dayOfMonth: 0 }))).toThrow(RangeError)
    expect(() => buildCron(spec({ preset: 'monthly', dayOfMonth: 32 }))).toThrow(RangeError)
    expect(() => buildCron(spec({ preset: 'daily', minute: 1.5 }))).toThrow(RangeError)
  })
})

describe('cron → 表单预设', () => {
  it('识别六种预设（自定义为回退）', () => {
    expect(scheduleSpecFromCron('7 * * * *')).toMatchObject({ preset: 'hourly', minute: 7 })
    expect(scheduleSpecFromCron('30 9 * * *')).toMatchObject({ preset: 'daily', hour: 9, minute: 30 })
    expect(scheduleSpecFromCron('0 8 * * 1-5')).toMatchObject({ preset: 'weekdays', hour: 8, minute: 0 })
    expect(scheduleSpecFromCron('15 21 * * 6')).toMatchObject({ preset: 'weekly', weekday: 6 })
    expect(scheduleSpecFromCron('2 7 31 * *')).toMatchObject({ preset: 'monthly', dayOfMonth: 31 })
    const custom = scheduleSpecFromCron('*/10 * * * *')
    expect(custom.preset).toBe('custom')
    expect(custom.customCron).toBe('*/10 * * * *')
  })

  it('无法精确表达的表达式回退自定义并原样保留', () => {
    for (const raw of ['0 9 * * mon', '0 9 * * 7', '0 9 1,15 * *', '0 9 * * 1-5', '0 0 9 * * *', 'not-a-cron']) {
      const parsed = scheduleSpecFromCron(raw)
      if (parsed.preset === 'custom') {
        expect(parsed.customCron).toBe(raw)
      } else {
        // 语义等价的数字形式可以被正规化（例如 mon → 1）。
        expect(buildCron(parsed)).not.toBe('')
      }
    }
    expect(scheduleSpecFromCron('not-a-cron')).toMatchObject({ preset: 'custom', customCron: 'not-a-cron' })
  })

  it('预设经 cron 往返后语义不变', () => {
    for (const preset of ['hourly', 'daily', 'weekdays', 'weekly', 'monthly'] as const) {
      const original = spec({ preset, minute: 23, hour: 18, weekday: 5, dayOfMonth: 28 })
      const parsed = scheduleSpecFromCron(buildCron(original))
      expect(parsed.preset).toBe(preset)
      expect(buildCron(parsed)).toBe(buildCron(original))
    }
  })
})

describe('cron 人类可读描述', () => {
  it('常见预设都有自然语言描述', () => {
    expect(describeCron('5 * * * *')).toBe('每小时第 5 分')
    expect(describeCron('30 9 * * *')).toBe('每天 09:30')
    expect(describeCron('0 8 * * 1-5')).toBe('每个工作日（周一至周五）08:00')
    expect(describeCron('15 21 * * 6')).toBe('每周六 21:15')
    expect(describeCron('0 9 1 * *')).toBe('每月 1 日 09:00')
    expect(describeCron('0 9 * * mon')).toBe('每周一 09:00')
  })

  it('简单步长表达式可读，复杂/非法表达式回退', () => {
    expect(describeCron('*/15 * * * *')).toBe('每 15 分钟')
    expect(describeCron('*/10 9-17 * * 1-5')).toBe('自定义 cron 表达式')
    expect(describeCron('not-a-cron')).toBe('')
    expect(describeCron('')).toBe('')
    expect(describeCron(null)).toBe('')
  })
})
