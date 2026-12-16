import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AcpEnableControl, AcpRowActions, AcpWorkspaceActions, AcpWorkspaceProvider, TestConnectionActions } from './AcpWorkspacePanels'
import { EnvironmentChoices, EnvironmentList } from './AcpSetupDialog'
import type { AcpWorkspaceView } from './acpWorkspace'

vi.mock('sonner', () => ({ toast: {} }))
const workspace: AcpWorkspaceView = {
  revision: 'r1', secretsStatus: 'ready', status: 'ready', agentRegistryStatus: 'ready', offlineAgentIds: ['writer'],
  agents: [{ id: 'owner', name: '待绑定助手' }, { id: 'writer', name: '写作助手' }],
  hosts: [
    { id: 'dev', kind: 'ssh', os: 'windows', target: 'dev', name: 'Windows 开发机', ownerId: 1 },
    { id: 'lab', kind: 'ssh', os: 'linux', target: 'lab', name: 'Linux 实验室', ownerId: 2 },
  ],
  profiles: [{ id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\writer', ownerId: 1, welinkConfigured: true }],
  presets: [
    { id: 'zcode', name: 'ZCode', installed: true, remote: true },
    { id: 'codeagent', name: 'CodeAgent 3.x', installed: true, remote: true },
    { id: 'deepseek', name: 'DeepSeek', installed: true, remote: true },
  ],
}

function render(agentId?: string, patch: Partial<AcpWorkspaceView> = {}, disabled = false) {
  const children = agentId ? createElement(AcpRowActions, { agentId }) : createElement(AcpWorkspaceActions)
  return renderToStaticMarkup(createElement(AcpWorkspaceProvider, { workspace: { ...workspace, ...patch }, disabled, onChange: async () => {}, children }))
}

function renderEnable(agentId: string, patch: Partial<AcpWorkspaceView> = {}, disabled = false) {
  return renderToStaticMarkup(createElement(AcpWorkspaceProvider, {
    workspace: { ...workspace, ...patch }, disabled, onChange: async () => {}, children: createElement(AcpEnableControl, { agentId }),
  }))
}

describe('新增助手的固定 Agent 选择', () => {
  const available = { id: 'zcode', name: 'ZCode', command: 'zcode-acp', installed: true, installPackages: [], instructions: '' }
  const missing = { ...available, id: 'codeagent', name: 'CodeAgent3.x', command: 'codeagent', installed: false }

  it('可用环境使用 ToggleGroup，未检测到的环境只展示状态', () => {
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, { entries: [missing, available], selected: 'zcode', onSelect: vi.fn() }))
    const buttons = html.match(/<button\b.*?<\/button>/g) ?? []
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toContain('data-state="on"')
    expect(buttons[0]).toContain('ZCode')
    expect(buttons[0]).toContain('已检测到')
    expect(html).toMatch(/未检测到.*CodeAgent3.x/)
  })

  it('环境列表在未检测到的条目下显示缺失原因，没有原因时不额外渲染', () => {
    const reason = '未找到 CodeAgent 程序文件，请使用安装程序安装。'
    const html = renderToStaticMarkup(createElement(EnvironmentList, {
      entries: [{ ...missing, missing: reason }, { ...missing, id: 'deepseek', name: 'DeepSeek' }],
      locked: false, installing: '', onUse: vi.fn(), onInstall: vi.fn(),
    }))
    expect(html).toContain('未检测到')
    expect(html).toContain(reason)
    expect(html.indexOf('CodeAgent3.x')).toBeLessThan(html.indexOf(reason))
    expect(html.match(/text-xs leading-5 text-muted-foreground/g)).toHaveLength(1)
  })

  it('没有受支持环境时使用 Empty，不渲染可操作按钮', () => {
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, { entries: [], selected: '', onSelect: vi.fn() }))
    expect(html).toContain('未发现受支持的 Agent')
    expect(html).not.toContain('<button')
  })
})

describe('助手与主机操作', () => {
  it('主机数不再包含内置本机，空清单也可直接新增', () => {
    expect(render()).toContain('主机管理 · 2')
    expect(render(undefined, { hosts: [] })).toContain('主机管理 · 0')
    expect(render()).toContain('新增助手')
    expect(render()).not.toMatch(/本机|WSL/)
  })

  it('禁用状态和无效登记防止继续提交', () => {
    for (const html of [render(undefined, {}, true), render(undefined, { status: 'invalid' }), render('writer', { agentRegistryStatus: 'invalid' })]) {
      const buttons = html.match(/<button\b[^>]*>/g)!
      expect(buttons.length).toBeGreaterThan(0)
      expect(buttons.every(button => button.includes('disabled=""'))).toBe(true)
    }
    expect(renderEnable('writer', {}, true)).toContain('disabled=""')
  })

  it('受管理助手可配置、测试和删除，测试结果不写进行内', () => {
    const html = render('writer')
    for (const label of ['配置', '测试连接', '删除']) expect(html).toContain(label)
    expect(html).not.toMatch(/上线|下线|连接成功|连接失败/)
    expect(html).not.toContain('C:\\writer')
  })

  it('旧机主登记没有远程 profile 时不展示必然失败的改绑或删除动作', () => {
    const html = render('owner')
    expect(html).toContain('测试连接')
    expect(html).not.toContain('配置')
    expect(html).not.toContain('删除')
  })

  it('凭据不可读只影响凭据替换，不锁住配置、测试、启停或主机入口', () => {
    const patch: Partial<AcpWorkspaceView> = {
      secretsStatus: 'unavailable',
      profiles: [{ ...workspace.profiles[0]!, welinkConfigured: null }],
    }
    expect(render('writer', patch)).not.toContain('disabled=""')
    expect(renderEnable('writer', patch)).not.toContain('disabled=""')
    expect(render(undefined, patch)).not.toContain('disabled=""')
  })

  it('启用列使用受控 Switch，当前状态与可访问名称一致', () => {
    const enabled = renderEnable('owner')
    expect(enabled).toContain('role="switch"')
    expect(enabled).toContain('aria-checked="true"')
    expect(enabled).toContain('停用助手 待绑定助手')
    expect(enabled).toContain('已启用')
    const disabled = renderEnable('writer')
    expect(disabled).toContain('aria-checked="false"')
    expect(disabled).toContain('启用助手 写作助手')
    expect(disabled).toContain('已停用')
  })
})

describe('测试连接失败后的 SSH 恢复入口', () => {
  it('失败且有绑定主机时提供 SSH 设置，同时保留关闭与重新测试', () => {
    const html = renderToStaticMarkup(createElement(TestConnectionActions, {
      testing: false,
      outcome: { ok: false, error: 'SSH 非交互连接失败' },
      onClose: vi.fn(), onRetry: vi.fn(), onSshSetup: vi.fn(),
    }))
    for (const label of ['关闭', 'SSH 设置', '重新测试']) expect(html).toContain(label)
    expect(html.indexOf('关闭')).toBeLessThan(html.indexOf('SSH 设置'))
    expect(html.indexOf('SSH 设置')).toBeLessThan(html.indexOf('重新测试'))
  })

  it('没有绑定主机时不显示 SSH 设置，但失败结果仍可重试', () => {
    const html = renderToStaticMarkup(createElement(TestConnectionActions, {
      testing: false,
      outcome: { ok: false, error: '连接失败' },
      onClose: vi.fn(), onRetry: vi.fn(),
    }))
    expect(html).not.toContain('SSH 设置')
    expect(html).toContain('重新测试')
    expect(html).toContain('关闭')
  })

  it('成功或测试进行中不显示 SSH 设置，避免无关恢复动作', () => {
    const success = renderToStaticMarkup(createElement(TestConnectionActions, {
      testing: false, outcome: { ok: true, models: [] },
      onClose: vi.fn(), onRetry: vi.fn(), onSshSetup: vi.fn(),
    }))
    expect(success).not.toContain('SSH 设置')
    expect(success).toContain('重新测试')
    const testing = renderToStaticMarkup(createElement(TestConnectionActions, {
      testing: true, onClose: vi.fn(), onRetry: vi.fn(), onSshSetup: vi.fn(),
    }))
    expect(testing).not.toMatch(/SSH 设置|重新测试/)
    expect(testing).toContain('关闭')
  })
})
