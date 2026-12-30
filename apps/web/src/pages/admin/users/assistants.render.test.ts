import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AssistantsBody, AssistantsPage } from './AssistantsPage'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AssistantMetrics } from './AssistantInsights'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { AcpShareControl, AcpWorkspaceProvider, sharingImpact } from './AcpWorkspacePanels'
import type { AcpWorkspaceView } from './acpWorkspace'
import * as openbot from './OpenBotControls'
import panelsSource from './AcpWorkspacePanels.tsx?raw'

vi.mock('sonner', () => ({ toast: {} }))

const workspace: AcpWorkspaceView = {
  agents: [{ id: 'reviewer-bot', name: '待绑定助手' }, { id: 'writer', name: '写作助手' }, { id: 'shared-review', name: '共享复核助手' }],
  revision: 'r1', secretsStatus: 'ready', status: 'ready', agentRegistryStatus: 'ready', offlineAgentIds: ['writer'],
  hosts: [{ id: 'dev', kind: 'daemon', os: 'windows', name: '开发机', ownerId: 1, default: true }],
  nodes: { dev: { state: 'online', lastSeenAt: 1_700_000_000_000, daemonVersion: '1.2.0', computerName: 'DEV-PC', os: 'Windows 10.0.22631', update: null } },
  daemon: { enabled: true, pairingEnabled: true, serverUrl: 'wss://platform:8443', release: { version: '1.3.0', sha256: 'a'.repeat(64), size: 1024 }, disabledReason: null },
  presets: [{ id: 'zcode', name: 'ZCode', remote: true, installed: false }],
  profiles: [{ id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\work', model: 'demo/model', ownerId: 1, welinkConfigured: true, canShare: true }],
  sharedProfiles: [{ id: 'shared-review', name: '共享复核助手', preset: 'deepseek', hostName: '同事电脑', model: 'demo/shared', offline: false }],
  sharingEnabled: true,
}

function render(workspace: AcpWorkspaceView, action: 'hosts' | null = null, toolbarHost?: HTMLElement | null) {
  return renderToStaticMarkup(createElement(WorkspaceTabs, { value: action ?? 'assistants' },
    createElement(AcpWorkspaceProvider, {
      workspace, disabled: false, onChange: async () => {},
      children: createElement(TooltipProvider, { children: createElement(AssistantsBody, { workspace, action, toolbarHost, selectTab: vi.fn() }) }),
    })))
}

describe('独立助手清单', () => {
  it('显示七列，执行引擎与模型入口均按助手展示', () => {
    const html = render({ ...workspace, profiles: [{ ...workspace.profiles[0]!, description: '整理文档与核对术语' }] })
    const header = html.match(/<thead\b.*?<\/thead>/s)?.[0]
    expect(header).toMatch(/助手名称.*助手描述.*执行引擎.*启用状态.*模型列表.*对话数量.*操作总览/s)
    expect(html).toContain('整理文档与核对术语')
    expect(html).toContain('ZCode')
    expect(html).toContain('DeepSeek Harness')
    expect(html).toContain('待读取，查看 写作助手 的模型列表')
    const modelButton = html.match(/<button\b[^>]*id="assistant-model-list-writer"[^>]*>.*?<\/button>/s)?.[0]
    expect(modelButton).toMatch(/>待读取<\/span><\/button>$/)
    expect(modelButton).not.toContain('<svg')
    expect(html).not.toContain('demo/model')
  })

  it('同步的 OpenBot 沿用名册链接，只允许本人测试、停用，不提供 ACP 配置和共享开关', () => {
    const id = 'ob:' + 'a'.repeat(32)
    const hook = vi.spyOn(openbot, 'useOpenBot').mockReturnValue({
      catalog: {
        connections: [], revision: 'r2',
        bots: [{ id, hostId: 'dev', name: '技术支持', enabled: true, hidden: false, missing: false }],
      },
      failure: '', errors: {}, pending: '', run: async () => false, reload: async () => {},
    })
    try {
      const rows = render(workspace).match(/<tr\b[^>]*>.*?<\/tr>/gs)!
      const bot = rows.find(row => row.includes('技术支持'))
      expect(bot).toContain('/digital-employee?agent=' + encodeURIComponent(id))
      expect(bot).toContain('测试连接')
      expect(bot).toContain('aria-label="查看 技术支持 详情"')
      expect(bot).toContain('role="switch"')
      expect(bot).not.toMatch(/配置|共享|删除/)
    } finally { hook.mockRestore() }
  })

  it('同事共享的助手标注「同事共享」，并说明可以在数字员工里与它对话', () => {
    const html = render(workspace)
    expect(html).toMatch(/>同事共享<\//)
    expect(html).toContain('aria-label="与 共享复核助手 进行对话"')
  })

  it('开启共享前把后果说清楚：别人能和这台电脑上的助手对话（确认区只在待确认开启时出现）', () => {
    const note = sharingImpact(true)
    expect(sharingImpact(false)).toContain('不能再通过共享使用')
    expect(render(workspace)).not.toContain(note)
    for (const text of ['全体成员可以在「数字员工」里和这个助手对话', '仍运行在你的电脑上', '使用你的 Agent 登录', '相同的工具执行权限', '无需逐次确认']) expect(note).toContain(text)
    // 说明里不写内部路径、令牌一类的字样。
    expect(note).not.toMatch(/token|secret|password|[A-Z]:\\/i)
  })

  it('共享开关跟着服务端给的 sharingEnabled / canShare 走；两者都不成立时（管理员、纯 Bearer、他人助手）只显示不可开关', () => {
    // 组件不做角色判断：开关出不出只看服务端按当前账号派生的两个字段。
    const own = { ...workspace.profiles[0]!, canShare: true }
    const foreign = { ...own, id: 'foreign', name: '他人助手', ownerId: 2, canShare: false }
    const ownerOnlyView = { ...workspace, sharingEnabled: false, agents: [{ id: own.id, name: own.name }, { id: foreign.id, name: foreign.name }], profiles: [own, foreign] }
    const controls = (view: AcpWorkspaceView) => renderToStaticMarkup(createElement(AcpWorkspaceProvider, {
      workspace: view, disabled: false, onChange: async () => {},
      children: createElement('div', null,
        createElement(AcpShareControl, { agentId: own.id }), createElement(AcpShareControl, { agentId: foreign.id })),
    }))
    const html = controls(ownerOnlyView)
    expect(html).toContain('aria-label="开启共享 写作助手"')
    expect(html).toContain('仅所有者可共享')
    expect(html.match(/aria-label="开启共享 /g) ?? []).toHaveLength(1)
    expect(panelsSource).toContain('workspace.sharingEnabled !== true && profile.canShare !== true')
    // 管理员与纯 Bearer 的视图两个字段都不成立：名下有助手、看得到共享助手，也只有只读标签。
    const bearerView = controls({ ...ownerOnlyView, profiles: [foreign, { ...own, canShare: false }] })
    expect(bearerView).toContain('仅所有者可共享')
    expect(bearerView.match(/aria-label="开启共享 /g) ?? []).toHaveLength(0)
  })

  it('默认显示助手，电脑深链直接显示表格', () => {
    const page = renderToStaticMarkup(createElement(AssistantsPage))
    const triggers = page.match(/<button\b[^>]*role="tab"[^>]*>.*?<\/button>/gs) ?? []
    expect(triggers.find(trigger => trigger.includes('aria-selected="true"'))).toMatch(/我的助手<\/button>$/)
    for (const [name, swatch] of [['我的助手', 'violet'], ['我的电脑', 'blue'], ['我的通道', 'teal']]) {
      const trigger = triggers.find(item => item.endsWith(name + '</button>'))
      expect(trigger).toContain(`data-swatch="${swatch}"`)
      expect(trigger).toMatch(/<svg[^>]*aria-hidden="true"/)
    }
    expect(page).not.toContain('加载通道')
    const html = render(workspace, 'hosts')
    expect(html).toContain('开发机')
    expect(html).not.toContain('DEV-PC')
    expect(html).toContain('关联助手')
    expect(html).not.toContain('搜索助手')
  })

  it('通道深链直接展示六种来源的加载态，无需等待助手或电脑', () => {
    vi.stubGlobal('window', { location: { hash: '#channels' } })
    try {
      const html = renderToStaticMarkup(createElement(AssistantsPage))
      const activeTab = html.match(/<button\b[^>]*role="tab"[^>]*aria-selected="true"[^>]*>.*?<\/button>/s)?.[0]
      expect(activeTab).toMatch(/我的通道<\/button>$/)
      expect(html).toContain('aria-label="加载通道"')
      expect(html.match(/data-slot="skeleton"/g)).toHaveLength(6)
      expect(html).not.toMatch(/正在加载助手|助手概览|电脑概览|人员名单|保存权限策略/)
    } finally { vi.unstubAllGlobals() }
  })

  it('检索和新增入口位于表格上方，不出现本机、WSL、SSH 或策略内容', () => {
    const html = render(workspace)
    for (const text of ['搜索助手', '启用状态', '添加助手']) {
      expect(html).toContain(text)
      expect(html.indexOf(text)).toBeLessThan(html.indexOf('<table '))
    }
    expect(html).toContain('data-slot="data-grid-table"')
    expect(html).toContain('data-slot="data-grid-scroll-area"')
    expect(html).not.toMatch(/本机|WSL|SSH|策略|角色|白名单|分配/)
  })

  it('页面已提供顶部工具栏时，清单内不再显示重复的添加按钮', () => {
    expect(render(workspace, null, null)).not.toContain('添加助手</button>')
    expect(render(workspace, 'hosts', null)).not.toContain('添加电脑</button>')
  })

  it('清单先显示操作，统计和周期放在清单下方', () => {
    const html = render(workspace)
    const header = html.match(/<thead\b.*?<\/thead>/s)![0]
    expect(header).toContain('启用')
    expect(header).toContain('操作')
    expect(header).not.toMatch(/助手名称 \/ ID|Agent|所属电脑|完成率|可用状态|共享/)
    expect(html.indexOf('对话统计')).toBeGreaterThan(html.indexOf('</table>'))
    expect(html.indexOf('统计周期')).toBeGreaterThan(html.indexOf('</table>'))
  })

  it('完成率显示有效样本数，只有中断或没对话时显示暂无样本', () => {
    const renderCounts = (failed: number, interrupted: number) =>
      renderToStaticMarkup(createElement(AssistantMetrics, {
        counts: { complete: 0, failed, interrupted, elapsedMs: 0, timed: 0 },
      }))
    expect(renderCounts(0, 0)).toContain('暂无样本')
    expect(renderCounts(0, 2)).toContain('暂无样本')
    expect(renderCounts(0, 2)).not.toContain('0.0%')
    expect(renderCounts(1, 2)).toContain('0.0%')
    expect(renderCounts(1, 2)).toContain('样本 1 轮')
  })

  it('一行一个助手，可管理时有启用开关和直接操作，共享助手保持只读', () => {
    const rows = render(workspace).match(/<tr\b[^>]*>.*?<\/tr>/gs)!
    expect(rows).toHaveLength(4)
    for (const text of ['待绑定助手', '未绑定', '测试连接']) expect(rows[1]).toContain(text)
    for (const text of ['写作助手', '已停用', 'role="switch"', '配置助手', '测试连接', '删除助手', '查看 写作助手 详情']) expect(rows[2]).toContain(text)
    expect(rows[2]).not.toMatch(/demo\/model|Windows · 开发机|与 写作助手 进行对话|aria-haspopup="menu"/)
    expect(rows[2]).toContain('data-slot="tooltip-trigger"')
    expect(rows[2]).not.toMatch(/>(配置助手|测试连接|删除助手)<\/button>/)
    expect(rows[3]).toContain('aria-label="与 共享复核助手 进行对话"')
    expect(rows[3]).toContain('同事共享')
    expect(rows[3]).not.toMatch(/管理 共享复核助手|配置|测试连接|删除|role="switch"|>可对话</)
  })

  it('加载状态与清单区域有可访问名称，表格移除技术列的宽度约束', () => {
    const loading = renderToStaticMarkup(createElement(AssistantsPage))
    expect(loading).toContain('role="status"')
    expect(loading).toContain('正在加载助手')
    const html = render(workspace)
    expect(html).not.toContain('min-w-[56rem]')
    expect(html).toMatch(/data-slot="data-grid-scroll-area"[^>]*aria-label="助手资源列表"/)
  })

  it('清单移除三项关注筛选，统计移除口径入口并提供自选日期', () => {
    const html = render(workspace)
    const toolbar = html.slice(html.indexOf('搜索助手'), html.indexOf('<table '))
    expect(toolbar).not.toMatch(/连接异常|有失败记录|等我回答|需要关注/)
    expect(html).not.toContain('统计口径')
    expect(html).toContain('自定义日期范围')
  })

  it('只有同事共享的助手时，保留对话和首次配对入口，不提供他人的管理权限', () => {
    const html = render({ ...workspace, hosts: [], agents: workspace.agents.slice(2), profiles: [], offlineAgentIds: [] })
    expect(html).toContain('添加电脑')
    expect(html).toContain('/digital-employee?agent=shared-review')
    expect(html).not.toContain('管理 共享复核助手')
    expect(render(workspace)).not.toContain('当前可用的是同事共享的助手')
  })

  it('空登记和筛选空态均保留可用的新增与电脑入口', () => {
    const html = render({ ...workspace, agents: [], profiles: [], offlineAgentIds: [], status: 'missing', agentRegistryStatus: 'missing' })
    expect(html).toContain('还没有助手')
    expect(html).not.toContain('左右滑动查看电脑与操作')
    expect(html).toContain('添加助手')
    expect(html).toContain('检测 Agent 环境')
    expect(html).not.toContain('助手概览')
    const disconnected = render({ ...workspace, nodes: {}, agents: [], profiles: [], offlineAgentIds: [] })
    expect(disconnected).toContain('等待连接')
    expect(disconnected).not.toContain('电脑已在线')
    const fresh = render({ ...workspace, hosts: [], agents: [], profiles: [], sharedProfiles: [], offlineAgentIds: [] })
    expect(fresh).toContain('添加电脑')
    expect(fresh).toContain('先添加电脑')
  })
})
