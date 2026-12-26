import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AcpPairingPanel } from './AcpPairingDialog'
import type { AcpDaemonInfo } from './acpWorkspace'
import type { PairingState } from './acpPairingFlow'

// Radix 的 Dialog 依赖 Portal 与上下文，服务端渲染时根本不输出内容；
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

const DAEMON: AcpDaemonInfo = {
  enabled: true, pairingEnabled: true, serverUrl: 'wss://platform:8443',
  release: { version: '1.3.0', sha256: 'a'.repeat(64), size: 1024 }, disabledReason: null,
}

function render(state: Partial<PairingState>, options: {
  daemon?: AcpDaemonInfo
  repairName?: string | null
  copied?: boolean
  copyHint?: string
} = {}) {
  return renderToStaticMarkup(createElement(AcpPairingPanel, {
    state: { phase: 'idle', name: '', pairingCode: '', expiresAt: 0, installCommand: '', message: '', ...state },
    daemon: options.daemon ?? DAEMON,
    repairName: options.repairName ?? null,
    copied: options.copied ?? false,
    copyHint: options.copyHint ?? '',
    onNameChange: vi.fn(), onGenerate: vi.fn(), onCopy: vi.fn(), onClose: vi.fn(),
  }))
}

describe('添加电脑对话框', () => {
  it('第一步只要求输入电脑名称，名称为空时不能生成', () => {
    const html = render({})
    expect(html).toContain('添加电脑')
    expect(html).toContain('电脑名称')
    expect(html).toContain('例如：我的工作电脑')
    expect(html).toContain('生成安装命令')
    const submit = html.match(/<button\b[^>]*>[\s\S]*?生成安装命令[\s\S]*?<\/button>/)?.[0]
    expect(submit).toContain('disabled=""')
    expect(html).not.toMatch(/SSH|公钥|指纹|用户名@|端口/)
  })

  it('第二步展示安装命令与配对码，等待状态带加载指示', () => {
    const html = render({ phase: 'waiting', name: '我的工作电脑', pairingCode: 'ABCDEF-234567', installCommand: 'powershell -c "iwr https://platform/daemon/install.ps1 | iex"', expiresAt: 1 })
    expect(html).toContain('powershell -c')
    expect(html).toContain('ABCDEF-234567')
    expect(html).toContain('复制命令')
    expect(html).toContain('等待电脑上线…')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('在要添加的电脑上打开 PowerShell')
    expect(html).toContain('配对码 15 分钟内有效、只能使用一次')
    expect(html).toContain('关闭窗口后仍然有效，到期自动作废')
    expect(html).not.toContain('窗口关闭前有效')
    expect(html).toContain('关闭')
  })

  it('复制成功与失败各自给出反馈', () => {
    expect(render({ phase: 'waiting', pairingCode: 'A-B', installCommand: 'x' }, { copied: true })).toContain('已复制')
    expect(render({ phase: 'waiting', pairingCode: 'A-B', installCommand: 'x' }, { copyHint: '复制没有成功' })).toContain('复制没有成功')
  })

  it('配对成功后显示已连接的电脑名称与完成按钮', () => {
    const html = render({ phase: 'paired', name: ' 我的工作电脑 ', pairingCode: 'A-B', installCommand: 'x' })
    expect(html).toContain('已连接：我的工作电脑')
    expect(html).toContain('电脑已出现在「我的电脑」列表中')
    expect(html).toContain('完成')
    expect(html).not.toMatch(/复制命令|A-B/)
    expect(html).not.toContain('重新生成')
  })

  it('配对码过期时提供重新生成', () => {
    const html = render({ phase: 'expired', name: '我的工作电脑', message: '配对码已过期，请重新生成。', pairingCode: 'A-B', installCommand: 'x' })
    expect(html).toContain('配对码已过期')
    expect(html).not.toMatch(/复制命令|A-B/)
    expect(html).toContain('重新生成')
    expect(html).toContain('配对码已过期，请重新生成。')
  })

  it('生成失败时显示后端说明并可重试', () => {
    const html = render({ phase: 'failed', name: '我的工作电脑', message: '待配对请求太多，请稍后再试。' })
    expect(html).toContain('安装命令生成失败')
    expect(html).toContain('待配对请求太多，请稍后再试。')
    expect(html).toContain('重试')
  })

  it('通道未启用时只展示原因，不展示表单', () => {
    const html = render({}, { daemon: { ...DAEMON, pairingEnabled: false, disabledReason: '平台尚未开通电脑接入，需由平台部署负责人配置 Daemon 接入并重启服务' } })
    expect(html).toContain('Daemon 接入未启用')
    expect(html).toContain('平台尚未开通电脑接入，需由平台部署负责人配置 Daemon 接入并重启服务')
    // 开通接入是部署事项：提示里不把普通成员支去后台的管理员账号那里。
    expect(html).not.toContain('联系管理员')
    expect(html).not.toContain('电脑名称')
    expect(html).not.toContain('生成安装命令')
    expect(html).toContain('关闭')
  })

  it('重新配对直接进入第二步，标题使用电脑名称', () => {
    const html = render({ phase: 'waiting', name: 'Windows 开发机', pairingCode: 'A-B', installCommand: 'x' }, { repairName: 'Windows 开发机' })
    expect(html).toContain('重新配对电脑')
    expect(html).toContain('为「Windows 开发机」生成新的安装命令')
    expect(html).not.toContain('电脑名称')
  })
})
