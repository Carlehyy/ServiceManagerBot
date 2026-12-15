/**
 * MCP 端对接 message-push 服务层的依赖契约。
 *
 * 直接采用主会话 message-push/service.js 的真实类型（结构化兼容）：
 * 装配时传入 MessagePushService 实例即可；独立测试可用同形替身
 * （OutboxTransport + 合成工号，绝不真实外发，不读真实账号配置）。
 */
import type { AuthService } from "../admin/auth.js"
import type { MessagePushService } from "../message-push/service.js"

export type McpPushService = MessagePushService

/** 与 message-push/service.js 的 PushSource 同形：check() 每次重查授权现状。 */
export type McpPushSource = import("../message-push/service.js").PushSource

/** 与 message-push/service.js 的 PushGrant 同形：all 全量，或白名单收件账号。 */
export type McpPushGrant = import("../message-push/service.js").PushGrant

/** 两组路由共用的依赖：与主会话接线约定一致。 */
export interface McpRouteDeps {
  baseDir: string
  auth: AuthService
  push: McpPushService
}
