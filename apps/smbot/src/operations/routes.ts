import { z } from "zod"
import { adviceCommand, problemCommand } from "./advisor.js"
import { AnalysisError } from "./diagnosis.js"
import type { FastifyInstance } from "fastify"
import { DEFAULT_USER, isSameOriginRequest } from "../admin/auth.js"
import { recordAdminAudit } from "../admin/audit.js"
import { command, Conflict } from "./ledger.js"
import type { Operations } from "./service.js"

export async function registerOperations(
  app: FastifyInstance,
  baseDir: string,
  ops: Operations | undefined,
  disabled: boolean,
  resources: (days: number) => { samples: number; online: number; sent: number; failed: number } | undefined,
) {
  const root = "/api/admin/operations"
  app.addHook("preHandler", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store")
    if (
      !req.sessionToken ||
      req.adminBearer ||
      req.headers.authorization !== undefined ||
      !isSameOriginRequest(req) ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      req.authUser?.role !== "admin" ||
      req.authUser.username !== DEFAULT_USER ||
      req.authUser.mustChangePassword
    ) {
      return reply.code(403).send({ error: "仅平台管理员可查看" })
    }
    if (!ops) return reply.code(503).send({ error: disabled ? "平台运行已停用" : "平台运行数据暂不可用" })
  })
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AnalysisError) return reply.code(422).send({ error: error.message })
    if (error instanceof Conflict)
      return reply.code(409).send({ error: "事项已更新或验证条件未满足，请刷新后核对" })
    return reply.code(503).send({ error: "平台运行数据暂不可用，请稍后重试" })
  })
  app.get(root + "/attention", async () => ops!.attention())
  app.post(root + "/problems", { bodyLimit: 2048 }, async (req, reply) => {
    const parsed = problemCommand.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: "请核对问题编号、版本和操作" })
    let allowed = false
    try {
      const result = ops!.problem(parsed.data)
      allowed = true
      return result
    } finally {
      recordAdminAudit({
        baseDir,
        operator: DEFAULT_USER,
        category: "名单与策略",
        action: "operations-problem",
        target: "平台运行",
        scope: [parsed.data.action, parsed.data.id, parsed.data.revision.slice(0, 12)].join(" "),
        allowed,
      })
    }
  })
  app.post(root + "/advice", { bodyLimit: 70000 }, async (req, reply) => {
    const input = adviceCommand.safeParse(req.body)
    if (!input.success) return reply.code(400).send({ error: "请核对建议和操作" })
    ops!.decide(input.data)
    if (input.data.action !== "已读")
      recordAdminAudit({
        baseDir,
        operator: DEFAULT_USER,
        category: "名单与策略",
        action: "operations-advice",
        target: "平台运行",
        scope: input.data.action,
        allowed: true,
      })
    return { ok: true }
  })
  app.get<{ Querystring: { days?: string } }>(root, async (req, reply) => {
    const days = req.query.days ?? "7"
    if (days !== "7" && days !== "28") return reply.code(400).send({ error: "时间范围无效" })
    const period = days === "7" ? 7 : 28
    return { ...ops!.summary(period), resources: resources(period) }
  })
  app.get<{ Params: { id: string } }>(root + "/issues/:id", async (req, reply) => {
    const value = ops!.detail(req.params.id)
    return value ?? reply.code(404).send({ error: "事项已移除或来源不可用" })
  })
  app.get<{ Params: { id: string } }>(root + "/cases/:id", async (req, reply) => {
    const id = req.params.id
    const value = /^[a-f0-9]{64}$/.test(id) ? ops!.raw(id) : undefined
    recordAdminAudit({
      baseDir,
      operator: DEFAULT_USER,
      category: "名单与策略",
      action: "operations-case",
      target: "平台运行",
      scope: value ? id : "无效案例",
      allowed: !!value,
    })
    return value ?? reply.code(404).send({ error: "案例已删除、过期或不可用" })
  })
  const trial = z.strictObject({
    model: z.hex().length(64),
    semantic: z.boolean().optional(),
    key: z.hex().length(64),
    revision: z.int().nonnegative(),
  })
  app.post(root + "/trial", { bodyLimit: 1024 }, async (req, reply) => {
    const parsed = trial.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: "请选择模型和案例" })
    const { model, key, revision } = parsed.data
    let allowed = false
    try {
      const result = await ops!.trial(model, key, revision, parsed.data.semantic)
      const user = ops!.ledger.sources.auth.userBySession(req.sessionToken)
      if (
        !user ||
        user.id !== req.authUser?.id ||
        user.username !== DEFAULT_USER ||
        user.role !== "admin" ||
        user.mustChangePassword
      )
        return reply.code(403).send({ error: "请重新登录" })
      allowed = true
      return result
    } finally {
      recordAdminAudit({
        baseDir,
        operator: DEFAULT_USER,
        category: "名单与策略",
        action: "operations-trial",
        target: "平台运行",
        scope: key,
        allowed,
      })
    }
  })
  app.post(root, { bodyLimit: 70000 }, async (req, reply) => {
    const result = command.safeParse(req.body)
    if (!result.success) return reply.code(400).send({ error: "请核对填写内容，移除敏感信息" })
    const id = ops!.command(result.data)
    recordAdminAudit({
      baseDir,
      operator: DEFAULT_USER,
      category: "名单与策略",
      action: "operations-review",
      target: "平台运行",
      scope: result.data.action,
      allowed: true,
    })
    return { ok: true, id }
  })
}
