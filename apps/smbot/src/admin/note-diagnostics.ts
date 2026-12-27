import { randomBytes } from "node:crypto"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { log } from "../logger.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { isSameOriginRequest } from "./auth.js"
import { noteOperations, noteResults, type NoteOperation } from "./note-contract.js"

const report = z
  .strictObject({
    trace: z.string().regex(/^[0-9a-f]{16}$/),
    operation: z.enum(noteOperations),
    online: z.boolean(),
    attempts: z
      .array(
        z.strictObject({
          result: z.enum(noteResults),
          status: z.int().min(100).max(599).optional(),
          ms: z.int().nonnegative(),
        }),
      )
      .min(1)
      .max(2),
  })
  .refine((value) => value.attempts[0]?.result !== "ok")

export function noteMember(req: FastifyRequest) {
  const user = req.authUser
  if (!req.headers.authorization && user?.role === "user" && !user.mustChangePassword && isSameOriginRequest(req))
    return user
}

// 诊断不能依赖笔记数据库正常打开。只接受枚举、数字和固定长度编号，不接收 URL、异常文本或笔记字段。
export function registerNoteDiagnostics(app: FastifyInstance) {
  const limiter = new McpRateLimiter(20, 60_000, Date.now, 4096)
  app.post("/api/notes/diagnostics", { bodyLimit: 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store")
    const user = noteMember(req)
    if (!user) return reply.code(403).send()
    const parsed = report.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send()
    if (limiter.hit(String(user.id))) return reply.code(429).send()
    log("notes", JSON.stringify({ source: "browser", ...parsed.data }))
    return reply.code(204).send()
  })
}

export class NoteDataError extends Error {
  constructor(
    readonly reason: "invalid_preview" | "invalid_template" | "invalid_content_json" | "invalid_content",
    readonly row?: number,
  ) {
    super(reason)
  }
}

// Fastify 的身份检查、请求体限制也可能在 handler 之前拒绝请求，统一在响应后记录。
const failures = new WeakMap<FastifyRequest, object>()
export function noteException(req: FastifyRequest, stage: "database_init" | "operation", error: unknown) {
  if (error instanceof NoteDataError) {
    failures.set(req, { stage: "decode", cause: error.reason, row: error.row })
    return
  }
  const info = error as { code?: unknown; errcode?: unknown }
  const code =
    typeof info?.code === "string" &&
    /^(?:ERR_SQLITE_ERROR|EACCES|EPERM|EROFS|ENOENT|ENOSPC|EMFILE|EISDIR|ENOTDIR)$/.test(info.code)
      ? info.code
      : "unexpected"
  // 只取笔记模块栈帧的行列号，不记录包含路径、SQL 或用户输入的 message 和 stack。
  const location =
    error instanceof Error ? error.stack?.match(/\n +at [^\n]*[\\/]notes\.[jt]s:(\d+:\d+)/)?.[1] : undefined
  failures.set(req, {
    stage,
    cause: code,
    location,
    sqliteCode: typeof info?.errcode === "number" ? info.errcode : undefined,
  })
}

const reasons: Record<number, string> = {
  400: "invalid_input",
  401: "login_required",
  403: "access_denied",
  404: "not_found",
  409: "revision_conflict",
  413: "body_too_large",
  415: "unsupported_media_type",
}

export function logNoteFailure(operation: NoteOperation) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const status = reply.statusCode
    if (status < 400) return
    const header = req.headers["x-client-trace"]
    const match = typeof header === "string" && /^([0-9a-f]{16})\.([12])$/.exec(header)
    const archived = operation === "catalog" && (req.query as { archived?: string })?.archived === "true"
    log(
      "notes",
      JSON.stringify({
        source: "server",
        trace: match ? match[1] : randomBytes(8).toString("hex"),
        attempt: match ? Number(match[2]) : 1,
        operation: archived ? "archive" : operation,
        status,
        ms: Math.round(reply.elapsedTime),
        ...(failures.get(req) ?? { stage: "request", cause: reasons[status] ?? "http_error" }),
      }),
    )
  }
}
