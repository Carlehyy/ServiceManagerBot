import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { McpAccessCard } from './McpAccessCard'
import { PolicyBindingsCard } from './PolicyEditor'
import { normalizeAccessPolicyResp, type AccessPolicy } from './policyFlow'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * MCP 接入卡片与后台绑定说明的渲染回归（node 环境静态渲染，不执行副作用）：
 * 令牌列表读取完成前只显示占位，不出现任何令牌明文、配置片段或签发表单；范围说明指向角色配置。
 */

const ORIGIN = 'http://127.0.0.1:3111'

function renderCard(origin = ORIGIN): string {
  return renderToStaticMarkup(createElement(McpAccessCard, { origin }))
}

/** 页内链接 → [锚点, 文字]。 */
function links(html: string): Array<[string, string]> {
  return [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/g)].map(match => [match[1]!, match[2]!])
}

describe('McpAccessCard', () => {
  it('读取完成前：显示接入地址、范围说明与占位，没有任何令牌、配置片段或签发表单', () => {
    const html = renderCard()
    expect(html).toContain('MCP 接入')
    expect(html).toContain(`${ORIGIN}/mcp`)
    expect(html).toContain('data-slot="skeleton"')
    expect(links(html)).toEqual([['/roles', '手动派发']])
    // 令牌明文与配置片段只会在签发成功后出现，初始渲染里绝不能有
    expect(html).not.toContain('签发令牌')
    expect(html).not.toContain('smbmcp_')
    expect(html).not.toContain('Bearer')
    expect(html).not.toContain('role="alert"')
  })

  it('接入地址取自传入的站点原样，不写死本机地址', () => {
    expect(renderCard('http://10.0.0.8:3111/')).toContain('http://10.0.0.8:3111/mcp')
    expect(renderCard('http://10.0.0.8:3111/')).not.toContain('127.0.0.1')
  })

  it('范围说明写明令牌只能查看收件人与发消息、每次发送都进审计', () => {
    const text = renderCard().replace(/<[^>]+>/g, '')
    expect(text).toContain('令牌只能「查看可发收件人」和「发消息」')
    expect(text).toContain('碰不到其他管理功能')
    expect(text).toContain('每次发送都会进审计')
  })
})

describe('后台账号绑定的说明', () => {
  it('说明绑定同样用于 MCP 发消息的发起身份', () => {
    const draft: AccessPolicy = { version: 1, people: {}, blocked: [], roles: {}, adminBindings: {} }
    const view = normalizeAccessPolicyResp({ ok: true, revision: 'r1', configured: true, policy: draft })
    const html = renderToStaticMarkup(createElement(PolicyBindingsCard, { draft, view, update: () => {} }))
    const text = html.replace(/<[^>]+>/g, '')
    expect(text).toContain('绑定用于核实手动派发、MCP 发消息的发起身份，不改变后台登录权限。')
  })
})
