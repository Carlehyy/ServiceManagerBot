import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AcpRowActions, AcpWorkspaceActions, AcpWorkspaceProvider } from './AcpWorkspacePanels'
import { EnvironmentChoices } from './AcpSetupDialog'
import type { AcpWorkspaceView } from './acpWorkspace'

vi.mock('sonner', () => ({ toast: {} }))
const workspace: AcpWorkspaceView = {
  revision: 'r1', status: 'ready', agentRegistryStatus: 'ready', offlineAgentIds: ['writer'],
  agents: [{ id: 'owner', name: '机主助手' }, { id: 'writer', name: '写作助手' }],
  hosts: [{ id: 'dev', kind: 'ssh', target: 'dev', name: '开发机' }, { id: 'wsl', kind: 'wsl', target: 'Ubuntu', name: '实验室' }],
  profiles: [{ id: 'writer', name: '写作助手', preset: 'codex', cwd: '/tmp/writer' }],
  presets: [{ id: 'codex', name: 'Codex', installed: true, remote: true }], defaultCwd: '/tmp',
}

function render(agentId?: string, patch: Partial<AcpWorkspaceView> = {}, disabled = false) {
  const children = agentId ? createElement(AcpRowActions, { agentId }) : createElement(AcpWorkspaceActions)
  return renderToStaticMarkup(createElement(AcpWorkspaceProvider, { workspace: { ...workspace, ...patch }, disabled, onChange: async () => {}, children }))
}

describe('新增助手的预设选择', () => {
  const available = { id: 'codex', name: 'Codex', command: 'codex-acp', installed: true, installPackages: [], instructions: '' }
  const missing = { ...available, id: 'pi', name: 'Pi', command: 'pi-acp', installed: false }

  it('可用环境是选择按钮，未检测到的环境仅展示名称', () => {
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, { entries: [missing, available], selected: 'codex', onSelect: vi.fn() }))
    const buttons = html.match(/<button\b.*?<\/button>/g) ?? []
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toContain('aria-pressed="true"')
    expect(buttons[0]).toContain('Codex')
    expect(buttons[0]).toContain('已检测到')
    expect(html).toMatch(/未检测到.*>Pi</)
  })

  it('没有任何可用环境时引导去主机管理，过期选择不会保留按钮', () => {
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, { entries: [missing], selected: 'pi', onSelect: vi.fn() }))
    expect(html).toContain('请先在主机管理中安装')
    expect(html).not.toContain('<button')
  })
})

describe('助手与主机操作', () => {
  it('主机数含内置本机，空清单可直接新增', () => {
    expect(render()).toContain('主机管理 · 3')
    expect(render(undefined, { hosts: [] })).toContain('主机管理 · 1')
    expect(render()).toContain('新增助手')
  })
  it('禁用状态和无效登记防止继续提交', () => {
    for (const html of [render(undefined, {}, true), render(undefined, { status: 'invalid' }), render('writer', { agentRegistryStatus: 'invalid' })]) {
      const buttons = html.match(/<button\b[^>]*>/g)!
      expect(buttons.length).toBeGreaterThan(0)
      expect(buttons.every(button => button.includes('disabled=""'))).toBe(true)
    }
  })
  it('下线时仍允许诊断，受管理的助手可以配置和删除', () => {
    const html = render('writer')
    for (const label of ['配置', '测试连接', '上线', '删除助手 写作助手']) expect(html).toContain(label)
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('下线')
  })
  it('机主登记只允许诊断和上下线', () => {
    const html = render('owner')
    expect(html).toContain('测试连接')
    expect(html).toContain('下线')
    expect(html).not.toMatch(/配置|删除/)
    expect(render('owner', { offlineAgentIds: ['owner'] })).toContain('上线')
  })
})
