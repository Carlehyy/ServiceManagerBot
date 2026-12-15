import { describe, expect, it } from 'vitest'
import type { SessionListItem } from '../sessions/sessionsApi'
import { outcomeBadgeVariant } from '../sessions/sessionsFormat'
import {
  ACTIVITY_LIMIT,
  AVATAR_TONE_COUNT,
  UNKNOWN_TIME_TEXT,
  avatarTone,
  formatActivityTime,
  parseActivityTime,
  sessionBadge,
  toActionRows,
  toSessionRows,
} from './overview-activity'

/** 用本地时间构造输入与期望值，使用例不依赖运行机器的时区。 */
function local(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date {
  return new Date(year, month - 1, day, hour, minute, second)
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 服务端执行记录的时间格式：YYYY-MM-DD HH:mm:ss（不带时区）。 */
function localText(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function sessionItem(overrides: Partial<SessionListItem> = {}): SessionListItem {
  return {
    key: 'dm_u1',
    convKey: 'dm_u1',
    kind: 'dm',
    person: 'u1',
    groupId: '',
    role: 'guest',
    legacy: false,
    hasSession: true,
    sessionId: '',
    agentSessionId: '',
    agentSlot: '',
    sceneKey: '',
    agentBackend: '',
    createdAt: 0,
    updatedAt: 0,
    lastActiveAt: 0,
    source: '',
    sources: [],
    counts: null,
    lastQuestion: '',
    lastAnswer: '',
    lastOutcome: '',
    lastError: '',
    executionStatus: undefined,
    executionError: '',
    executionAt: 0,
    trace: null,
    detailAllowed: true,
    ...overrides,
  }
}

describe('运行总览活动卡片：时间安全格式化', () => {
  const now = local(2026, 12, 9, 16, 0, 0)

  it('今天只显示时分，跨天补日期，跨年补年份', () => {
    expect(formatActivityTime(local(2026, 12, 9, 14, 28, 5).getTime(), now).text).toBe('14:28')
    expect(formatActivityTime(local(2026, 12, 8, 9, 5, 0).getTime(), now).text).toBe('12-08 09:05')
    expect(formatActivityTime(local(2025, 1, 2, 8, 0, 0).getTime(), now).text).toBe('2025-01-02 08:00')
  })

  it('会话的 epoch 毫秒与执行记录的服务端本地时间字符串按同一口径解读', () => {
    const firedAt = local(2026, 12, 9, 14, 0, 0)
    const fromEpoch = formatActivityTime(firedAt.getTime(), now)
    const fromServerText = formatActivityTime(localText(firedAt), now)
    expect(fromServerText.text).toBe('14:00')
    expect(fromServerText).toEqual(fromEpoch)
  })

  it('兼容 ISO 字符串、纯数字字符串与只有日期的服务端字符串', () => {
    const at = local(2026, 12, 8, 23, 59, 0)
    expect(formatActivityTime(at.toISOString(), now).text).toBe('12-08 23:59')
    expect(formatActivityTime(String(at.getTime()), now).text).toBe('12-08 23:59')
    expect(formatActivityTime('2026-12-08', now).text).toBe('12-08 00:00')
    expect(formatActivityTime(' 2026-12-08 ', now).text).toBe('12-08 00:00')
    // 带时区标记的 ISO 字符串按绝对时刻解读。
    const instant = new Date(Date.UTC(2026, 11, 8, 16, 0, 0))
    expect(formatActivityTime('2026-12-08T16:00:00.000Z', now)).toEqual(formatActivityTime(instant.getTime(), now))
  })

  it('输出可供 <time> 与提示使用的完整信息', () => {
    const at = local(2026, 12, 9, 14, 28, 9)
    expect(formatActivityTime(at.getTime(), now)).toEqual({
      text: '14:28',
      full: '2026-12-09 14:28:09',
      iso: at.toISOString(),
    })
  })

  it('异常输入一律返回占位符，不抛错', () => {
    const invalid: unknown[] = [
      undefined, null, '', '   ', 'abc', 'not-a-date', Number.NaN, Infinity, -Infinity, -1, 0, true, {}, [],
      '2026-13-40 25:61:00', '2026-02-30 10:00', '0', '-5', '1',
      // 形状不明确的时间文本不交给引擎猜测。
      'Dec 8 2026', '2026/12/08 10:00', '2026-12-08 10:00:00Z',
    ]
    for (const value of invalid) {
      expect(parseActivityTime(value)).toBeNull()
      expect(formatActivityTime(value, now)).toEqual({ text: UNKNOWN_TIME_TEXT, full: '', iso: '' })
    }
  })

  it('过小的时间戳（秒级时间戳或脏数据）不当作时间显示', () => {
    // 1760000000 是秒级时间戳；按毫秒解读会落到 1970 年，必须判为无效。
    for (const value of [1760000000, 946684799999, '1760000000']) {
      expect(parseActivityTime(value)).toBeNull()
    }
    expect(parseActivityTime(946684800000)?.getUTCFullYear()).toBe(2000)
  })
})

describe('运行总览活动卡片：审计动作安全格式化', () => {
  it('动作码沿用审计卡的登记表给出中文名，未登记的原样显示', () => {
    const [dispatch, unknown] = toActionRows({ records: [
      { ts: '2026-12-09 14:00:00', operator: 'root', action: 'dispatch', target: 'a00000001', allowed: true },
      { ts: '2026-12-09 13:00:00', operator: 'root', action: 'future-op', target: '', allowed: false },
    ] })
    expect(dispatch).toMatchObject({ action: '发送私聊', operator: 'root', target: 'a00000001', allowed: true })
    expect(unknown).toMatchObject({ action: 'future-op', target: '—', allowed: false })
  })
})

describe('运行总览活动卡片：会话状态口径', () => {
  it('会话状态沿用会话页的失败判定与结果文案', () => {
    expect(sessionBadge({ lastOutcome: '', lastError: '', executionStatus: 'failed', executionError: '模型超时' }))
      .toEqual({ label: '失败', variant: 'destructive' })
    expect(sessionBadge({ lastOutcome: 'failed', lastError: '模型超时', executionStatus: undefined, executionError: '' }))
      .toEqual({ label: '失败', variant: 'destructive' })
    expect(sessionBadge({ lastOutcome: 'replied', lastError: '', executionStatus: 'normal', executionError: '' }))
      .toEqual({ label: '已回复', variant: 'default' })
    // 「被拒绝」等策略结果的配色由会话页的映射决定，总览只保证与它一致。
    const denied = { lastOutcome: 'denied', lastError: '', executionStatus: undefined, executionError: '' }
    expect(sessionBadge(denied)).toEqual({ label: '被拒绝', variant: outcomeBadgeVariant('denied') })
    expect(sessionBadge(denied)?.variant).not.toBe('default')
    expect(sessionBadge({ lastOutcome: '', lastError: '', executionStatus: 'normal', executionError: '' }))
      .toEqual({ label: '执行正常', variant: 'default' })
    expect(sessionBadge({ lastOutcome: '', lastError: '', executionStatus: 'unknown', executionError: '' }))
      .toEqual({ label: '历史记录', variant: 'outline' })
    expect(sessionBadge({ lastOutcome: '', lastError: '', executionStatus: undefined, executionError: '' })).toBeNull()
  })
})

describe('运行总览活动卡片：接口结果到列表行的安全映射', () => {
  it('会话结果形状不符时返回空数组', () => {
    expect(toSessionRows(null)).toEqual([])
    expect(toSessionRows(undefined)).toEqual([])
    expect(toSessionRows('bad')).toEqual([])
    expect(toSessionRows({})).toEqual([])
    expect(toSessionRows({ items: 'bad' })).toEqual([])
    expect(toSessionRows({ items: [null, 'x', 3] })).toEqual([])
  })

  it('会话行取最近提问，缺失时回退到最近回答，再缺失显示空摘要', () => {
    const [question, answer, none] = toSessionRows({ items: [
      sessionItem({ key: 'dm_a', person: 'a', lastQuestion: '查询差旅报销进度', lastAnswer: '答复' }),
      sessionItem({ key: 'dm_b', person: 'b', lastQuestion: '', lastAnswer: '本周无新增工单' }),
      sessionItem({ key: 'dm_c', person: 'c' }),
    ] })
    expect(question).toMatchObject({ person: 'a', summary: '查询差旅报销进度', scene: '私聊', failure: '', badge: null })
    expect(answer).toMatchObject({ person: 'b', summary: '本周无新增工单' })
    expect(none).toMatchObject({ person: 'c', summary: '' })
  })

  it('群聊会话带群标识，人员缺失时回退为会话键或占位', () => {
    const [group, legacy, unknown] = toSessionRows({ items: [
      sessionItem({ key: 'g1', kind: 'group', person: 'a', groupId: 'team-1' }),
      sessionItem({ key: 'legacy-key', person: '' }),
      sessionItem({ key: '', person: '   ' }),
    ] })
    expect(group.scene).toBe('群聊 · 群 team-1')
    expect(legacy.person).toBe('legacy-key')
    expect(unknown.person).toBe('未识别会话')
    expect(new Set([group.key, legacy.key, unknown.key]).size).toBe(3)
  })

  it('执行失败的会话带出错误说明，其余会话不显示错误', () => {
    const [failed, replied] = toSessionRows({ items: [
      sessionItem({ key: 'dm_a', person: 'a', executionStatus: 'failed', executionError: '模型调用失败' }),
      sessionItem({ key: 'dm_b', person: 'b', lastOutcome: 'replied' }),
    ] })
    expect(failed.failure).toBe('执行失败 · 模型调用失败')
    expect(failed.badge).toEqual({ label: '失败', variant: 'destructive' })
    expect(replied.failure).toBe('')
    expect(replied.badge).toEqual({ label: '已回复', variant: 'default' })
  })

  it('会话行最多保留约定条数，行键互不相同', () => {
    const rows = toSessionRows({ items: Array.from({ length: ACTIVITY_LIMIT + 3 }, (_, index) => sessionItem({ key: 'same' })) })
    expect(rows).toHaveLength(ACTIVITY_LIMIT)
    expect(new Set(rows.map((row) => row.key)).size).toBe(ACTIVITY_LIMIT)
  })

  it('最近活跃时间只接受有效的 epoch 毫秒', () => {
    const [valid, invalid] = toSessionRows({ items: [
      sessionItem({ key: 'dm_a', lastActiveAt: 1760000000000 }),
      sessionItem({ key: 'dm_b', lastActiveAt: Number.NaN }),
    ] })
    expect(valid.activeAt).toBe(1760000000000)
    expect(invalid.activeAt).toBe(0)
  })

  it('审计结果形状不符时返回空数组', () => {
    expect(toActionRows(null)).toEqual([])
    expect(toActionRows(undefined)).toEqual([])
    expect(toActionRows('bad')).toEqual([])
    expect(toActionRows({})).toEqual([])
    expect(toActionRows({ records: 'bad' })).toEqual([])
    expect(toActionRows({ records: [null, 'x', 7] })).toEqual([])
  })

  it('审计行保留服务端本地时间原文，交给 formatActivityTime 解读；字段缺失显示占位', () => {
    const [row] = toActionRows({ records: [
      { ts: '2026-12-09 14:00:00', operator: 'backup', action: 'access-policy-update', target: '', scope: 'policy', category: 'admin', allowed: true },
    ] })
    expect(row).toMatchObject({
      key: '2026-12-09 14:00:00:0',
      action: '保存权限策略',
      operator: 'backup',
      target: '—',
      allowed: true,
      at: '2026-12-09 14:00:00',
    })
    expect(formatActivityTime(row!.at, local(2026, 12, 9, 16, 0, 0)).text).toBe('14:00')
    // 类别与内容范围不在总览卡片展示，映射结果里不应出现。
    expect(JSON.stringify(row)).not.toContain('scope')
    expect(JSON.stringify(row)).not.toContain('category')
  })

  it('同一时间的多条记录行键互不相同，最多保留约定条数', () => {
    const rows = toActionRows({ records: Array.from({ length: ACTIVITY_LIMIT + 3 }, () => ({
      ts: '2026-12-09 14:00:00', operator: 'root', action: 'dispatch', target: 'a00000001', allowed: true,
    })) })
    expect(rows).toHaveLength(ACTIVITY_LIMIT)
    expect(new Set(rows.map((row) => row.key)).size).toBe(ACTIVITY_LIMIT)
  })

  it('allowed 只认布尔 true，其余取值不猜测为成功', () => {
    const rows = toActionRows({ records: [
      { ts: '2026-12-09 14:00:00', operator: 'a', action: 'dispatch', target: 'x', allowed: true },
      { ts: '2026-12-09 14:00:01', operator: 'a', action: 'dispatch', target: 'x', allowed: 'true' },
      { ts: '2026-12-09 14:00:02', operator: 'a', action: 'dispatch', target: 'x' },
    ] })
    expect(rows.map((row) => row.allowed)).toEqual([true, false, false])
  })
})

describe('运行总览活动卡片：头像取色（仅装饰）', () => {
  it('同一工号取色稳定，结果始终落在可用色调范围内', () => {
    expect(avatarTone('u1')).toBe(avatarTone('u1'))
    expect(avatarTone(' u1 ')).toBe(avatarTone('u1'))
    const seeds: unknown[] = ['a', 'b', 'c', 'u0099', '张三', '', '   ', undefined, null, 7, {}]
    for (const seed of seeds) {
      const tone = avatarTone(seed)
      expect(Number.isInteger(tone)).toBe(true)
      expect(tone).toBeGreaterThanOrEqual(0)
      expect(tone).toBeLessThan(AVATAR_TONE_COUNT)
    }
    expect(avatarTone('')).toBe(0)
  })
})
