import Fastify, { type FastifyRequest } from "fastify"
import fastifyStatic from "@fastify/static"
import { existsSync } from "node:fs"
import path from "node:path"
import { AuthService } from "../admin/auth.js"
import { AcpSshService } from "../admin/acp-ssh.js"
import { registerAdminRoutes, type AdminDeps } from "../admin/routes.js"
import { registerCallbackRoutes, type CallbackDeps } from "./callback.js"
import type { ListenPorts } from "../config/ports.js"
import { PUSH_MCP_ENDPOINT, registerMcpMessageRoutes } from "../push-mcp/message-routes.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import { log } from "../logger.js"
import { XIAOLUBAN_MCP_PATH } from "../integrations/contracts.js"
import { createXiaolubanUpstream, type XiaolubanUpstream } from "../integrations/upstream.js"
import { XiaolubanService } from "../integrations/service.js"
import { registerXiaolubanMcpRoutes } from "../integrations/mcp-routes.js"
import { createXiaolubanHttpsApp, readXiaolubanHttpsSettings } from "../integrations/https-listener.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"

export interface HttpOptions {
  ports: ListenPorts
  admin: AdminDeps
  callback: CallbackDeps
  webDir?: string
  /** 自动化测试专用替身；生产上游地址只由进程环境提供。 */
  xiaolubanUpstream?: XiaolubanUpstream | null
}

function isApiPath(url: string): boolean {
  const path = url.split("?")[0]!
  return path.startsWith("/api/") || path === PUSH_MCP_ENDPOINT || path.startsWith(`${PUSH_MCP_ENDPOINT}/`)
    || path === XIAOLUBAN_MCP_PATH || path.startsWith(`${XIAOLUBAN_MCP_PATH}/`)
}

export async function startServers(opts: HttpOptions) {
  const { ports } = opts
  const auth = opts.admin.auth ?? new AuthService({
    dir: path.join(opts.admin.baseDir, CONFIG_DIR_NAME),
    env: opts.admin.env,
  })
  const admin = {
    ...opts.admin,
    auth,
    // SSH 材料目录取自注册表：密钥生成、指纹信任与助手实际启动必须读写同一个目录。
    acpSsh: opts.admin.acpSsh ?? (opts.admin.hostDiagnostics === false ? undefined
      : new AcpSshService(opts.admin.loader.acpRegistry.configDir)),
  }
  opts.admin.loader.acpRegistry.isAdminOwner = (ownerId: number) => auth.isAdminOwner(ownerId)
  const integrationLimiter = new McpRateLimiter(20, 60_000)
  const integrationSettings = readXiaolubanHttpsSettings(process.env, [ports.callback, ports.admin, ports.ui, 4080])
  const upstream = opts.xiaolubanUpstream !== undefined
    ? opts.xiaolubanUpstream
    : createXiaolubanUpstream(process.env.SMBOT_XIAOLUBAN_SEND_URL)
  if (!upstream) log("外部集成", "小鲁班官方 HTTPS 发送地址未配置，发送能力保持关闭")
  const xiaoluban = new XiaolubanService({
    dir: path.join(admin.baseDir, CONFIG_DIR_NAME),
    getAccount: (id) => auth.activeCredentialStamp(id),
    // MCP 不传 recipient 时的缺省收件人：密钥所属账号的本人用户名（工号）。只读账号的对外视图，不碰口令哈希与会话。
    // 注入在服务上而不是路由上：专用 HTTPS 监听（https-listener）另行装配 MCP 路由，拿到的是同一个服务实例。
    getAccountUsername: (id) => auth.listPlatformAccounts().find((account) => account.id === id)?.username ?? null,
    upstream,
  })
  // MCP 地址的主机名跟随用户实际访问的主机名，端口固定为 UI 入口（MCP 只挂在 UI 应用上）；
  // 配置了专用 HTTPS 监听时给对外地址。入口本身始终挂载，是否放行由 mcp-routes 按
  // “真实连接来源 + Host 回环”逐请求复核，局域网明文连接仍被拒。
  const mcpAddress = (req: FastifyRequest) => {
    if (integrationSettings) return { mcpUrl: integrationSettings.url.href, remoteMcp: true }
    const fallbackHost = ports.host === "::1" ? "[::1]" : ports.host.toLowerCase()
    // 去掉 Host 头里的端口（保留 IPv6 方括号），只取主机名；MCP 端口用 UI 端口。
    const hostname = (req.headers.host ?? `${fallbackHost}:${ports.ui}`).replace(/:\d+$/, "")
    return { mcpUrl: `${req.protocol}://${hostname}:${ports.ui}${XIAOLUBAN_MCP_PATH}`, remoteMcp: false }
  }
  const adminWithIntegrations = { ...admin, xiaoluban: { service: xiaoluban, mcpAddress } }

  const adminApp = Fastify({ logger: false })
  await adminApp.register(async (instance) => {
    await registerAdminRoutes(instance, { ...adminWithIntegrations, messagePushMcpEnabled: false })
  })
  if (opts.webDir && existsSync(opts.webDir)) {
    await adminApp.register(fastifyStatic, { root: opts.webDir, prefix: "/" })
    adminApp.setNotFoundHandler((req, reply) => {
      if (isApiPath(req.url)) return reply.code(404).send({ ok: false, error: "not found" })
      return reply.sendFile("index.html")
    })
  }

  const callbackApp = Fastify({ logger: false })
  await registerCallbackRoutes(callbackApp, opts.callback)

  // UI 与管理 API 共用同一套路由：3111 提供页面 + /api，4182 提供 API
  const uiApp = Fastify({ logger: false })
  const push = admin.messagePush
  const messagePushMcpEnabled = !!push && ["127.0.0.1", "::1", "localhost"].includes(ports.host.toLowerCase())
  await uiApp.register(async (instance) => {
    await registerAdminRoutes(instance, { ...adminWithIntegrations, messagePushMcpEnabled })
  })
  if (push && messagePushMcpEnabled) {
    await uiApp.register(async (instance) => {
      await registerMcpMessageRoutes(instance, { baseDir: admin.baseDir, auth, push })
    })
  }
  // 小鲁班 MCP 与后台页面同入口挂载；明文请求是否放行由 mcp-routes 逐请求按回环来源复核，
  // 因此非回环绑定（如 0.0.0.0）下本机回环访问仍可用，局域网明文连接仍被拒。不扩展已有两个入口。
  registerXiaolubanMcpRoutes(uiApp, { service: xiaoluban, limiter: integrationLimiter })
  if (opts.webDir && existsSync(opts.webDir)) {
    await uiApp.register(fastifyStatic, { root: opts.webDir, prefix: "/" })
    uiApp.setNotFoundHandler((req, reply) => {
      if (isApiPath(req.url)) return reply.code(404).send({ ok: false, error: "not found" })
      return reply.sendFile("index.html")
    })
  }

  let xiaolubanHttpsApp: ReturnType<typeof createXiaolubanHttpsApp> | null = null
  try {
    if (integrationSettings) {
      xiaolubanHttpsApp = createXiaolubanHttpsApp(integrationSettings, xiaoluban, integrationLimiter)
    }
  } catch {
    await Promise.allSettled([callbackApp.close(), adminApp.close(), uiApp.close()])
    throw new Error("小鲁班 MCP 专用 HTTPS 监听启动失败")
  }
  try {
    await callbackApp.listen({ host: ports.host, port: ports.callback })
    log("回调", `HTTP 服务监听 http://${ports.host}:${ports.callback}/send`)
    await adminApp.listen({ host: ports.host, port: ports.admin })
    log("管理", `API 监听 http://${ports.host}:${ports.admin}/api/admin/health`)
    await uiApp.listen({ host: ports.host, port: ports.ui })
    log("后台", `UI 监听 http://${ports.host}:${ports.ui}/`)
  } catch (error) {
    await Promise.allSettled([callbackApp.close(), adminApp.close(), uiApp.close(), xiaolubanHttpsApp?.close()])
    throw error
  }
  if (integrationSettings && xiaolubanHttpsApp) {
    try {
      await xiaolubanHttpsApp.listen({ host: integrationSettings.host, port: integrationSettings.port })
      log("外部集成", "小鲁班 MCP 专用 HTTPS 监听已启动")
    } catch {
      await Promise.allSettled([callbackApp.close(), adminApp.close(), uiApp.close(), xiaolubanHttpsApp.close()])
      throw new Error("小鲁班 MCP 专用 HTTPS 监听启动失败")
    }
  }

  return {
    async close() {
      await Promise.all([callbackApp.close(), adminApp.close(), uiApp.close(), xiaolubanHttpsApp?.close()])
    },
  }
}
