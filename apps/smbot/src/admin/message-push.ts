import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { normalizePersonId } from "../validators.js"
import { isRecord, PushError, pushErrorResponse } from "../message-push/errors.js"
import { isSameOrigin } from "../message-push/origin.js"
import type { MessagePushService, WebPushSource } from "../message-push/service.js"
import type { W3DirectoryLogin } from "../message-push/w3-login.js"
import type { AuthService } from "./auth.js"

const ROUTE = "/api/admin/message-push"

/** 批量解析一次最多接受的账号数（人员名单页一次传整份白名单与黑名单）。 */
const LOOKUP_MAX = 500

export function registerMessagePushRoutes(app: FastifyInstance, auth: AuthService, push: MessagePushService, directoryLogin?: W3DirectoryLogin): void {
  function handler(operation: (req: FastifyRequest, source: WebPushSource) => unknown) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "no-store")
      try {
        const { authUser, sessionToken } = req
        if (!authUser || !sessionToken) throw new PushError(401, "login_required", "请先登录后台")
        if (!isSameOrigin(req)) throw new PushError(403, "origin_rejected", "不允许跨站调用消息推送")
        const id = authUser.id
        const source: WebPushSource = {
          type: "web", id: String(id), sessionToken,
          check: () => auth.userBySession(sessionToken)?.id === id ? { scope: "all" } : null,
        }
        return await operation(req, source)
      } catch (error) {
        const { status, body } = pushErrorResponse(error)
        return reply.code(status).send(body)
      }
    }
  }

  app.get(`${ROUTE}/recipients`, handler((req, source) => push.search(isRecord(req.query) ? req.query.query : undefined, source)))
  app.post(`${ROUTE}/preview`, { bodyLimit: 128 * 1024 }, handler((req, source) => {
    const { recipient, document } = isRecord(req.body) ? req.body : {}
    return push.previewWeb({ recipient, document }, source)
  }))
  app.post(`${ROUTE}/send`, { bodyLimit: 1024 }, handler((req, source) => {
    const body = isRecord(req.body) ? req.body : {}
    if (Object.keys(body).some((key) => key !== "confirmation")) {
      throw new PushError(400, "invalid_confirmation", "确认请求不能替换已预览的内容或收件人")
    }
    return push.sendWeb(body.confirmation, source)
  }))
  // 按账号批量取姓名/部门（消息路由页展示）：只读目录，不发消息。账号大小写/首尾空白归一后去重，
  // 不是完整 WeLink 账号的条目按「未解析」原样返回，不让一条脏数据拖垮整次解析。
  app.post(`${ROUTE}/directory/lookup`, { bodyLimit: 64 * 1024 }, handler(async (req, source) => {
    const raw = isRecord(req.body) ? req.body.accounts : undefined
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > LOOKUP_MAX || raw.some((account) => typeof account !== "string")) {
      throw new PushError(400, "invalid_accounts", `accounts 需要是 1–${LOOKUP_MAX} 个 WeLink 账号的数组`)
    }
    const accounts = raw.map((account) => normalizePersonId(account) ?? account.trim())
    const result = await push.lookup(accounts, source)
    return { employees: result.employees, unresolved: result.unresolved }
  }))

  if (directoryLogin) {
    // 员工目录登录：状态 / 发起 / 取消。响应只含状态与登录页地址，绝不含 Cookie。
    app.get(`${ROUTE}/directory/login`, handler(() => directoryLogin.state()))
    app.post(`${ROUTE}/directory/login`, handler(() => directoryLogin.start()))
    app.delete(`${ROUTE}/directory/login`, handler(() => directoryLogin.cancel()))
  }
}
