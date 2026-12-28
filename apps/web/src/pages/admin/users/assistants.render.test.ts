import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AssistantsBody, AssistantsPage } from './AssistantsPage'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ReplyPerformance } from './AssistantInsights'
import { activitySummary, type AssistantRow } from './assistantActivity'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { AcpWorkspaceProvider, sharingImpact } from './AcpWorkspacePanels'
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

function render(workspace: AcpWorkspaceView, action: 'hosts' | null = null) {
  return renderToStaticMarkup(createElement(WorkspaceTabs, { value: action ?? 'assistants' },
    createElement(AcpWorkspaceProvider, {
      workspace, disabled: false, onChange: async () => {},
      children: createElement(TooltipProvider, { children: createElement(AssistantsBody, { workspace, action, selectTab: vi.fn() }) }),
    })))
}

describe('独立助手清单', () => {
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
      expect(bot).toContain('aria-label="管理 技术支持"')
      expect(bot).toContain('aria-label="查看 技术支持 详情"')
      expect(bot).toContain('停用助手 技术支持')
      expect(bot).toContain('仅自己')
      expect(bot).not.toMatch(/配置|共享|删除/)
    } finally { hook.mockRestore() }
  })

  it('同事共享的助手标注「同事共享」，并说明可以在数字员工里与它对话', () => {
    const html = render(workspace)
    expect(html).toMatch(/title="同事共享的助手：可以在「数字员工」里与它对话"[^>]*>同事共享<\//)
  })

  it('开启共享前把后果说清楚：别人能和这台电脑上的助手对话（确认区只在待确认开启时出现）', () => {
    const note = sharingImpact(true)
    expect(sharingImpact(false)).toContain('不能再通过共享使用')
    expect(render(workspace)).not.toContain(note)
    for (const text of ['全体成员可以在「数字员工」里和这个助手对话', '仍运行在你的电脑上', '使用你的 Agent 登录', '一律自动拒绝']) expect(note).toContain(text)
    // 说明里不写内部路径、令牌一类的字样。
    expect(note).not.toMatch(/token|secret|password|[A-Z]:\\/i)
  })

  it('共享开关跟着服务端给的 sharingEnabled / canShare 走；两者都不成立时（管理员、纯 Bearer、他人助手）只显示不可开关', () => {
    // 组件不做角色判断：开关出不出只看服务端按当前账号派生的两个字段。
    const own = { ...workspace.profiles[0]!, canShare: true }
    const foreign = { ...own, id: 'foreign', name: '他人助手', ownerId: 2, canShare: false }
    const ownerOnlyView = { ...workspace, sharingEnabled: false, agents: [{ id: own.id, name: own.name }, { id: foreign.id, name: foreign.name }], profiles: [own, foreign] }
    const html = render(ownerOnlyView)
    expect(html).toContain('aria-label="开启共享 写作助手"')
    expect(html).toContain('仅所有者可共享')
    expect(html.match(/aria-label="开启共享 /g) ?? []).toHaveLength(1)
    expect(panelsSource).toContain('workspace.sharingEnabled !== true && profile.canShare !== true')
    // 管理员与纯 Bearer 的视图两个字段都不成立：名下有助手、看得到共享助手，也只有只读标签。
    const bearerView = render({ ...workspace, sharingEnabled: false, profiles: [{ ...own, canShare: false }] })
    expect(bearerView).toContain('仅所有者可共享')
    expect(bearerView.match(/aria-label="开启共享 /g) ?? []).toHaveLength(0)
  })

  it('默认显示助手，电脑深链直接显示表格', () => {
    const page = renderToStaticMarkup(createElement(AssistantsPage))
    expect(page).toMatch(/aria-selected="true"[^>]*>我的助手</)
    expect(page).toMatch(/我的助手.*我的电脑.*我的通道/s)
    expect(page).not.toContain('加载通道')
    const html = render(workspace, 'hosts')
    expect(html).toContain('DEV-PC')
    expect(html).toContain('最近通信')
    expect(html).not.toContain('搜索助手')
  })

  it('通道深链直接展示六种来源的加载态，无需等待助手或电脑', () => {
    vi.stubGlobal('window', { location: { hash: '#channels' } })
    try {
      const html = renderToStaticMarkup(createElement(AssistantsPage))
      expect(html).toMatch(/aria-selected="true"[^>]*>我的通道</)
      expect(html).toContain('aria-label="加载通道"')
      expect(html.match(/data-slot="skeleton"/g)).toHaveLength(6)
      expect(html).not.toMatch(/正在加载助手|助手概览|电脑概览|人员名单|保存权限策略/)
    } finally { vi.unstubAllGlobals() }
  })

  it('检索和新增入口位于表格上方，不出现本机、WSL、SSH 或策略内容', () => {
    const html = render(workspace)
    for (const text of ['搜索助手', '启用状态', '新增助手']) {
      expect(html).toContain(text)
      expect(html.indexOf(text)).toBeLessThan(html.indexOf('<table '))
    }
    expect(html).toContain('data-slot="data-grid-table"')
    expect(html).toContain('data-slot="data-grid-scroll-area"')
    expect(html).not.toMatch(/本机|WSL|SSH|策略|角色|白名单|分配/)
  })

  it('名称 ID 左对齐，其余主要列与操作居中，启用列使用 Switch', () => {
    const html = render(workspace)
    const header = html.match(/<thead\b.*?<\/thead>/s)![0]
    expect(header).toContain('助手名称 / ID')
    expect(header).toContain('text-left')
    expect(header.match(/text-center/g)!.length).toBeGreaterThanOrEqual(4)
    expect(html).toContain('role="switch"')
    const presetHeader = header.match(/<th\b[^>]*data-col-id="preset"[^>]*>.*?<\/th>/s)?.[0]
    const locationHeader = header.match(/<th\b[^>]*data-col-id="location"[^>]*>.*?<\/th>/s)?.[0]
    const enabledHeader = header.match(/<th\b[^>]*data-col-id="enabled"[^>]*>.*?<\/th>/s)?.[0]
    const sharingHeader = header.match(/<th\b[^>]*data-col-id="sharing"[^>]*>.*?<\/th>/s)?.[0]
    expect(presetHeader).toContain('Agent')
    expect(locationHeader).toContain('所属电脑')
    expect(enabledHeader).toContain('启用')
    expect(sharingHeader).toContain('共享')
  })

  it('无对话、仅中断和全部失败的行可区分，缺少统计时不显示 0%', () => {
    const today = '2026-03-31'
    const row = (failed: number, interrupted: number) => {
      const usage = activitySummary({ today, waiting: [], days: [
        { date: today, complete: 0, elapsedMs: 0, timed: 0, agentId: 'a', failedConversation: null, failed, interrupted },
      ] }, 7, [{ id: 'a' } as AssistantRow]).agents.get('a')
      return renderToStaticMarkup(createElement(ReplyPerformance, { usage }))
    }
    expect(row(0, 0)).toContain('暂无对话')
    expect(row(0, 2)).toContain('仅有中断')
    expect(row(1, 2)).toContain('0.0%')
    expect(renderToStaticMarkup(createElement(ReplyPerformance))).not.toContain('%')
  })

  it('一行一个助手，展示一对一电脑、固定 Agent、启停和独立操作', () => {
    const rows = render(workspace).match(/<tr\b[^>]*>.*?<\/tr>/gs)!
    expect(rows).toHaveLength(4)
    for (const text of ['待绑定助手', 'reviewer-bot', '未绑定 Agent', '未绑定电脑', '已启用', '未共享', '管理 待绑定助手']) expect(rows[1]).toContain(text)
    expect(rows[1]).not.toMatch(/上线|下线/)
    for (const text of ['写作助手', 'writer', 'ZCode', 'demo/model', 'Windows · 开发机', '已停用', '管理 写作助手', '查看 写作助手 详情']) expect(rows[2]).toContain(text)
    expect(rows[2]).not.toContain('C:\\work')
    expect(rows[2]).not.toMatch(/连接成功|连接失败|与 写作助手 对话/)
    expect(rows[3]).toContain('aria-label="与 共享复核助手 对话"')
    for (const text of ['共享复核助手', 'shared-review', 'DeepSeek', 'demo/shared', '共享 · 同事电脑', '已启用', '同事共享']) expect(rows[3]).toContain(text)
    expect(rows[3]).not.toMatch(/管理 共享复核助手|配置|测试连接|删除|role="switch"/)
  })

  it('加载状态与资源表提供可访问名称，窄屏由表格容器横向滚动', () => {
    const loading = renderToStaticMarkup(createElement(AssistantsPage))
    expect(loading).toContain('role="status"')
    expect(loading).toContain('正在加载助手')
    const html = render(workspace)
    expect(html).toContain('aria-label="助手资源列表"')
    expect(html).toContain('min-w-[56rem]')
    // 横向滚动由 data-grid 的滚动区负责，不靠页面再写一个 overflow 类。
    expect(html).toMatch(/data-slot="data-grid-scroll-area"[^>]*aria-label="助手资源列表"/)
    const hint = html.match(/<p[^>]*>左右滑动查看电脑与操作<\/p>/)?.[0]
    expect(hint).toContain('@min-[63rem]:hidden')
    expect(hint).toContain('border-t')
  })

  it('关注筛选与搜索同在清单工具栏，状态暂不可读时不冒充零', () => {
    const html = render(workspace)
    const toolbar = html.slice(html.indexOf('搜索助手'), html.indexOf('<table '))
    expect(toolbar).toContain('aria-label="需要关注"')
    expect(toolbar).toMatch(/连接异常.*>1<.*有失败记录.*>—<.*等我回答.*>—</)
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
    expect(html).toContain('新增助手')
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
