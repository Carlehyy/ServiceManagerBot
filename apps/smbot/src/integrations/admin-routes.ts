import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from "fastify"
import { AccountStoreError, platformUserAccess, type AuthService } from "../admin/auth.js"
import { recordAdminAudit } from "../admin/audit.js"
import { isLocalRequest, isSameOrigin } from "../message-push/origin.js"
import { XIAOLUBAN_TEST_MESSAGE, IntegrationError, normalizeXiaolubanRecipient, type IntegrationAccount, type XiaolubanStatus } from "./contracts.js"
import type { XiaolubanService } from "./service.js"

export const XIAOLUBAN_ADMIN_PATH = "/api/admin/integrations/xiaoluban"

export interface IntegrationMcpAddress {
  mcpUrl: string | null
  remoteMcp: boolean
}

interface IntegrationRoutesDeps {
  baseDir: string
  auth: AuthService
  token: string
  service: XiaolubanService
  mcpAddress: (req: FastifyRequest) => IntegrationMcpAddress
}

function failure(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ ok: false, code, error })
}

function exactBody(body: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const actual = Object.keys(body)
  return actual.length === fields.length && fields.every((field) => Object.hasOwn(body, field))
    ? body as Record<string, unknown> : null
}

export function registerXiaolubanAdminRoutes(app: FastifyInstance, deps: IntegrationRoutesDeps): void {
  const authorize = (req: FastifyRequest, reply: FastifyReply): number | null => {
    const { user, bearer } = platformUserAccess(req, deps)
    if (!user) {
      if (bearer) failure(reply, 403, "session_required", "请使用本人账号登录后管理外部集成")
      else failure(reply, 401, "login_required", "请先登录")
      return null
    }
    if (user.mustChangePassword) {
      failure(reply, 403, "password_change_required", "请先修改初始密码")
      return null
    }
    const fetchSite = req.headers["sec-fetch-site"]
    if (fetchSite === "cross-site" || fetchSite === "same-site" || !isSameOrigin(req)) {
      failure(reply, 403, "origin_rejected", "不允许跨站请求")
      return null
    }
    // 正式后台由本机操作。未加密的接口不得透过非回环连接接收上游 Token。
    if (req.protocol !== "https" && !isLocalRequest(req)) {
      failure(reply, 403, "secure_context_required", "请从本机后台管理外部集成")
      return null
    }
    return user.id
  }
  const options: RouteShorthandOptions = {
    bodyLimit: 32 * 1024,
    onRequest: async (req, reply) => {
      reply.header("cache-control", "no-store")
      if (authorize(req, reply) === null) return reply
    },
    // Fastify 的解析错误可能附带原始输入。凭据接口一律返回固定文案。
    errorHandler(error, _req, reply) {
      if (error.statusCode === 413) return failure(reply, 413, "request_too_large", "请求体过大")
      if (error.statusCode === 400 || error.statusCode === 415) {
        return failure(reply, 400, "invalid_request", "请求体格式不正确")
      }
      return failure(reply, 500, "integration_failed", "操作未完成，请先查看当前连接状态")
    },
  }
  const invalidBody = (reply: FastifyReply) => failure(reply, 400, "invalid_request", "请求体格式不正确")
  const audit = (req: FastifyRequest, accountId: number, action: string, scope: string, allowed: boolean) =>
    recordAdminAudit({
      baseDir: deps.baseDir, operator: req.authUser?.username ?? `account-${accountId}`,
      category: "外部集成", action, target: `account-${accountId}`, scope, allowed,
    })
  const actionForRoute = (route: string): string | null => ({
    [`PUT ${XIAOLUBAN_ADMIN_PATH}`]: "token-save",
    [`DELETE ${XIAOLUBAN_ADMIN_PATH}`]: "token-disconnect",
    [`POST ${XIAOLUBAN_ADMIN_PATH}/keys`]: "mcp-key-issue",
    [`DELETE ${XIAOLUBAN_ADMIN_PATH}/keys/:id`]: "mcp-key-revoke",
  } as Record<string, string>)[route] ?? null
  // recipient 是前端“发送测试”的缺省收件人：当前登录账号的用户名（工号）。服务端没有固定收件人，也不替请求兜底。
  const project = (status: XiaolubanStatus, req: FastifyRequest) => ({
    ...status,
    ...deps.mcpAddress(req),
    recipient: req.authUser?.username ?? "",
    testMessage: XIAOLUBAN_TEST_MESSAGE,
  })
  const own = (handler: (account: IntegrationAccount, req: FastifyRequest, reply: FastifyReply) => unknown) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const action = actionForRoute(`${req.method} ${req.routeOptions.url}`)
      let accountId: number | null = null
      try {
        // 请求体读取期间可能已退出、改密或停用；在实际操作前再查会话和账号版本。
        const id = authorize(req, reply)
        if (id === null) return reply
        const account = deps.auth.activeCredentialStamp(id)
        if (!account) return failure(reply, 401, "login_required", "请先登录")
        accountId = id
        const result = await handler(account, req, reply)
        if (action) audit(req, id, action, reply.statusCode < 400 ? "操作完成" : "请求被拒绝", reply.statusCode < 400)
        return result
      } catch (error) {
        if (action && accountId !== null) {
          audit(req, accountId, action, error instanceof IntegrationError ? error.code : "operation_failed", false)
        }
        if (error instanceof IntegrationError) return failure(reply, error.status, error.code, error.message)
        if (error instanceof AccountStoreError) return failure(reply, 503, "account_store_unavailable", "账号存储暂时不可用")
        return failure(reply, 500, "integration_failed", "操作未完成，请先查看当前连接状态")
      }
    }

  app.get(XIAOLUBAN_ADMIN_PATH, options, own((account, req) => project(deps.service.status(account), req)))
  app.put(XIAOLUBAN_ADMIN_PATH, options, own((account, req, reply) => {
    const body = exactBody(req.body, ["token"])
    if (typeof body?.token !== "string") return invalidBody(reply)
    return project(deps.service.save(account, body.token), req)
  }))
  app.delete(XIAOLUBAN_ADMIN_PATH, options, own((account, req, reply) => {
    if (req.body !== undefined) return invalidBody(reply)
    return project(deps.service.disconnect(account), req)
  }))
  app.post(`${XIAOLUBAN_ADMIN_PATH}/test`, options, own((account, req, reply) => {
    // 请求体严格为 {confirm, request_id, recipient}：收件人必填且须符合约定形态（去首尾空白后 3 到 32 位字母或数字），
    // 缺失或不合规一律回固定文案的 invalid_request，不回显输入，也不退回到任何缺省收件人。
    const body = exactBody(req.body, ["confirm", "request_id", "recipient"])
    if (body?.confirm !== true || typeof body.request_id !== "string" || typeof body.recipient !== "string") return invalidBody(reply)
    const recipient = normalizeXiaolubanRecipient(body.recipient)
    if (recipient === null) return invalidBody(reply)
    return deps.service.sendTest(account, body.request_id, recipient)
  }))
  app.post(`${XIAOLUBAN_ADMIN_PATH}/keys`, options, own((account, req, reply) => {
    const body = exactBody(req.body, ["name"])
    if (typeof body?.name !== "string") return invalidBody(reply)
    return reply.code(201).send(deps.service.issueKey(account, body.name))
  }))
  app.delete(`${XIAOLUBAN_ADMIN_PATH}/keys/:id`, options, own((account, req, reply) => {
    if (req.body !== undefined) return invalidBody(reply)
    deps.service.revokeKey(account, (req.params as { id: string }).id)
    return { ok: true }
  }))
}
