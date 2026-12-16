import Fastify from "fastify"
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

export interface HttpOptions {
  ports: ListenPorts
  admin: AdminDeps
  callback: CallbackDeps
  webDir?: string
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
  const admin = {
    ...opts.admin,
    auth,
    // SSH 材料目录取自注册表：密钥生成、指纹信任与助手实际启动必须读写同一个目录。
    acpSsh: opts.admin.acpSsh ?? (opts.admin.hostDiagnostics === false ? undefined
      : new AcpSshService(opts.admin.loader.acpRegistry.configDir)),
  }
  opts.admin.loader.acpRegistry.isAdminOwner = (ownerId: number) => auth.isAdminOwner(ownerId)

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
      await Promise.all([callbackApp.close(), adminApp.close(), uiApp.close()])
    },
  }
}
