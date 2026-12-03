import { describe, expect, it } from 'vitest'
import { canCreateTask, taskActionGate } from './gate'
import type { ScheduleAccessView, ScheduleIdentityView } from './format'

/**
 * 定时任务动作门禁回归（对齐 apps/smbot/src/admin/schedule.ts 合同）：
 * 查看/编辑执行内容（含重新启用）/暂停/删除分级；非 owner 不发送 execution patch；
 * 绑定状态控制暂停/删除；canManageAgentTasks（绑定+schedule+agent）控制创建/编辑/启用；
 * 非治理旧轨维持旧交互，不由新字段推断权限。
 */

function access(patch: Partial<ScheduleAccessView> = {}): ScheduleAccessView {
  return {
    governed: true,
    ownerLabel: 'h00914276',
    operatorId: 7,
    schedule: true,
    canManageAgentTasks: true,
    candidates: [],
    ...patch,
  }
}

function identity(patch: Partial<ScheduleIdentityView> = {}): ScheduleIdentityView {
  return { owner: 'h00914276', reason: '', origin: 'chat', paused: false, ...patch }
}

describe('taskActionGate：查看/编辑/暂停/启用/删除分级', () => {
  it('非治理旧轨全开（不使用 canManageAgentTasks 等新字段推断权限）', () => {
    const gate = taskActionGate(
      access({ governed: false, ownerLabel: '', operatorId: null, canManageAgentTasks: false }),
      { origin: 'admin', webOperatorId: 99 },
      identity({ owner: 'someone-else', origin: 'admin' }),
    )
    expect(gate.view).toBe(true)
    expect(gate.editExecution).toBe(true)
    expect(gate.pause).toBe(true)
    expect(gate.enable).toBe(true)
    expect(gate.remove).toBe(true)
    expect(gate.paused).toBe(false)
  })

  it('未绑定登录（Bearer 无会话）治理下只能查看：暂停/删除也不可用', () => {
    const gate = taskActionGate(access({ ownerLabel: '', operatorId: null }), { origin: 'chat' }, identity())
    expect(gate.editorBound).toBe(false)
    expect(gate.view).toBe(true)
    expect(gate.editExecution).toBe(false)
    expect(gate.pause).toBe(false)
    expect(gate.enable).toBe(false)
    expect(gate.remove).toBe(false)
  })

  it('可信 owner 本人（chat origin）可编辑执行内容/重新启用；可暂停/删除', () => {
    const gate = taskActionGate(access(), { origin: 'chat' }, identity())
    expect(gate.editExecution).toBe(true)
    expect(gate.enable).toBe(true)
    expect(gate.pause).toBe(true)
    expect(gate.remove).toBe(true)
  })

  it('非 owner（绑定有效）只保留暂停/删除：不发送 execution patch', () => {
    const gate = taskActionGate(access(), { origin: 'chat' }, identity({ owner: 'z00100001' }))
    expect(gate.editExecution).toBe(false)
    expect(gate.enable).toBe(false)
    expect(gate.pause).toBe(true)
    expect(gate.remove).toBe(true)
    expect(gate.view).toBe(true)
  })

  it('admin origin 任务须同一后台账号（webOperatorId === operatorId）才可信', () => {
    const same = taskActionGate(access(), { origin: 'admin', webOperatorId: 7 }, identity({ origin: 'admin' }))
    expect(same.editExecution).toBe(true)
    const other = taskActionGate(access(), { origin: 'admin', webOperatorId: 8 }, identity({ origin: 'admin' }))
    expect(other.editExecution).toBe(false)
    expect(other.pause).toBe(true)
    expect(other.remove).toBe(true)
  })

  it('owner 工号一致但 canManageAgentTasks=false（schedule/agent 撤权）：不能编辑执行内容或重新启用，暂停/删除不受影响', () => {
    const gate = taskActionGate(access({ canManageAgentTasks: false }), { origin: 'chat' }, identity())
    expect(gate.editExecution).toBe(false)
    expect(gate.enable).toBe(false)
    expect(gate.pause).toBe(true)
    expect(gate.remove).toBe(true)
  })

  it('无效身份记录不复活：identity.owner 为空（无标记/不生效/绑定已变）任何人都不能编辑或重新启用', () => {
    for (const reason of ['no_trusted_marker', 'owner_not_active', 'operator_binding_changed']) {
      const gate = taskActionGate(access(), { origin: 'unknown' }, identity({ owner: '', reason, origin: 'unknown', paused: true, pauseStatus: 'skipped_owner' }))
      expect(gate.editExecution).toBe(false)
      expect(gate.enable).toBe(false)
      expect(gate.pause).toBe(true)
      expect(gate.remove).toBe(true)
      expect(gate.paused).toBe(true)
    }
  })

  it('identity 缺省（旧数据/未返回）按无可信身份 fail-closed', () => {
    const gate = taskActionGate(access(), { origin: 'chat' }, undefined)
    expect(gate.editExecution).toBe(false)
    expect(gate.pause).toBe(true)
  })

  it('闸门暂停状态与说明仅作展示透传（门禁看 canManageAgentTasks，不据 paused 推断权限）', () => {
    const gate = taskActionGate(
      access({ canManageAgentTasks: true }),
      { origin: 'chat' },
      identity({ paused: true, pauseStatus: 'skipped_denied', note: '任务 owner h00914276 当前无 schedule 能力（已撤权），暂停执行' }),
    )
    expect(gate.paused).toBe(true)
    expect(gate.note).toContain('已撤权')
    // 展示与门禁分离：可信 owner 且 canManageAgentTasks 时仍可编辑（服务端保存时按最新策略复检）
    expect(gate.editExecution).toBe(true)
    expect(gate.enable).toBe(true)
  })
})

describe('canCreateTask：创建门禁', () => {
  it('非治理旧轨允许创建（不看新字段）', () => {
    expect(canCreateTask(access({ governed: false, ownerLabel: '', canManageAgentTasks: false })).allowed).toBe(true)
  })

  it('治理下需绑定工号及任务能力，定时推送候选不影响创建门禁', () => {
    expect(canCreateTask(access({ ownerLabel: '' }))).toEqual({
      allowed: false,
      reason: '当前后台账号未绑定 WeLink 工号，不能创建定时任务（请在「权限配置 · 用户配置」完成绑定）',
    })
    const pushWithoutTaskManagement = canCreateTask(access({
      canManageAgentTasks: false,
      candidates: ['w001'],
    }))
    expect(pushWithoutTaskManagement.allowed).toBe(false)
    expect(pushWithoutTaskManagement.reason).toContain('schedule + agent')
    expect(canCreateTask(access({ candidates: [] }))).toEqual({ allowed: true, reason: '' })
  })
})
