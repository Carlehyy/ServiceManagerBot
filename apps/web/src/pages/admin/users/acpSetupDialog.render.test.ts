import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TooltipProvider } from '@/components/ui/tooltip'
import { describe, expect, it, vi } from 'vitest'
import { AcpSetupDialog, EnvironmentChoices } from './AcpSetupDialog'
import type { AcpWorkspaceView } from './acpWorkspace'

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

const workspace: AcpWorkspaceView = {
  revision: 'r1', secretsStatus: 'ready', status: 'ready', agentRegistryStatus: 'ready', offlineAgentIds: [],
  agents: [],
  hosts: [{ id: 'dev', kind: 'daemon', os: 'windows', name: '开发机', ownerId: 1, default: true }],
  nodes: { dev: { state: 'online', lastSeenAt: 1_700_000_000_000, daemonVersion: '0.1.0', computerName: 'DEV-PC', os: 'Windows 11', update: null } },
  profiles: [],
  presets: [
    { id: 'zcode', name: 'ZCode', installed: true, remote: true },
    { id: 'codeagent', name: 'CodeAgent 3.x', installed: true, remote: true },
    { id: 'deepseek', name: 'DeepSeek', installed: true, remote: true },
  ],
  daemon: { enabled: true, pairingEnabled: true, serverUrl: 'wss://platform:8443', release: { version: '1.3.0', sha256: 'a'.repeat(64), size: 1 }, disabledReason: null },
}

type SetupProps = ComponentProps<typeof AcpSetupDialog>

function render(patch: Partial<SetupProps> = {}) {
  const props: SetupProps = {
    initialMode: 'create', workspace, locked: false, saving: false, save: async () => 'success', reload: async () => {}, onClose: vi.fn(),
  }
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AcpSetupDialog, { ...props, ...patch })))
}

function button(html: string, label: string) {
  const match = (html.match(/<button\b.*?<\/button>/gs) ?? []).find(item => item.includes(label))
  expect(match, `没有找到「${label}」按钮`).toBeDefined()
  return match!
}

describe('新增助手对话框', () => {
  it('已检测到的 Agent 只展示连接状态和名称，未检测到的保留原因', () => {
    const entry = { id: 'zcode', name: 'ZCode', installed: true, command: 'zcode', installPackages: [], instructions: '',
      runtime: { source: 'adapter', desktop: 'off' } as const }
    const html = renderToStaticMarkup(createElement(EnvironmentChoices, {
      entries: [entry, { ...entry, id: 'codex', name: 'Codex', installed: false, missing: '请先安装 Codex' }],
      selected: 'zcode', onSelect: vi.fn(),
    }))
    expect(html).toContain('连接正常')
    expect(html).not.toMatch(/外部 ACP 适配器|独立后台|桌面联动关闭/)
    expect(html).toContain('请先安装 Codex')
  })

  it('已安装但桌面断连时不显示连接正常，重新检测时保持待确认', () => {
    const entries = [{ id: 'zcode', name: 'ZCode', installed: true, command: 'zcode', installPackages: [], instructions: '',
      runtime: { source: 'desktop', desktop: 'sync', connected: false } as const }]
    const renderStatus = (unverified: boolean) => renderToStaticMarkup(createElement(EnvironmentChoices, {
      entries, selected: 'zcode', onSelect: vi.fn(), unverified,
    }))
    expect(renderStatus(false)).toContain('桌面未连接')
    expect(renderStatus(false)).not.toContain('连接正常')
    expect(renderStatus(true)).toContain('待确认')
  })

  it('新增模式在电脑选择之后渲染 Agent 选择区，检测完成前不能创建', () => {
    const html = render()
    const computer = html.indexOf('aria-label="选择电脑"')
    const agent = html.indexOf('选择 Agent')
    const name = html.indexOf('acp-create-name')
    expect(computer).toBeGreaterThanOrEqual(0)
    expect(agent).toBeGreaterThan(computer)
    expect(name).toBeGreaterThan(agent)
    expect(html).toContain('助手描述')
    expect(html).not.toContain('新增远程助手')
    expect(html).toContain('正在检测运行环境')
    // 检测完成前不能重新检测，也没有可选的 Agent，因此创建按钮保持禁用。
    expect(button(html, '重新检测')).toContain('disabled=""')
    expect(button(html, '创建助手')).toContain('disabled=""')
    expect(html).not.toContain('电脑列表')
  })

  it('新增模式可以转到「我的电脑」检测或安装环境', () => {
    expect(button(render(), '我的电脑')).not.toContain('disabled=""')
  })

  it('工作目录保留原输入框 id，并换成可浏览的目录输入框', () => {
    const html = render()
    expect(html).toContain('id="acp-create-cwd"')
    expect(html).toContain('acp-create-cwd-description')
    expect(html).toContain('正在查找这台电脑的推荐目录')
    const browse = button(html, '浏览')
    expect(browse).toContain('aria-expanded="false"')
    // 选中电脑后会立刻开始环境检测（测试里不执行 effect，因此一直处于“检测中”）：浏览按钮禁用但可手输。
    expect(browse).toContain('disabled=""')
    expect(html).toContain('id="acp-create-cwd-hint"')
    expect(html).toContain('这台电脑正在检测或安装环境，完成后再浏览；也可以直接输入完整路径')
    expect(html).toContain('aria-describedby="acp-create-cwd-description acp-create-cwd-hint"')
    // 环境检测尚未返回，不能从未经核实的电脑路径预填。
    expect(html).toContain('value=""')
    expect(html).not.toContain('此电脑')
  })

  it('新增模式没有电脑时只给添加入口，不检测环境', () => {
    const html = render({ workspace: { ...workspace, hosts: [], nodes: {} } })
    expect(html).toContain('先添加一台电脑')
    expect(button(html, '添加电脑')).not.toContain('disabled=""')
    expect(html).not.toContain('aria-label="选择电脑"')
    expect(html).not.toContain('正在检测运行环境')
  })

  it('电脑页的环境检测打开对话框，未选电脑时表格下方没有检测内容', () => {
    const html = render({ initialMode: 'hosts', inline: true })
    expect(button(html, '环境检测')).toContain('aria-haspopup="dialog"')
    expect(html).not.toContain('OpenBot')
    expect(html).not.toContain('Agent 运行环境')
    expect(html).not.toContain('正在检测运行环境')
  })

  it('我的电脑模式渲染电脑列表，不渲染新增表单', () => {
    const html = render({ initialMode: 'hosts' })
    expect(html).toContain('电脑列表')
    expect(button(html, '环境检测')).not.toContain('disabled=""')
    expect(button(html, '完成')).toBeDefined()
    expect(html).not.toContain('acp-create-name')
    expect(html).not.toContain('创建助手')
  })
})
