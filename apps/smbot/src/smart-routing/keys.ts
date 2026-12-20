/**
 * Webhook 密钥：明文只在签发响应里出现一次，落盘只存 SHA-256。
 * 密钥只代表签发它的平台账号，作用域限于「把事件送进这个账号的智能路由」，碰不到任何管理接口。
 */
import { createHash, randomBytes } from "node:crypto"

export const WEBHOOK_TOKEN_PREFIX = "smrt_"

export function createWebhookToken(): string {
  return `${WEBHOOK_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

/** 只认 `Bearer <密钥>`；其它写法一律当作没有密钥。 */
export function tokenFromHeader(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/.exec(header?.trim() ?? "")
  const token = match?.[1] ?? ""
  return token.startsWith(WEBHOOK_TOKEN_PREFIX) ? token : null
}

