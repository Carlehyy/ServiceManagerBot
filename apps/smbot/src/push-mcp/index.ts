/**
 * MCP 消息推送端导出面（主会话接线用）：
 * - registerMcpMessageRoutes(app, deps)：无状态 Streamable HTTP /mcp/message-push，只注册在 UI 回环应用；
 * - registerMcpKeyRoutes(app, deps)：密钥管理 API，注册在管理路由（admin/routes）内。
 * 两者 deps 均为 { baseDir, auth: AuthService, push: MessagePushService }（结构化兼容）。
 */
export { PUSH_MCP_ENDPOINT, registerMcpMessageRoutes, type McpMessageRoutesDeps } from "./message-routes.js"
export { registerMcpKeyRoutes, type McpKeyRoutesDeps } from "./keys.js"
export {
  keyViewOf,
  MAX_KEYS_PER_ACCOUNT,
  MAX_WHITELIST_RECIPIENTS,
  McpTokenStore,
  mcpTokensPath,
  MCP_TOKENS_FILE,
  type McpKeyRecord,
  type McpKeyScope,
  type McpKeyView,
} from "./tokens.js"
export { McpRateLimiter } from "./rate-limit.js"
export type { McpRouteDeps, McpPushService, McpPushSource, McpPushGrant } from "./types.js"
