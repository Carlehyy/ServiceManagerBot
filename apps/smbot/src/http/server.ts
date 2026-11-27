import Fastify from "fastify"
import fastifyStatic from "@fastify/static"
import { existsSync } from "node:fs"
import path from "node:path"
import { AuthService } from "../admin/auth.js"
import { registerAdminRoutes, type AdminDeps } from "../admin/routes.js"
import { registerCallbackRoutes, type CallbackDeps } from "./callback.js"
import type { ListenPorts } from "../config/ports.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import { log } from "../logger.js"

export interface HttpOptions {
  ports: ListenPorts
  admin: AdminDeps
  callback: CallbackDeps
  webDir?: string
}

export async function startServers(opts: HttpOptions) {
  const { ports } = opts
  const auth = opts.admin.auth ?? new AuthService({
    dir: path.join(opts.admin.baseDir, CONFIG_DIR_NAME),
    env: opts.admin.env,
  })
  const admin = { ...opts.admin, auth }

  const adminApp = Fastify({ logger: false })
  await adminApp.register(async (instance) => {
    await registerAdminRoutes(instance, admin)
  })
  if (opts.webDir && existsSync(opts.webDir)) {
    await adminApp.register(fastifyStatic, { root: opts.webDir, prefix: "/" })
    adminApp.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ ok: false, error: "not found" })
      return reply.sendFile("index.html")
    })
  }

  const callbackApp = Fastify({ logger: false })
  await registerCallbackRoutes(callbackApp, opts.callback)

  // UI 与管理 API 共用同一套路由：3111 提供页面 + /api，4182 提供 API
  const uiApp = Fastify({ logger: false })
  await uiApp.register(async (instance) => {
    await registerAdminRoutes(instance, admin)
  })
  if (opts.webDir && existsSync(opts.webDir)) {
    await uiApp.register(fastifyStatic, { root: opts.webDir, prefix: "/" })
    uiApp.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ ok: false, error: "not found" })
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
