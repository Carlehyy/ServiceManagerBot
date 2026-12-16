import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AssistantsBody } from './AssistantsPage'
import { AcpWorkspaceProvider } from './AcpWorkspacePanels'
import type { AcpWorkspaceView } from './acpWorkspace'

vi.mock('sonner', () => ({ toast: {} }))
vi.mock('./policyDraftContext', () => ({ usePolicyDraft: () => { throw new Error('助手页不得读取策略草稿') } }))

const workspace: AcpWorkspaceView = {
  agents: [{ id: 'reviewer-bot', name: '复核助手' }, { id: 'writer', name: '写作助手' }],
  revision: 'r1', status: 'ready', defaultCwd: '/tmp/work', agentRegistryStatus: 'ready', offlineAgentIds: ['writer'],
  hosts: [{ id: 'dev', kind: 'ssh', name: '开发机', target: 'demo.invalid' }],
  presets: [{ id: 'codex', name: 'Codex', remote: true, installed: false }],
  profiles: [{ id: 'writer', name: '写作助手', preset: 'codex', hostId: 'dev', cwd: '/home/demo', model: 'demo/model' }],
}

function render(data: AcpWorkspaceView) {
  return renderToStaticMarkup(createElement(AcpWorkspaceProvider, {
    workspace: data, disabled: false, onChange: async () => {}, children: createElement(AssistantsBody, { workspace: data }),
  }))
}

describe('独立助手清单', () => {
  it('检索和主机、新增入口在表格上方，页面不展示人员或策略', () => {
    const html = render(workspace)
    for (const text of ['搜索助手', '上线状态', '主机管理', '新增助手']) {
      expect(html).toContain(text)
      expect(html.indexOf(text)).toBeLessThan(html.indexOf('<table '))
    }
    expect(html).toContain('data-slot="data-grid-table"')
    expect(html).toContain('data-slot="data-grid-scroll-area"')
    expect(html).not.toMatch(/策略|角色|白名单|绑定|分配/)
  })

  it('一行一个助手，展示对应主机、预设、状态与行内操作', () => {
    const rows = render(workspace).match(/<tr\b[^>]*>.*?<\/tr>/gs)!
    expect(rows).toHaveLength(3)
    for (const text of ['复核助手', 'reviewer-bot', '机主登记', '本地主机', '已上线', '测试连接', '下线']) expect(rows[1]).toContain(text)
    for (const text of ['写作助手', 'writer', 'Codex', 'demo/model', 'SSH · 开发机', '已下线', '配置', '测试连接', '上线']) expect(rows[2]).toContain(text)
    expect(rows[2]).not.toContain('/home/demo')
  })

  it('空登记依然可以管理主机和创建助手', () => {
    const html = render({ ...workspace, agents: [], profiles: [], offlineAgentIds: [], status: 'missing', agentRegistryStatus: 'missing' })
    expect(html).toContain('还没有助手')
    expect(html).toContain('新增助手')
    expect(html).toContain('主机管理')
  })
})
