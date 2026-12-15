import { describe, expect, it } from 'vitest'
import {
  MCP_SERVER_KEY,
  MCP_TOKEN_LIMIT,
  MCP_TOKEN_NAME_MAX,
  mcpEndpoint,
  tokenCreatedText,
  tokenLimitReached,
  tokenNameError,
  tokenUsageText,
  zcodeMcpConfig,
  type McpTokenView,
} from './mcpAccess'

/** MCP 接入展示模型的口径锁定（node 环境，不渲染组件）。 */

const SECRET = 'smbmcp_synthetic-secret-value-for-test-only'

function token(patch: Partial<McpTokenView> = {}): McpTokenView {
  return { id: 'a1b2c3', name: '我的 ZCode', createdAt: '2026-12-11T01:02:03.000Z', lastUsedAt: null, ...patch }
}

describe('接入地址', () => {
  it('固定指向管理后台所在站点的 /mcp，去掉多余的尾斜杠', () => {
    expect(mcpEndpoint('http://127.0.0.1:3111')).toBe('http://127.0.0.1:3111/mcp')
    expect(mcpEndpoint('http://10.0.0.8:3111/')).toBe('http://10.0.0.8:3111/mcp')
    expect(mcpEndpoint('  http://10.0.0.8:3111///  ')).toBe('http://10.0.0.8:3111/mcp')
  })
})

describe('ZCode 配置片段', () => {
  it('是合法 JSON，只含 type / url / headers 三个字段，令牌放在 Authorization 头里', () => {
    const text = zcodeMcpConfig('http://127.0.0.1:3111/mcp', SECRET)
    expect(JSON.parse(text)).toEqual({
      mcp: { servers: { [MCP_SERVER_KEY]: { type: 'http', url: 'http://127.0.0.1:3111/mcp', headers: { Authorization: `Bearer ${SECRET}` } } } },
    })
    // ZCode 的 schema 是严格的：多一个字段整个服务会被丢弃
    expect(Object.keys(JSON.parse(text).mcp.servers[MCP_SERVER_KEY]).sort()).toEqual(['headers', 'type', 'url'])
  })

  it('令牌里的 JSON 特殊字符会被正确转义，不会破坏配置文件', () => {
    const tricky = 'smbmcp_"\\\n'
    const parsed = JSON.parse(zcodeMcpConfig('http://127.0.0.1:3111/mcp', tricky))
    expect(parsed.mcp.servers[MCP_SERVER_KEY].headers.Authorization).toBe(`Bearer ${tricky}`)
  })
})

describe('令牌名称与上限', () => {
  it('名称去首尾空白后不能为空、不能超过上限', () => {
    expect(tokenNameError('  我的 ZCode  ')).toBeNull()
    expect(tokenNameError('')).toContain('请先填写')
    expect(tokenNameError('   ')).toContain('请先填写')
    expect(tokenNameError('x'.repeat(MCP_TOKEN_NAME_MAX))).toBeNull()
    expect(tokenNameError('x'.repeat(MCP_TOKEN_NAME_MAX + 1))).toContain(String(MCP_TOKEN_NAME_MAX))
  })

  it('达到上限后不能再签发', () => {
    const full = Array.from({ length: MCP_TOKEN_LIMIT }, (_, i) => token({ id: String(i) }))
    expect(tokenLimitReached([])).toBe(false)
    expect(tokenLimitReached(full.slice(0, -1))).toBe(false)
    expect(tokenLimitReached(full)).toBe(true)
  })
})

describe('令牌时间文案', () => {
  it('创建时间与最近使用时间按本地时间展示；从未使用时明确说明', () => {
    const created = new Date('2026-12-11T01:02:03.000Z')
    const local = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, '0')}-${String(created.getDate()).padStart(2, '0')} ${String(created.getHours()).padStart(2, '0')}:${String(created.getMinutes()).padStart(2, '0')}`
    expect(tokenCreatedText(token())).toBe(`创建于 ${local}`)
    expect(tokenUsageText(token())).toBe('尚未使用')
    expect(tokenUsageText(token({ lastUsedAt: '2026-12-11T01:02:03.000Z' }))).toBe(`最近使用 ${local}`)
  })

  it('解析不了的时间原样显示，不猜测格式', () => {
    expect(tokenCreatedText(token({ createdAt: 'not-a-time' }))).toBe('创建于 not-a-time')
  })
})
