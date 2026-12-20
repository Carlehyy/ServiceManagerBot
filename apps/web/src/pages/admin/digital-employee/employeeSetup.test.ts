import { describe, expect, it } from 'vitest'
import { employeeSetupGuide, employeeSetupStatusText, type EmployeeSetupWorkspace } from './employeeSetup'

function workspace(overrides: Partial<EmployeeSetupWorkspace> = {}): EmployeeSetupWorkspace {
  return {
    hosts: [], profiles: [], agents: [], offlineAgentIds: [], sharedProfiles: [],
    daemon: { enabled: true, disabledReason: null }, nodes: {},
    ...overrides,
  }
}

describe('数字员工开始使用清单', () => {
  it('没有电脑时提示先添加电脑，并明确 DeepSeek 可一键安装', () => {
    const guide = employeeSetupGuide(workspace())
    expect(guide.steps).toMatchObject([
      { id: 'computer', status: 'not_started', action: 'computers', actionLabel: '添加电脑' },
      { id: 'agent', status: 'not_started', action: null },
      { id: 'assistant', status: 'not_started', action: 'new', actionLabel: '新增助手' },
    ])
    expect(guide.steps[1]?.description).toContain('DeepSeek 支持一键安装')
  })

  it('电脑接入未开通时告知联系管理员，并保留共享路径', () => {
    const guide = employeeSetupGuide(workspace({ daemon: { enabled: false, disabledReason: '接入暂不可用' } }))
    expect(guide.steps[0]).toMatchObject({ status: 'pending', action: null, description: '接入暂不可用' })
    expect(guide.contactAdmin).toBe(true)
  })

  it('有电脑但全离线时提示确认 Daemon；在线后标记电脑步骤完成', () => {
    const offline = workspace({ hosts: [{ id: 'pc' }], nodes: { pc: { state: 'offline' } } })
    expect(employeeSetupGuide(offline).steps[0]).toMatchObject({ status: 'pending', action: 'computers', actionLabel: '查看电脑' })
    const online = workspace({ hosts: [{ id: 'pc' }], nodes: { pc: { state: 'online' } } })
    expect(employeeSetupGuide(online).steps[0]).toMatchObject({ status: 'complete' })
    const revoked = workspace({ hosts: [{ id: 'pc' }], nodes: { pc: { state: 'revoked' } } })
    expect(employeeSetupGuide(revoked).steps[0]).toMatchObject({ status: 'pending', actionLabel: '重新配对' })
  })

  it('已有 Agent 但都未启用时直达助手管理；启用后第三步完成', () => {
    const base = workspace({
      hosts: [{ id: 'pc' }], nodes: { pc: { state: 'online' } },
      profiles: [{ id: 'helper' }], agents: [{ id: 'helper' }], offlineAgentIds: ['helper'],
    })
    expect(employeeSetupGuide(base).steps[1]).toMatchObject({ status: 'complete', action: 'new', actionLabel: '新增助手' })
    expect(employeeSetupGuide(base).steps[2]).toMatchObject({ status: 'not_started', action: 'assistants', actionLabel: '去启用' })
    expect(employeeSetupGuide({ ...base, offlineAgentIds: [] }).steps[2]).toMatchObject({ status: 'complete', action: null })
  })

  it('没有自有电脑的用户已有可用共享助手时第三步完成，不误导其新增个人助手', () => {
    const guide = employeeSetupGuide(workspace({ sharedProfiles: [{ id: 'shared', offline: false }] }))
    expect(guide.steps[2]).toMatchObject({ status: 'complete', action: null })
  })

  it('状态文案覆盖未开始、待处理和完成', () => {
    expect(employeeSetupStatusText('not_started')).toBe('未开始')
    expect(employeeSetupStatusText('pending')).toBe('待处理')
    expect(employeeSetupStatusText('complete')).toBe('已完成')
  })
})
