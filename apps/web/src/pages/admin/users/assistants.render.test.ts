import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AssistantsBody, AssistantsPage } from './AssistantsPage'
import { AcpWorkspaceProvider } from './AcpWorkspacePanels'
import type { AcpWorkspaceView } from './acpWorkspace'

vi.mock('sonner', () => ({ toast: {} }))
vi.mock('./policyDraftContext', () => ({ usePolicyDraft: () => { throw new Error('助手页不得读取策略草稿') } }))

const workspace: AcpWorkspaceView = {
  agents: [{ id: 'reviewer-bot', name: '待绑定助手' }, { id: 'writer', name: '写作助手' }],
  revision: 'r1', secretsStatus: 'ready', status: 'ready', agentRegistryStatus: 'ready', offlineAgentIds: ['writer'],
  hosts: [{ id: 'dev', kind: 'ssh', os: 'windows', name: '开发机', target: 'demo.invalid', ownerId: 1 }],
  presets: [{ id: 'zcode', name: 'ZCode', remote: true, installed: false }],
  profiles: [{ id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\work', model: 'demo/model', ownerId: 1, welinkConfigured: true }],
}

function render(data: AcpWorkspaceView) {
  return renderToStaticMarkup(createElement(AcpWorkspaceProvider, {
    workspace: data, disabled: false, onChange: async () => {}, children: createElement(AssistantsBody, { workspace: data }),
  }))
}

describe('独立助手清单', () => {
  it('检索和远程主机、新增入口位于表格上方，不出现本机、WSL 或策略内容', () => {
    const html = render(workspace)
    for (const text of ['搜索助手', '启用状态', '主机管理', '新增助手']) {
      expect(html).toContain(text)
      expect(html.indexOf(text)).toBeLessThan(html.indexOf('<table '))
    }
    expect(html).toContain('data-slot="data-grid-table"')
    expect(html).toContain('data-slot="data-grid-scroll-area"')
    expect(html).not.toMatch(/本机|WSL|策略|角色|白名单|分配/)
  })

  it('名称 ID 左对齐，其余主要列与操作居中，启用列使用 Switch', () => {
    const html = render(workspace)
    const header = html.match(/<thead\b.*?<\/thead>/s)![0]
    expect(header).toContain('助手名称 / ID')
    expect(header).toContain('text-left')
    expect(header.match(/text-center/g)!.length).toBeGreaterThanOrEqual(4)
    expect(html).toContain('role="switch"')
    const presetHeader = header.match(/<th\b[^>]*data-col-id="preset"[^>]*>.*?<\/th>/s)?.[0]
    const enabledHeader = header.match(/<th\b[^>]*data-col-id="enabled"[^>]*>.*?<\/th>/s)?.[0]
    expect(presetHeader).toContain('Agent')
    expect(enabledHeader).toContain('启用')
  })

  it('一行一个助手，展示一对一主机、固定 Agent、启停和独立操作', () => {
    const rows = render(workspace).match(/<tr\b[^>]*>.*?<\/tr>/gs)!
    expect(rows).toHaveLength(3)
    for (const text of ['待绑定助手', 'reviewer-bot', '未绑定 Agent', '未绑定主机', '已启用', '测试连接']) expect(rows[1]).toContain(text)
    expect(rows[1]).not.toMatch(/上线|下线/)
    for (const text of ['写作助手', 'writer', 'ZCode', 'demo/model', 'Windows SSH · 开发机', '已停用', '配置', '测试连接', '删除']) expect(rows[2]).toContain(text)
    expect(rows[2]).not.toContain('C:\\work')
    expect(rows[2]).not.toMatch(/连接成功|连接失败/)
  })

  it('加载状态与资源表提供可访问名称，窄屏由表格容器横向滚动', () => {
    const loading = renderToStaticMarkup(createElement(AssistantsPage))
    expect(loading).toContain('role="status"')
    expect(loading).toContain('正在加载助手')
    const html = render(workspace)
    expect(html).toContain('aria-label="助手资源列表"')
    expect(html).toContain('min-w-[48rem]')
    // 横向滚动由 data-grid 的滚动区负责，不靠页面再写一个 overflow 类。
    expect(html).toMatch(/data-slot="data-grid-scroll-area"[^>]*aria-label="助手资源列表"/)
    const hint = html.match(/<p[^>]*>左右滑动查看主机与操作<\/p>/)?.[0]
    expect(hint).toContain('sm:hidden')
    expect(hint).toContain('border-t')
  })

  it('空登记和筛选空态均保留可用的新增与主机管理入口', () => {
    const html = render({ ...workspace, agents: [], profiles: [], offlineAgentIds: [], status: 'missing', agentRegistryStatus: 'missing' })
    expect(html).toContain('还没有助手')
    expect(html).toContain('新增助手')
    expect(html).toContain('主机管理')
    expect(html).toContain('远程 SSH 主机')
  })
})
