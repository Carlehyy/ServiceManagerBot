import { describe, expect, it } from 'vitest'
import {
  declaredRecipientIds,
  deliveryCounts,
  deliveryStatusVariant,
  fmtDuration,
  previewDenied,
  runRecipients,
  scheduleAccessView,
  schedulerStateTasks,
  scheduleIdentityMap,
} from './format'

describe('runRecipients', () => {
  it('兼容字符串、对象和旧字段，并保留未知状态', () => {
    expect(runRecipients([
      'h00914276',
      { id: 'z00804913', status: 'sent' },
      { recipient: 'zwx123456', status: 'failed', error: '用户不存在' },
      { user: 'a00000001' },
      null,
      { status: 'sent' },
    ])).toEqual([
      { id: 'h00914276', status: 'unknown' },
      { id: 'z00804913', status: 'sent' },
      { id: 'zwx123456', status: 'failed', error: '用户不存在' },
      { id: 'a00000001', status: 'unknown' },
    ])
  })

  it('非数组返回空列表', () => {
    expect(runRecipients(undefined)).toEqual([])
    expect(runRecipients({ id: 'h00914276' })).toEqual([])
  })
})

describe('deliveryCounts', () => {
  it('统计已发送、失败、未发送和未知状态', () => {
    expect(deliveryCounts([
      { id: 'a', status: 'sent' },
      { id: 'b', status: 'sent' },
      { id: 'c', status: 'failed' },
      { id: 'd', status: 'skipped' },
      { id: 'e', status: 'unknown' },
    ])).toEqual({ sent: 2, failed: 1, skipped: 1, other: 1 })
  })

  it('空收件人全部为零', () => {
    expect(deliveryCounts([])).toEqual({ sent: 0, failed: 0, skipped: 0, other: 0 })
  })
})

describe('deliveryStatusVariant', () => {
  it('同时识别收件人状态和整体投递状态', () => {
    expect(deliveryStatusVariant('sent')).toBe('default')
    expect(deliveryStatusVariant('ok')).toBe('default')
    expect(deliveryStatusVariant('failed')).toBe('destructive')
    expect(deliveryStatusVariant('skipped')).toBe('warning')
    expect(deliveryStatusVariant('partial')).toBe('warning')
    expect(deliveryStatusVariant('none')).toBe('secondary')
    expect(deliveryStatusVariant('legacy')).toBe('outline')
  })
})

describe('declaredRecipientIds', () => {
  it('兼容数组、对象数组与分隔字符串', () => {
    expect(declaredRecipientIds(['h00914276', { id: 'z00804913' }])).toEqual(['h00914276', 'z00804913'])
    expect(declaredRecipientIds('h00914276, z00804913；zwx123456')).toEqual(['h00914276', 'z00804913', 'zwx123456'])
    expect(declaredRecipientIds(null)).toEqual([])
  })
})

describe('schedulerStateTasks', () => {
  it('读取嵌套 tasks 并忽略根字段', () => {
    const state = {
      timezone: 'Asia/Shanghai',
      tasks: {
        t1: { next_run: '2026-01-01 09:00:00', last_status: 'ok' },
        broken: 'x',
      },
    }
    expect(schedulerStateTasks(state)).toEqual({
      t1: { next_run: '2026-01-01 09:00:00', last_status: 'ok' },
    })
  })

  it('兼容旧版平铺状态', () => {
    expect(schedulerStateTasks({ t2: { last_status: 'failed' } })).toEqual({
      t2: { last_status: 'failed' },
    })
  })
})

describe('fmtDuration', () => {
  it('按毫秒 / 秒 / 分秒展示', () => {
    expect(fmtDuration(0)).toBe('0 ms')
    expect(fmtDuration(1500)).toBe('1.5 s')
    expect(fmtDuration(65_000)).toBe('1 分 5 秒')
    expect(fmtDuration(undefined)).toBe('—')
  })
})

describe('scheduleAccessView', () => {
  it('解析 governed / schedule / operatorId / canManageAgentTasks / 收件候选；owner 兼容字符串与对象形状', () => {
    expect(scheduleAccessView({
      governed: true,
      schedule: true,
      owner: 'h00914276',
      operatorId: 7,
      canManageAgentTasks: true,
      recipientCandidates: ['h00914276', ' ', 'a00000001', 'h00914276'],
    })).toEqual({
      governed: true,
      ownerLabel: 'h00914276',
      operatorId: 7,
      schedule: true,
      canManageAgentTasks: true,
      candidates: ['h00914276', 'a00000001'],
    })
    expect(scheduleAccessView({ governed: true, owner: { boundId: ' z00100001 ' } })).toEqual({
      governed: true,
      ownerLabel: 'z00100001',
      operatorId: null,
      schedule: false,
      canManageAgentTasks: false,
      candidates: [],
    })
  })

  it('缺 access / 缺字段 / 非法类型回落安全缺省（不治理、无候选、canManageAgentTasks=false）', () => {
    expect(scheduleAccessView(undefined)).toEqual({ governed: false, ownerLabel: '', operatorId: null, schedule: false, canManageAgentTasks: false, candidates: [] })
    expect(scheduleAccessView({ governed: 'yes', recipientCandidates: 'x', operatorId: 'nope', canManageAgentTasks: 1 })).toEqual({
      governed: false,
      ownerLabel: '',
      operatorId: null,
      schedule: false,
      canManageAgentTasks: false,
      candidates: [],
    })
  })
})

describe('scheduleIdentityMap', () => {
  it('按任务 id 解析 owner/reason/origin/paused/pauseStatus/note；access.identity 优先于顶层 identity', () => {
    const fromAccess = scheduleIdentityMap(
      { identity: { t1: { owner: 'h00914276', origin: 'legacy', paused: true } } },
      { identity: { t1: { owner: 'ignored' } } },
    )
    expect(fromAccess.t1).toEqual({ owner: 'h00914276', reason: '', origin: 'legacy', paused: true })
    const fromRoot = scheduleIdentityMap(undefined, { identity: { t2: { reason: 'owner 未绑定', paused: true, pauseStatus: 'skipped_owner', note: '任务 t2 无可信身份，暂停执行' } } })
    expect(fromRoot.t2).toEqual({ owner: '', reason: 'owner 未绑定', origin: '', paused: true, pauseStatus: 'skipped_owner', note: '任务 t2 无可信身份，暂停执行' })
  })

  it('空映射 / 非对象回落空；全空条目不收录', () => {
    expect(scheduleIdentityMap(undefined, undefined)).toEqual({})
    expect(scheduleIdentityMap({ identity: { t1: {} } }, undefined)).toEqual({})
    expect(scheduleIdentityMap({ identity: 'nope' }, undefined)).toEqual({})
  })
})

describe('previewDenied', () => {
  it('解析 {id, reason} 列表并过滤无 id 项；非数组回落空', () => {
    expect(previewDenied([
      { id: 'h00914276', reason: '不在当前角色推送范围' },
      { reason: '缺 id' },
      null,
      'z00100001',
    ])).toEqual([{ id: 'h00914276', reason: '不在当前角色推送范围' }])
    expect(previewDenied(undefined)).toEqual([])
  })
})
