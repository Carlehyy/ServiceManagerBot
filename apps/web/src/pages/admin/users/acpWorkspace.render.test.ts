import { computerAttention, computerInventory, matchesInventory } from './ComputerInsights'
import { createElement } from 'react'
import { renderToStaticMarkup as renderMarkup } from 'react-dom/server'
import { TooltipProvider } from '@/components/ui/tooltip'
import { describe, expect, it, vi } from 'vitest'
import { AcpEnableControl, AcpRowActions, AcpWorkspaceActions, AcpWorkspaceProvider, ConfigureDialog, TestConnectionActions } from './AcpWorkspacePanels'
import { AcpHostPanel, AcpRevokeConfirm, EnvironmentChoices, EnvironmentList, HostConnectionHint } from './AcpSetupDialog'
import type { AcpDaemonInfo, AcpHost, AcpNodeState, AcpUpgradeWait, AcpWorkspaceView } from './acpWorkspace'

// Radix 的 Dialog / AlertDialog 依赖 Portal 与上下文，服务端渲染时根本不输出内容；
// 这里用等价的普通容器替换，让对话框正文的版式与文案也能被静态渲染测试覆盖。
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: unknown }) => children
  const Shown = ({ open, children }: { open?: boolean; children?: unknown }) => (open ? children : null)
  return {
    Dialog: Shown, DialogHeader: Pass, DialogFooter: Pass, DialogTitle: Pass, DialogDescription: Pass,
    DialogTrigger: Pass, DialogClose: Pass, DialogPortal: Pass, DialogOverlay: Pass, DialogContent: Pass,
  }
})
vi.mock('@/components/ui/alert-dialog', () => {
  const Pass = ({ children }: { children?: unknown }) => children
  const Shown = ({ open, children }: { open?: boolean; children?: unknown }) => (open ? children : null)
  return {
    AlertDialog: Shown, AlertDialogHeader: Pass, AlertDialogFooter: Pass, AlertDialogTitle: Pass,
    AlertDialogDescription: Pass, AlertDialogMedia: Pass, AlertDialogAction: Pass, AlertDialogCancel: Pass,
    AlertDialogTrigger: Pass, AlertDialogPortal: Pass, AlertDialogOverlay: Pass, AlertDialogContent: Pass,
  }
})
vi.mock('@/components/dialog-content', () => {
  const Pass = ({ children }: { children?: unknown }) => children
  return { DialogContent: Pass, AlertDialogContent: Pass }
})
vi.mock('sonner', () => ({ toast: {} }))

const renderToStaticMarkup = (node: Parameters<typeof renderMarkup>[0]) =>
  renderMarkup(createElement(TooltipProvider, null, node))

const HOSTS: AcpHost[] = [
  { id: 'dev', kind: 'daemon', os: 'windows', name: 'Windows 开发机', ownerId: 1, default: true },
  { id: 'lab', kind: 'daemon', os: 'windows', name: '实验室电脑', ownerId: 2 },
]
const NODES: Record<string, AcpNodeState> = {
  dev: { state: 'online', lastSeenAt: 1_700_000_000_000, daemonVersion: '1.2.0', computerName: 'DEV-PC', os: 'Windows 10.0.22631', update: null },
  lab: { state: 'offline', lastSeenAt: 1_700_000_000_000, daemonVersion: null, computerName: null, os: null, update: null },
}
const DAEMON: AcpDaemonInfo = { enabled: true, pairingEnabled: true, serverUrl: 'wss://platform:8443', release: { version: '1.3.0', sha256: 'a'.repeat(64), size: 1 }, disabledReason: null }
const workspace: AcpWorkspaceView = {
  revision: 'r1', secretsStatus: 'ready', status: 'ready', agentRegistryStatus: 'ready', offlineAgentIds: ['writer'],
  agents: [{ id: 'owner', name: '待绑定助手' }, { id: 'writer', name: '写作助手' }],
  hosts: HOSTS,
  profiles: [{ id: 'writer', name: '写作助手', preset: 'zcode', hostId: 'dev', cwd: 'C:\\writer', ownerId: 1, welinkConfigured: true, canShare: true }],
  presets: [
    { id: 'zcode', name: 'ZCode', installed: true, remote: true },
    { id: 'codeagent', name: 'CodeAgent 3.x', installed: true, remote: true },
    { id: 'deepseek', name: 'DeepSeek', installed: true, remote: true },
  ],
  daemon: DAEMON,
  nodes: NODES,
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

function renderHostRow(host: AcpHost = HOSTS[0]!, node: AcpNodeState | undefined = NODES.dev, pending: 'default' | 'upgrade' | 'revoke' | null = null, upgradeWait: AcpUpgradeWait | null = null) {
  return renderToStaticMarkup(createElement(AcpHostPanel, {
    hosts: [host], nodes: node ? { [host.id]: node } : {}, daemon: DAEMON, disabled: false,
    pending: pending ? { kind: pending, hostId: host.id } : null, profiles: workspace.profiles, upgradeWait,
    onAdd: vi.fn(), onInspect: vi.fn(), onEdit: vi.fn(), onSetDefault: vi.fn(), onUpgrade: vi.fn(), onRepair: vi.fn(), onRevoke: vi.fn(), onDelete: vi.fn(),
  }))
}

describe('添加助手的固定 Agent 选择', () => {
  const available = { id: 'zcode', name: 'ZCode', command: 'zcode-acp', installed: true, installPackages: [], instructions: '' }
  const missing = { ...available, id: 'codeagent', name: 'CodeAgent3.x', command: 'codeagent', installed: false }

  it('Agent 共用单选项，未检测到的禁用并保留原因', () => {
    const reason = '未找到程序文件'
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, { entries: [{ ...missing, missing: reason }, available], selected: 'zcode', onSelect: vi.fn() }))
    const buttons = html.match(/<button\b.*?<\/button>/g) ?? []
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).toMatch(/role="radio".*aria-checked="false"/)
    expect(buttons[0]).toContain('disabled=""')
    expect(buttons[0]).toContain('aria-describedby=')
    expect(buttons[1]).toMatch(/role="radio".*aria-checked="true"/)
    expect(buttons[1]).not.toContain('disabled=""')
    expect(html).toMatch(/CodeAgent3.x.*未检测到.*未找到程序文件.*ZCode.*连接正常/)
  })

  it('环境列表在未检测到的条目下显示缺失原因，没有原因时不额外渲染', () => {
    const reason = '未找到 CodeAgent 程序文件，请使用安装程序安装。'
    const html = renderToStaticMarkup(createElement(EnvironmentList, {
      entries: [{ ...missing, missing: reason }, { ...missing, id: 'deepseek', name: 'DeepSeek' }],
      locked: false, installing: '', onUse: vi.fn(), onViewConfig: vi.fn(), onInstall: vi.fn(),
    }))
    expect(html).toContain('未检测到')
    expect(html).toContain(reason)
    expect(html.indexOf('CodeAgent3.x')).toBeLessThan(html.indexOf(reason))
    expect(html.match(/text-xs leading-5 text-muted-foreground/g)).toHaveLength(1)
  })

  it('已检测到的环境同时给出「添加助手」与「查看配置」，未检测到的环境不给查看配置', () => {
    const html = renderToStaticMarkup(createElement(EnvironmentList, {
      entries: [available, missing, { ...available, id: 'codex', name: 'Codex' }],
      locked: false, installing: '', onUse: vi.fn(), onViewConfig: vi.fn(), onInstall: vi.fn(),
    }))
    expect(html).toContain('aria-label="用 Codex 添加助手"')
    expect(html).not.toContain('aria-label="查看 Codex 的配置"')
    expect(html).toContain('aria-label="用 ZCode 添加助手"')
    expect(html).toContain('aria-label="查看 ZCode 的配置"')
    // 未检测到的环境只有安装入口：没有可读的配置，不给「查看配置」。
    expect(html).not.toContain('aria-label="查看 CodeAgent3.x 的配置"')
    expect(html).toContain('aria-label="查看安装说明 CodeAgent3.x"')
  })

  it('没有受支持环境时使用 Empty，不渲染可操作按钮', () => {
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, { entries: [], selected: '', onSelect: vi.fn() }))
    expect(html).toContain('未发现受支持的 Agent')
    expect(html).not.toContain('<button')
  })
})

describe('助手与电脑操作', () => {
  it('电脑数不再包含内置本机，空清单也可直接新增', () => {
    expect(render()).not.toContain('我的电脑')
    expect(render(undefined, { hosts: [] })).toContain('添加助手')
    expect(render()).toContain('添加助手')
    expect(render()).not.toMatch(/本机|WSL|SSH/)
  })

  it('禁用状态和无效登记防止继续提交', () => {
    for (const html of [render(undefined, {}, true), render(undefined, { status: 'invalid' }), render('writer', { agentRegistryStatus: 'invalid' })]) {
      const buttons = html.match(/<button\b[^>]*>/g)!
      expect(buttons.length).toBeGreaterThan(0)
      expect(buttons.every(button => button.includes('disabled=""'))).toBe(true)
    }
    expect(renderEnable('writer', {}, true)).toContain('disabled=""')
  })

  it('受管理助手直接提供配置、测试和删除操作，测试结果不写进行内', () => {
    const html = render('writer')
    for (const text of ['配置助手', '测试连接', '删除助手']) expect(html).toContain(text)
    expect(html).not.toContain('aria-haspopup="menu"')
    expect(html).not.toMatch(/上线|下线|连接成功|连接失败/)
    expect(html).not.toContain('C:\\writer')
  })

  it('旧机主登记没有远程 profile 时不展示必然失败的改绑或删除动作', () => {
    const html = render('owner')
    expect(html).toContain('测试连接')
    expect(html).not.toContain('配置')
    expect(html).not.toContain('删除')
  })

  it('凭据不可读只影响凭据替换，不锁住配置、测试、启停或电脑入口', () => {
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

describe('我的电脑列表', () => {
  it('在线电脑直接提供环境检测与编辑信息，关联合计单独显示', () => {
    const html = renderHostRow()
    for (const text of ['Windows 开发机', '默认', '在线', '1 个助手', '环境检测', '编辑信息', '更多操作']) {
      expect(html).toContain(text)
    }
    expect(html).toMatch(/<button[^>]*hidden=""[^>]*aria-label="排查 Windows 开发机 的连接"/)
    expect(html).not.toMatch(/DEV-PC|SSH/)
    expect(html).toContain('Daemon 1.2.0')
    const header = html.match(/<thead\b.*?<\/thead>/s)?.[0]
    expect(header).toMatch(/电脑名称.*连接状态.*自动升级.*关联助手.*操作总览/s)
    const cells = html.match(/<td\b[^>]*>.*?<\/td>/gs) ?? []
    expect(cells).toHaveLength(5)
    expect(cells[0]).not.toContain('role="switch"')
    expect(cells[2]).toContain('aria-label="Windows 开发机 自动升级"')
    expect(cells[4]).toContain('aria-label="环境检测"')
    expect(cells[4]).toContain('data-slot="tooltip-trigger"')
    expect(cells[4]).not.toMatch(/>(环境检测|编辑信息|更多操作)<\/button>/)
  })

  it('离线和从未连接的电脑均可排查，列表区分连接状态', () => {
    const offline = renderHostRow(HOSTS[1], NODES.lab)
    const never = renderHostRow(HOSTS[1], { ...NODES.lab!, lastSeenAt: null })
    expect(offline).toContain('离线')
    expect(offline).not.toContain('从未上线')
    expect(offline).toContain('排查连接')
    expect(never).toContain('未连接')
    expect(never).toContain('排查连接')
    expect(offline).toContain('aria-label="环境检测"')
  })

  it('撤销配对后仍保留排查与编辑信息，重新配对由更多操作或诊断进入', () => {
    const html = renderHostRow(HOSTS[1], { ...NODES.lab!, state: 'revoked', lastSeenAt: null })
    expect(html).toContain('已撤销')
    expect(html).toContain('排查连接')
    expect(html).toContain('编辑信息')
    expect(html).toContain('更多操作')
    expect(html).not.toMatch(/重新配对<\/button>/)
  })

  it('升级进行中在行内显示进度，升级按钮由版本差异决定', () => {
    const html = renderHostRow(HOSTS[0], { ...NODES.dev!, update: { state: 'transferring', version: '1.3.0', received: 10, total: 40 } })
    expect(html).toContain('Daemon 1.3.0 · 正在传输升级包 25%')
    const current = renderHostRow(HOSTS[0], { ...NODES.dev!, daemonVersion: '1.3.0' })
    expect(current).not.toContain('正在传输升级包')
  })

  it('升级完成显示目标版本，失败显示映射后的原因', () => {
    const success = renderHostRow(HOSTS[0], { ...NODES.dev!, upgrade: { state: 'succeeded', version: '1.3.0', reason: null, at: 1 } })
    expect(success).toContain('已升级到 1.3.0')
    const timeout = renderHostRow(HOSTS[0], { ...NODES.dev!, upgrade: { state: 'failed', version: '1.3.0', reason: 'confirm_timeout', at: 1 } })
    expect(timeout).toContain('新版本没有在限定时间内连上平台')
    expect(timeout).toContain('请稍后重试')
    const unknown = renderHostRow(HOSTS[0], { ...NODES.dev!, upgrade: { state: 'failed', version: '1.3.0', reason: 'future_code', at: 1 } })
    expect(unknown).toContain('升级未完成，请稍后重试')
  })

  it('请求返回后提示等待新版本连接，超时后提示刷新，且不显示上一轮失败', () => {
    const failedBefore = { ...NODES.dev!, upgrade: { state: 'failed' as const, version: '1.3.0', reason: 'busy', at: 100 } }
    const wait: AcpUpgradeWait = { hostId: 'dev', since: 200, waitingSince: 250, phase: 'waiting' }
    const waiting = renderHostRow(HOSTS[0], failedBefore, null, wait)
    expect(waiting).toContain('新版本已安装，等待它连接平台')
    expect(waiting).not.toContain('这台电脑正在执行其他任务')
    const timedOut = renderHostRow(HOSTS[0], failedBefore, null, { ...wait, phase: 'timeout' })
    expect(timedOut).toContain('还没有收到升级结果，请稍后刷新查看')
    expect(timedOut).not.toContain('这台电脑正在执行其他任务')
  })

  it('撤销连接必须经过确认对话框', () => {
    const html = renderToStaticMarkup(createElement(AcpRevokeConfirm, { name: 'Windows 开发机', pending: false, onCancel: vi.fn(), onConfirm: vi.fn() }))
    expect(html).toContain('撤销连接？')
    expect(html).toContain('Windows 开发机')
    expect(html).toContain('助手绑定保留')
    expect(html).toContain('确认撤销')
    expect(html).toContain('取消')
    const pending = renderToStaticMarkup(createElement(AcpRevokeConfirm, { name: 'Windows 开发机', pending: true, onCancel: vi.fn(), onConfirm: vi.fn() }))
    expect(pending).toContain('撤销中…')
  })
})

describe('我的电脑面板', () => {
  const panel = (data: AcpWorkspaceView = workspace, pending: { kind: 'default' | 'upgrade' | 'revoke'; hostId: string } | null = null) =>
    renderToStaticMarkup(createElement(AcpHostPanel, {
      hosts: data.hosts, nodes: data.nodes, daemon: data.daemon, profiles: data.profiles, disabled: false, pending,
      onAdd: vi.fn(), onInspect: vi.fn(), onEdit: vi.fn(), onSetDefault: vi.fn(), onUpgrade: vi.fn(), onRepair: vi.fn(), onRevoke: vi.fn(), onDelete: vi.fn(),
    }))

  it('列表工具栏提供搜索和添加入口，表格展示默认标记与状态', () => {
    const html = panel()
    for (const text of ['添加电脑', '电脑名称', '关联助手', '搜索电脑', '连接状态', 'Windows 开发机', '默认', '在线', '实验室电脑', '离线']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('>电脑列表</span>')
    expect(html).not.toMatch(/刷新电脑状态|关联与诊断|电脑名称 \/ 系统|连接 \/ 最近通信|SSH|公钥|指纹|用户名@|近七天在线率/)
  })

  it('先列出有影响的设备，并区分受影响的助手数量和设备数量', () => {
    const data = { ...workspace, offlineAgentIds: [], nodes: { ...NODES, dev: { ...NODES.dev!, state: 'offline' as const } } }
    const profiles = [workspace.profiles[0]!, { ...workspace.profiles[0]!, id: 'extra', name: '另一个助手' }]
    const inventory = computerInventory({ ...data, profiles })
    expect(computerAttention(inventory)).toEqual({ assistants: 2, computers: 1 })
    const html = renderToStaticMarkup(createElement(AcpHostPanel, {
      ...data, profiles, refresh: vi.fn(), disabled: false, pending: null,
      onAdd: vi.fn(), onInspect: vi.fn(), onEdit: vi.fn(), onSetDefault: vi.fn(), onUpgrade: vi.fn(), onRepair: vi.fn(), onRevoke: vi.fn(), onDelete: vi.fn(),
    }))
    expect(html).toContain('2 个助手受影响，涉及 1 台电脑')
    expect(html).not.toContain('刷新电脑状态')
    expect(html.indexOf('Windows 开发机')).toBeLessThan(html.indexOf('实验室电脑'))
  })

  it('没有电脑时给出空态与添加入口', () => {
    const html = panel({ ...workspace, hosts: [], profiles: [], nodes: {} })
    expect(html).toContain('还没有电脑')
    expect(html).toContain('添加电脑')
  })
})

describe('助手配置对话框', () => {
  const ctx = {
    workspace, locked: false, saving: false,
    save: async () => 'success' as const,
    saveSharing: async () => 'success' as const,
    reload: async () => {},
  }

  it('工作目录保留原输入框 id，并换成可浏览的目录输入框', () => {
    const html = renderToStaticMarkup(createElement(ConfigureDialog, {
      agent: { id: 'writer', name: '写作助手' }, profile: workspace.profiles[0]!, ctx, close: vi.fn(),
    }))
    expect(html).toContain('id="assistant-cwd"')
    expect(html).toContain('value="C:\\writer"')
    expect(html).toContain('assistant-cwd-description')
    expect(html).toContain('从这台电脑的目录里逐级选择，或直接输入绝对路径；更换电脑后需重新填写')
    const browse = (html.match(/<button\b.*?<\/button>/gs) ?? []).find(item => item.includes('浏览'))
    expect(browse).toBeDefined()
    expect(browse).toContain('aria-expanded="false"')
    // 配置弹窗没有环境检测 / 安装入口，电脑在线时可以直接浏览。
    expect(browse).not.toContain('disabled=""')
    expect(html).not.toContain('assistant-cwd-hint')
    expect(html).not.toContain('此电脑')
    expect(html).not.toMatch(/WeLink 身份|assistant-welink|Access Key|Secret Key/)
  })
})

describe('离线电脑的轻提示', () => {
  it('在线电脑不渲染提示，离线与已撤销分别说明下一步', () => {
    expect(renderToStaticMarkup(createElement(HostConnectionHint, { node: NODES.dev }))).toBe('')
    expect(renderToStaticMarkup(createElement(HostConnectionHint, { node: undefined }))).toBe('')
    const offline = renderToStaticMarkup(createElement(HostConnectionHint, { node: NODES.lab }))
    expect(offline).toContain('未连接，请确认这台电脑上的 Daemon 正在运行')
    expect(offline).toContain('仍可保存绑定')
    const revoked = renderToStaticMarkup(createElement(HostConnectionHint, { node: { ...NODES.lab!, state: 'revoked' } }))
    expect(revoked).toContain('需要重新配对后助手才能运行')
  })
})

describe('测试连接失败提示', () => {
  it('失败时只保留关闭与重新测试，错误原文来自后端', () => {
    const html = renderToStaticMarkup(createElement(TestConnectionActions, {
      testing: false, outcome: { ok: false, error: '远程主机未连接，请确认目标电脑上的 Daemon 正在运行' },
      onClose: vi.fn(), onRetry: vi.fn(),
    }))
    for (const label of ['关闭', '重新测试']) expect(html).toContain(label)
    expect(html).not.toContain('SSH')
  })

  it('测试进行中不显示重新测试', () => {
    const html = renderToStaticMarkup(createElement(TestConnectionActions, { testing: true, onClose: vi.fn(), onRetry: vi.fn() }))
    expect(html).not.toContain('重新测试')
    expect(html).toContain('关闭')
  })
})

describe('电脑运行检查', () => {
  it('缺少节点按未连接处理，停用、隐藏与已失效的助手不计入受影响数量', () => {
    const bot = { hostId: 'dev', id: 'bot', name: '检查', enabled: true, missing: false, hidden: false }
    const [dev, lab] = computerInventory({ ...workspace, nodes: {} },
      [bot, { ...bot, id: 'hidden', hidden: true }, { ...bot, id: 'missing', missing: true }])
    expect(dev.members.map(m => m.id)).toEqual(['writer', 'bot', 'hidden'])
    expect(dev.affected).toBe(1)
    expect(matchesInventory(dev, '', 'offline')).toBe(true)
    expect(matchesInventory(dev, '开发', 'affected')).toBe(true)
    expect(matchesInventory(dev, '实验', 'affected')).toBe(false)
    expect(matchesInventory(lab, '', 'unused')).toBe(true)
    expect(matchesInventory(lab, '', 'affected')).toBe(false)
  })

  it('已撤销与普通离线分开筛选，按启用的助手数计算影响', () => {
    const [dev] = computerInventory({ ...workspace, offlineAgentIds: [], nodes: { dev: { ...NODES.dev, state: 'revoked' } } })
    expect(dev.affected).toBe(1)
    expect(matchesInventory(dev, '', 'revoked')).toBe(true)
    expect(matchesInventory(dev, '', 'offline')).toBe(false)
  })

  it('只筛出能立即发起升级的电脑，排除已发请求和服务端正在升级的电脑', () => {
    const [dev] = computerInventory(workspace)
    expect(matchesInventory(dev, 'dev-pc', 'available')).toBe(true)
    const [pending] = computerInventory(workspace, [], { hostId: 'dev', phase: 'requesting', since: 1 })
    expect(pending.available).toBe(false)
    const [busy] = computerInventory({ ...workspace, nodes: { dev: { ...NODES.dev,
      upgrade: { state: 'applying', version: '1.3.0', reason: null, at: 1 } } } })
    expect(busy.available).toBe(false)
  })
})
