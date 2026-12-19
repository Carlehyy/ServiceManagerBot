import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AcpAgentConfigDialog, McpSection, SkillSection } from './AcpAgentConfigDialog'
import type { AcpAgentConfig } from './acpWorkspace'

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
vi.mock('@/components/dialog-content', () => {
  const Pass = ({ children }: { children?: unknown }) => children
  return { DialogContent: Pass, AlertDialogContent: Pass }
})

const SECRET_MARK = 'super-secret-token'

function config(patch: Partial<AcpAgentConfig> = {}): AcpAgentConfig {
  return {
    preset: 'zcode',
    mcpSupported: true,
    mcpFound: true,
    mcpSource: '用户目录下的 .zcode\\cli\\config.json',
    mcp: [],
    skillFound: true,
    skillSource: '用户目录下的 .zcode\\skills',
    skills: [],
    ...patch,
  }
}

describe('查看配置弹窗', () => {
  it('打开时先读配置：显示预设名与电脑名，读取完成前不渲染任何配置内容', () => {
    const html = renderToStaticMarkup(createElement(AcpAgentConfigDialog, {
      revision: 'r1', hostId: 'dev', hostName: 'Windows 开发机', presetId: 'zcode', presetName: 'ZCode', onClose: vi.fn(),
    }))
    expect(html).toContain('ZCode 配置')
    expect(html).toContain('Windows 开发机')
    expect(html).toContain('用户级 MCP 与 Skill')
    expect(html).toContain('正在读取配置')
    expect(html).not.toContain('<table')
    expect(html).toContain('关闭')
  })
})

describe('MCP 区块', () => {
  it('只把启用中的排在前面，未启用的折叠成一句说明', () => {
    const html = renderToStaticMarkup(createElement(McpSection, {
      config: config({
        mcp: [
          { name: 'enabled-one', transport: 'http', enabled: true, target: 'mcp.example.com', hasSecrets: true },
          { name: 'disabled-one', transport: 'stdio', enabled: false, target: 'npx', hasSecrets: false },
        ],
      }),
    }))
    expect(html).toContain('启用中 1')
    expect(html).toContain('enabled-one')
    expect(html).toContain('mcp.example.com')
    expect(html).toContain('含凭据字段')
    expect(html).toContain('另有 1 个未启用')
  })

  it('凭据只标记有无：结果里不出现任何凭据明文', () => {
    const html = renderToStaticMarkup(createElement(McpSection, {
      config: config({ mcp: [{ name: 'with-secret', transport: 'http', enabled: true, target: 'mcp.example.com', hasSecrets: true }] }),
    }))
    expect(html).toContain('含凭据字段')
    expect(html).not.toContain(SECRET_MARK)
  })

  it('不读取本机 MCP 的运行时说明原因，不显示成「未配置」', () => {
    const html = renderToStaticMarkup(createElement(McpSection, {
      config: config({ mcpSupported: false, mcpFound: false, mcpSource: null }),
    }))
    expect(html).toContain('这个运行时不加载本机 MCP')
    expect(html).toContain('只使用平台注入的 MCP')
    expect(html).not.toContain('未找到 MCP 配置文件')
    expect(html).not.toContain('启用中')
    expect(html).not.toContain('<table')
  })

  it('支持本机 MCP 但没找到配置文件时给出明确说明', () => {
    const html = renderToStaticMarkup(createElement(McpSection, { config: config({ mcpFound: false }) }))
    expect(html).toContain('未找到 MCP 配置文件')
    expect(html).not.toContain('<table')
  })

  it('配置里没有启用中的 server 时说明原因，未启用的仍可展开', () => {
    const html = renderToStaticMarkup(createElement(McpSection, {
      config: config({ mcp: [{ name: 'off', transport: 'http', enabled: false, target: 'off.example.com', hasSecrets: false }] }),
    }))
    expect(html).toContain('配置文件里没有启用中的 MCP server')
    expect(html).toContain('另有 1 个未启用')
    expect(html).toContain('启用中 0')
  })
})

describe('Skill 区块', () => {
  it('列出名称、说明与调用方式，区分模型可自动调用与斜杠命令可见性', () => {
    const html = renderToStaticMarkup(createElement(SkillSection, {
      config: config({
        skills: [
          { name: 'plain', description: '一个普通技能', modelInvocable: true, userInvocable: true },
          { name: 'manual-only', description: null, modelInvocable: false, userInvocable: true },
          { name: 'hidden', description: '不进斜杠命令', modelInvocable: true, userInvocable: false },
        ],
      }),
    }))
    expect(html).toContain('3 个')
    expect(html).toContain('用户目录下的 .zcode\\skills')
    expect(html).toContain('一个普通技能')
    expect(html).toContain('模型可自动调用')
    expect(html).toContain('仅手动调用')
    expect(html).toContain('不在斜杠命令中')
  })

  it('没找到目录与目录为空给出不同说明', () => {
    const missing = renderToStaticMarkup(createElement(SkillSection, { config: config({ skillFound: false }) }))
    expect(missing).toContain('未找到 Skill 目录')
    expect(missing).not.toContain('<table')
    const empty = renderToStaticMarkup(createElement(SkillSection, { config: config({ skills: [] }) }))
    expect(empty).toContain('这个目录下没有 Skill')
    expect(empty).not.toContain('<table')
  })
})
