/**
 * MCP 接入的展示模型（纯函数，不依赖 React / DOM）：
 * 接入地址、ZCode 配置片段、令牌名称校验、令牌列表的时间与状态文案。
 *
 * 口径与服务端 mcp/tokens.ts 一致（名称长度、每人上限）；令牌明文只经由一次签发响应，
 * 这里的函数只负责把它拼进配置片段，不做任何存储。单测在 node 环境直接覆盖（mcpAccess.test.ts）。
 */

/** 与服务端一致：每个后台账号最多保留的令牌数、令牌名称长度上限。 */
export const MCP_TOKEN_LIMIT = 5
export const MCP_TOKEN_NAME_MAX = 40

/** ZCode 配置里的服务名；与服务端 MCP_SERVER_INFO.name 一致。 */
export const MCP_SERVER_KEY = 'smbot-messaging'

export interface McpTokenView {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

/** 接入地址：管理后台所在站点的 /mcp。令牌只应发往本站，所以不从别处推算地址。 */
export function mcpEndpoint(origin: string): string {
  return `${origin.trim().replace(/\/+$/, '')}/mcp`
}

/** 令牌名称：去首尾空白后不能为空、不能超长；合法返回 null。 */
export function tokenNameError(raw: string): string | null {
  const name = raw.trim()
  if (!name) return '请先填写令牌名称，例如「我的 ZCode」。'
  if (name.length > MCP_TOKEN_NAME_MAX) return `令牌名称最多 ${MCP_TOKEN_NAME_MAX} 个字符。`
  return null
}

/** 已达上限：不能再签发，只能先撤销。 */
export function tokenLimitReached(tokens: McpTokenView[]): boolean {
  return tokens.length >= MCP_TOKEN_LIMIT
}

/**
 * ZCode 的 MCP 配置片段：合并进 ~/.zcode/cli/config.json。
 * 字段名只能是 type / url / headers——ZCode 的服务端 schema 是严格的，多一个未知字段整个服务会被丢弃。
 */
export function zcodeMcpConfig(url: string, secret: string, serverKey: string = MCP_SERVER_KEY): string {
  const server = { type: 'http', url, headers: { Authorization: `Bearer ${secret}` } }
  return JSON.stringify({ mcp: { servers: { [serverKey]: server } } }, null, 2)
}

const pad = (value: number) => String(value).padStart(2, '0')

/** ISO 时间 → 本地「YYYY-MM-DD HH:mm」；解析不了时原样返回，不猜测格式。 */
function localTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 令牌创建时间。 */
export function tokenCreatedText(token: McpTokenView): string {
  return `创建于 ${localTime(token.createdAt)}`
}

/** 令牌最近使用时间；从未使用时明确说明（撤销长期不用的令牌时可据此判断）。 */
export function tokenUsageText(token: McpTokenView): string {
  return token.lastUsedAt ? `最近使用 ${localTime(token.lastUsedAt)}` : '尚未使用'
}
