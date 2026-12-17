import Fastify from "fastify"
import fastifyStatic from "@fastify/static"
import { existsSync } from "node:fs"
import path from "node:path"
import { AuthService } from "../admin/auth.js"
import { registerAdminRoutes, type AdminDeps } from "../admin/routes.js"
import { AcpDaemonService } from "../agent/acp/daemon-service.js"
import { startDaemonListener } from "../agent/acp/daemon-listener.js"
import { AcpSecretStore } from "../agent/acp/secrets.js"
import { registerCallbackRoutes, type CallbackDeps } from "./callback.js"
import type { DaemonListen } from "../config/daemon.js"
import type { ListenPorts } from "../config/ports.js"
import { PUSH_MCP_ENDPOINT, registerMcpMessageRoutes } from "../push-mcp/message-routes.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import { log } from "../logger.js"

export interface HttpOptions {
  ports: ListenPorts
  admin: AdminDeps
  callback: CallbackDeps
  webDir?: string
  /** Daemon 接入监听配置；缺省或 null 表示本实例不启用接入监听。 */
  daemon?: DaemonListen | null
  /** 安装命令里下载安装包的地址（协议 + 主机 + 后台端口）。 */
  daemonDownloadOrigin?: string
}

function isApiPath(url: string): boolean {
  const path = url.split("?")[0]!
  return path.startsWith("/api/") || path === PUSH_MCP_ENDPOINT || path.startsWith(`${PUSH_MCP_ENDPOINT}/`)
}

export async function startServers(opts: HttpOptions) {
  const { ports } = opts
  const auth = opts.admin.auth ?? new AuthService({
    dir: path.join(opts.admin.baseDir, CONFIG_DIR_NAME),
    env: opts.admin.env,
  })
  const registry = opts.admin.loader.acpRegistry
  registry.isAdminOwner = (ownerId: number) => auth.isAdminOwner(ownerId)
  const secrets = new AcpSecretStore(registry.configDir)
  // 未启用或启动失败时的降级形态：不监听，所有电脑按离线处理，页面如实显示原因。
  const disabledDaemon = (reason?: string) => new AcpDaemonService({ registry, listen: null, secrets, downloadOrigin: "", disabledReason: reason })
  let acpDaemon: AcpDaemonService | undefined
  let daemonClose: (() => Promise<void>) | null = null
  if (opts.admin.acpDaemon) {
    acpDaemon = opts.admin.acpDaemon
  } else if (opts.daemon) {
    try {
      const listener = await startDaemonListener({
        listen: opts.daemon, registry, secrets, downloadOrigin: opts.daemonDownloadOrigin ?? "",
      })
      acpDaemon = listener.service
      daemonClose = listener.close
    } catch (error) {
      // 接入监听起不来（端口被占用、证书生成失败）只影响 Daemon 功能：记录原因、页面提示，平台其余部分照常启动。
      const reason = error instanceof Error ? error.message : String(error)
      log("Daemon", `接入监听启动失败，Daemon 功能暂不可用: ${reason}`)
      acpDaemon = disabledDaemon(`接入监听启动失败：${reason.slice(0, 200)}。请检查 SMBOT_DAEMON_LISTEN_HOST、SMBOT_DAEMON_PORT、证书与端口占用后重启服务`)
    }
  } else {
    acpDaemon = disabledDaemon()
  }
  // 三个端口的应用必须共用同一个接入服务：节点登记、配对码与在线状态只有一份。
  const admin = { ...opts.admin, auth, acpDaemon }

  const adminApp = Fastify({ logger: false })
  await adminApp.register(async (instance) => {
    await registerAdminRoutes(instance, { ...admin, messagePushMcpEnabled: false })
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
    await registerAdminRoutes(instance, { ...admin, messagePushMcpEnabled })
  })
  if (push && messagePushMcpEnabled) {
    await uiApp.register(async (instance) => {
      await registerMcpMessageRoutes(instance, { baseDir: admin.baseDir, auth, push })
    })
  }
  if (opts.webDir && existsSync(opts.webDir)) {
    await uiApp.register(fastifyStatic, { root: opts.webDir, prefix: "/" })
    uiApp.setNotFoundHandler((req, reply) => {
      if (isApiPath(req.url)) return reply.code(404).send({ ok: false, error: "not found" })
      return reply.sendFile("index.html")
    })
  }

  await callbackApp.listen({ host: ports.host, port: ports.callback })
  log("回调", `HTTP 服务监听 http://${ports.host}:${ports.callback}/send`)
  await adminApp.listen({ host: ports.host, port: ports.admin })
  log("管理", `API 监听 http://${ports.host}:${ports.admin}/api/admin/health`)
  await uiApp.listen({ host: ports.host, port: ports.ui })
  log("后台", `UI 监听 http://${ports.host}:${ports.ui}/`)

  return {
    async close() {
      // 先关接入监听：Daemon 收到 SERVER_SHUTDOWN 后知道可以重连。
      await daemonClose?.()
      await Promise.all([callbackApp.close(), adminApp.close(), uiApp.close()])
    },
  }
}
