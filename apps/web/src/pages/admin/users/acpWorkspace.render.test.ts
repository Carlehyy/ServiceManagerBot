import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
// 组件文件名为 AcpWorkspacePanels.tsx：与 acpWorkspace.ts 不再仅差大小写，
// 无扩展名导入在 Windows（大小写不敏感 FS，vite/tsc 的 .ts 先于 .tsx）与 Linux 下都解析到同一模块。
import { AcpRowActions, AcpWorkspaceActions, AcpWorkspaceProvider } from './AcpWorkspacePanels'
import type { AcpHost, AcpProfile, AcpWorkspaceView } from './acpWorkspace'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * 助手工作区入口组件的渲染回归（node 环境静态渲染，不执行副作用）：
 * 无 context 时安静返回空；有 Provider 时「新增助手 / 远程主机」操作行与行内操作按钮的
 * 出现条件、工作区 invalid 与页面禁用的锁定、受管理判定与已绑定不可删除。
 * 弹窗表单逻辑在 acpWorkspace.test.ts 的纯函数里覆盖；Radix 弹窗关闭态不输出内容。
 */

const HOSTS: AcpHost[] = [
  { id: 'dev', name: '开发机', kind: 'ssh', target: 'dev', port: 2222 },
  { id: 'lab-wsl', name: '实验室 WSL', kind: 'wsl', target: 'Ubuntu-22.04' },
]
const PROFILES: AcpProfile[] = [
  { id: 'writer', name: '写作助手', preset: 'claude-code', cwd: 'C:\\acp\\writer' },
  { id: 'remote-review', name: '远程复核', preset: 'claude-code-remote', hostId: 'dev', cwd: '/home/user/review', model: 'glm-4.7' },
]
const WORKSPACE: AcpWorkspaceView = {
  revision: 'r1',
  status: 'ready',
  hosts: HOSTS,
  profiles: PROFILES,
  presets: [
    { id: 'claude-code', name: 'Claude Code', remote: false, installed: true },
    { id: 'gemini-cli', name: 'Gemini CLI', remote: false, installed: false },
    { id: 'claude-code-remote', name: 'Claude Code 远程', remote: true, installed: false },
  ],
  defaultCwd: 'C:\\acp\\work',
}

function render(ui: ReturnType<typeof createElement>, workspace: AcpWorkspaceView = WORKSPACE, disabled = false): string {
  return renderToStaticMarkup(createElement(AcpWorkspaceProvider, { workspace, disabled, onChange: async () => {}, children: ui }))
}

function buttons(html: string): Array<{ text: string; disabled: boolean; title: string }> {
  return [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)].map(([, attrs, text]) => ({
    text: text!.replace(/<[^>]+>/g, '').replace(/<!-- -->/g, ''),
    disabled: /\sdisabled=""/.test(attrs!),
    title: (/title="([^"]*)"/.exec(attrs!) ?? ['', ''])[1] ?? '',
  }))
}

describe('无 context 时安静返回空（兼容 SSR 与既有测试）', () => {
  it('AcpWorkspaceActions 与 AcpRowActions 都不输出任何内容', () => {
    expect(renderToStaticMarkup(createElement(AcpWorkspaceActions))).toBe('')
    expect(renderToStaticMarkup(createElement(AcpRowActions, { agentId: 'writer', bound: false }))).toBe('')
  })
})

describe('操作入口行：新增助手与远程主机（含主机数）', () => {
  it('两个入口按钮 + 主机数，可点击时无禁用', () => {
    const html = render(createElement(AcpWorkspaceActions))
    expect(html).toContain('新增助手')
    expect(html).toMatch(/远程主机 · (?:<!-- -->)?2/)
    expect(buttons(html).every(button => !button.disabled)).toBe(true)
    // 弹窗关闭态不渲染内容（静态标记里没有表单字段）。
    expect(html).not.toContain('选择预设')
    expect(html).not.toContain('新增主机')
  })

  it('工作区 invalid 或页面禁用时锁定修改，invalid 附带原因', () => {
    const invalid = render(createElement(AcpWorkspaceActions), { ...WORKSPACE, status: 'invalid' })
    expect(invalid).toContain('登记配置无效，暂不能修改')
    expect(buttons(invalid).every(button => button.disabled)).toBe(true)
    const disabled = render(createElement(AcpWorkspaceActions), WORKSPACE, true)
    expect(buttons(disabled).every(button => button.disabled)).toBe(true)
    expect(disabled).not.toContain('登记配置无效')
  })

  it('主机数随工作区变化', () => {
    const empty = render(createElement(AcpWorkspaceActions), { ...WORKSPACE, hosts: [] })
    expect(empty).toMatch(/远程主机 · (?:<!-- -->)?0/)
  })
})

describe('行内操作：测试 / 编辑 / 删除', () => {
  it('受管理的助手（在工作区 profiles 里）提供测试、编辑与删除', () => {
    const html = render(createElement(AcpRowActions, { agentId: 'writer', bound: false }))
    expect(buttons(html).map(button => button.text)).toEqual(['测试', '编辑', '删除'])
    expect(buttons(html).every(button => !button.disabled)).toBe(true)
  })

  it('机主旧登记项（不在 profiles 里）只保留测试入口', () => {
    const html = render(createElement(AcpRowActions, { agentId: 'owner-legacy', bound: false }))
    expect(buttons(html).map(button => button.text)).toEqual(['测试'])
  })

  it('已绑定的助手不允许删除，提示先在分配表解除', () => {
    const html = render(createElement(AcpRowActions, { agentId: 'writer', bound: true }))
    const deleteButton = buttons(html).find(button => button.text === '删除')!
    expect(deleteButton.disabled).toBe(true)
    expect(deleteButton.title).toContain('未分配')
    // 测试与编辑不受绑定影响。
    expect(buttons(html).find(button => button.text === '测试')!.disabled).toBe(false)
    expect(buttons(html).find(button => button.text === '编辑')!.disabled).toBe(false)
  })

  it('工作区 invalid 时机主旧登记项仍可测试（只锁修改，不锁测试）', () => {
    const html = render(createElement(AcpRowActions, { agentId: 'owner-legacy', bound: false }), { ...WORKSPACE, status: 'invalid' })
    expect(buttons(html).map(button => button.text)).toEqual(['测试'])
    expect(buttons(html)[0]!.disabled).toBe(false)
  })
})
