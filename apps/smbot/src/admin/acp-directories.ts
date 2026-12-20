import { posixDirectory } from "../agent/acp/daemon-protocol.js"
/**
 * 远端目录浏览：经 Daemon 列出目标电脑下一级文件夹，供界面逐级选择助手的工作目录。
 * 只列文件夹名与路径，不涉及文件、不读取内容；目标电脑必须是操作人自己名下的（管理员可全部）。
 * 请求路径先在平台侧按 Daemon 的同一规则校验，不合法不发给 Daemon；
 * Daemon 的失败只映射成平台固定文案与机器码，原始 message 一律不外传。
 */
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import {
  ACP_DIRECTORY_ERROR, AcpDirectoryError, createAcpDirectories, directoryError, normalizeDirectoryPath,
} from "../agent/acp/directories.js"
import { ACP_AGENT_ID } from "../agent/acp/workspace.js"
import { recordAdminAudit } from "./audit.js"
import { acpAccess, canAccess, type AcpOperator } from "./acp-access.js"
import type { AdminDeps } from "./routes.js"

/** 全局最多同时处理的列目录请求数：每台电脑的 RPC 会占用 Daemon 的一条连接，总量必须有界。 */
const MAX_INFLIGHT = 8
/** 每台电脑每分钟的请求上限。 */
const RATE_WINDOW_MS = 60_000
const RATE_MAX = 240
/** 请求体上限：4096 字符的路径经 JSON 转义与 UTF-8 编码后仍有余量，不能让 413 抢在路径校验之前。 */
const BODY_LIMIT = 32 * 1024

/** 不区分“未登记”和“无权访问”，避免借接口探测他人电脑；与 acp-environments.ts 同一句文案。 */
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const BAD_REQUEST = "请选择已登记的电脑，并填写有效的目录路径"
const WORKSPACE_INVALID = "主机登记无效或仍是旧版本，请先运行助手工作区迁移"
const DISABLED = "当前实例未启用主机目录浏览"
const BUSY_HOST = "这台电脑正在列目录，请稍后重试"
const BUSY_GLOBAL = "正在列目录的请求过多，请稍后再试"
const TOO_FREQUENT = "列目录请求过于频繁，请稍后再试"

const directoryBody = z.object({
  hostId: z.string().regex(ACP_AGENT_ID),
  /** null 表示列出这台电脑的盘符。 */
  path: z.union([z.null(), z.string().min(1).max(4096)]),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict()

export function registerAcpDirectoryRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const workspace = deps.loader.acpRegistry.workspace
  const service = deps.acpDirectories ?? (deps.acpDaemon ? createAcpDirectories(deps.acpDaemon) : null)
  /** 同一台电脑同一时刻只允许一个在途列目录请求：Hub 对同一节点也只承载一个 RPC。 */
  const busy = new Set<string>()
  /** 每台电脑一个一分钟窗口；键只来自工作区里已登记的电脑，规模有界。 */
  const windows = new Map<string, { at: number; count: number }>()

  const tooFrequent = (hostId: string, now: number): boolean => {
    const entry = windows.get(hostId)
    if (entry === undefined || now - entry.at >= RATE_WINDOW_MS) {
      windows.set(hostId, { at: now, count: 1 })
      return false
    }
    entry.count += 1
    return entry.count > RATE_MAX
  }

  app.post("/api/admin/acp/directories", { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    let operator: AcpOperator | null = null
    let target = "-"
    let pathLabel = "-"
    const audit = (status: number) => {
      if (operator === null) return
      recordAdminAudit({
        baseDir: deps.baseDir, operator: operator.label, category: "本机执行",
        action: "acp-directory-list", target, scope: `${pathLabel} ${status}`, allowed: status === 200,
      })
    }
    const reject = (status: number, error: string, code?: string) => {
      audit(status)
      return reply.code(status).send({ ok: false, error, ...(code ? { code } : {}) })
    }

    const access = acpAccess(req)
    if (!access.ok) return reject(access.status, access.error)
    operator = access.operator
    if (!service) return reject(503, DISABLED)
    const body = directoryBody.safeParse(req.body)
    if (!body.success) return reject(400, BAD_REQUEST)
    const { hostId } = body.data
    const posixPath = body.data.path?.startsWith("/")
    let path: string | null = null
    if (body.data.path !== null) {
      path = posixPath ? posixDirectory(body.data.path) : normalizeDirectoryPath(body.data.path)
      if (path === null) return reject(400, BAD_REQUEST)
    }
    const offset = body.data.offset ?? 0
    target = hostId
    pathLabel = path ?? "roots"

    const current = workspace.read()
    if (current.status === "invalid") return reject(400, WORKSPACE_INVALID)
    const host = current.hosts.find((item) => item.id === hostId)
    if (!host || !canAccess(operator, host.ownerId)) return reject(400, NO_HOST)
    const posix = host.os !== "windows"
    if (path !== null && posixPath !== posix) return reject(400, BAD_REQUEST)
    if (tooFrequent(host.id, Date.now())) return reject(429, TOO_FREQUENT)
    if (busy.has(host.id)) return reject(429, BUSY_HOST)
    if (busy.size >= MAX_INFLIGHT) return reject(429, BUSY_GLOBAL)

    busy.add(host.id)
    try {
      const page = await service.list(host.id, { path, offset, ...(posix ? { posix } : {}) })
      audit(200)
      return { ok: true, ...page }
    } catch (error) {
      // 服务层已把 Daemon 的失败换成固定码；未知异常也按读取失败处理，不透出原始信息。
      const failure = error instanceof AcpDirectoryError ? error : directoryError(ACP_DIRECTORY_ERROR.FAILED)
      // 429 沿用现有接口的写法：只回中文提示，不带机器码。
      return reject(failure.status, failure.message, failure.status === 429 ? undefined : failure.code)
    } finally {
      busy.delete(host.id)
    }
  })
}
