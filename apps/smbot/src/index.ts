/**
 * 企业智能协作平台 TypeScript 入口。
 * 开发期默认监听 4181 / 4182 / 3111，绝不抢占现网 4080/4081/4082，也不连接现网网关。
 */
import path from "node:path"
import { PLATFORM_NAME, displayAssistantName } from "./branding.js"
import { ConfigLoader } from "./config/loader.js"
import { allowProductionPorts, resolvePorts } from "./config/ports.js"
import { resolveDaemonDownloadOrigin, resolveDaemonListen } from "./config/daemon.js"
import { createFeedbackStore } from "./admin/feedback-store.js"
import { GatewayClient } from "./gateway/client.js"
import { startServers } from "./http/server.js"
import { loadOrCreateToken } from "./admin/token.js"
import { CONFIG_DIR_NAME, projectRoot } from "./paths.js"
import { log, nowText } from "./logger.js"
import { GatewayTransport, OutboxTransport, type Transport } from "./chat/sender.js"
import { parseWsMessage } from "./chat/messaging.js"
import { MessagePushService } from "./message-push/service.js"
import { W3EmployeeDirectory } from "./message-push/w3-directory.js"
import { W3DirectoryLogin } from "./message-push/w3-login.js"
import { gatewayDownloader } from "./chat/download.js"
import { existsSync } from "node:fs"
import { runtimeDataPath, dataMode } from "./paths.js"
import { assembleBot } from "./bot/assemble.js"
import { readSecret } from "./agent/factory.js"

async function main(): Promise<void> {
  const baseDir = process.env.SMBOT_BASE_DIR?.trim() || projectRoot()
  const ports = resolvePorts(process.env)
  const daemonListen = resolveDaemonListen(process.env, baseDir, ports)
  const loader = new ConfigLoader(baseDir)
  try { loader.load() } catch (e) { log("配置", `加载警告: ${e}`) }

  const token = loadOrCreateToken(path.join(baseDir, CONFIG_DIR_NAME))
  const display = displayAssistantName(loader.get("bot_display_name", ""))

  console.log("============================================================")
  console.log(`  ${PLATFORM_NAME}  (TypeScript)  ${nowText()}`)
  console.log(`  作者：胡溢洋 / h00914276`)
  console.log(`  显示名：${display}`)
  console.log(`  仓库根：${baseDir}`)
  console.log(`  回调：http://${ports.host}:${ports.callback}`)
  console.log(`  管理：http://${ports.host}:${ports.admin}/api/admin/health`)
  console.log(`  后台：http://${ports.host}:${ports.ui}/`)
  console.log(ports.connectGateway ? `  网关：${ports.wsUrl}` : `  现网 Python Bot（4080/4081/4082）保持不动`)
  console.log(daemonListen
    ? `  Daemon 接入：${daemonListen.publicUrl}（${daemonListen.secure ? "TLS" : "明文回环，仅供自测"}）`
    : "  Daemon 接入：未启用（未配置 SMBOT_DAEMON_LISTEN_HOST，助手无法连接电脑）")
  console.log("============================================================")

  const wsSecret = ports.connectGateway
    ? (process.env.SMBOT_WS_SECRET?.trim() || readSecret(baseDir, "ws_secret") || String(loader.get("ws_secret", "") || ""))
    : ""
  const gateway = new GatewayClient({
    url: ports.wsUrl,
    secret: wsSecret,
    connect: ports.connectGateway,
    allowProductionWs: allowProductionPorts(),
  })
  await gateway.connect()

  // 发送层：未连网关（开发期）一律走 outbox 测试替身，绝不进现网群
  const mode = dataMode(process.env)
  const transport: Transport = ports.connectGateway
    ? new GatewayTransport(gateway)
    : new OutboxTransport(runtimeDataPath(baseDir, "outbox", mode))
  const bot = assembleBot({ baseDir, loader, transport, callbackPort: ports.callback, downloadFile: gatewayDownloader(gateway) })
  const accessPolicy = () => loader.accessPolicy()
  if (bot.scanner) {
    const src = String(loader.get("source_repo", "") || "")
    if (src && existsSync(src)) { bot.scanner.start(); log("模块扫描", `已启动 source_repo=${src}`) }
    else log("模块扫描", "source_repo 未配置或不存在，跳过扫描")
  }
  const integrityTimer = setInterval(() => { try { bot.integrity.check() } catch { /* 只告警 */ } }, 60_000)
  integrityTimer.unref()
  log("装配", `数据模式=${mode} 发送=${transport.name} agent=${bot.deps.agent.agent.backend}`)
  gateway.on("message", (msg: Record<string, unknown>) => {
    const parsed = parseWsMessage(msg)
    if (parsed) bot.orchestrator.receive(parsed)
  })
  const reload = setInterval(() => { try { loader.checkReload() } catch { /* 保留旧配置 */ } }, 5000)
  reload.unref()

  const webDir = [
    path.join(baseDir, "dist", "web"),
    path.join(baseDir, "apps", "web", "dist"),
  ].find((p) => existsSync(path.join(p, "index.html")))

  // 在线员工目录 + 自助登录（借鉴 ops_cli 的 IDaaS 浏览器登录办法，不依赖 ops_cli）。
  const directory = new W3EmployeeDirectory({
    baseDir,
    url: process.env.SMBOT_DIRECTORY_URL?.trim() || undefined,
    onUnavailable: (reason) => log("目录", `员工目录不可用：${reason}`),
    renew: () => directoryLogin.renew(),
  })
  const directoryLogin = new W3DirectoryLogin({
    baseDir,
    verify: (cookie) => directory.whoami(cookie),
    log: (message) => log("目录", message),
  })
  // 定时静默续签（默认每 30 分钟）；查询遇到登录失效时也会即时续签一次。
  directoryLogin.startKeeper()

  const servers = await startServers({
    ports,
    webDir,
    daemon: daemonListen,
    daemonDownloadOrigin: daemonListen ? resolveDaemonDownloadOrigin(process.env, ports, daemonListen) : "",
    admin: {
      baseDir,
      loader,
      token,
      ports,
      startedAt: new Date(),
      env: process.env,
      dataMode: bot.mode,
      // 意见反馈存储只在这里构造一次：3111 与 4182 两个管理路由实例共用同一份记录与图片。
      feedback: createFeedbackStore(baseDir, bot.mode),
      accessPolicy,
      pushDispatch: (text, recipient, actor, recheck) => bot.messenger.push(text, recipient, actor, "immediate", recheck),
      messagePush: new MessagePushService({
        baseDir,
        mode: ports.connectGateway ? "gateway" : "outbox",
        messenger: bot.messenger,
        directory,
      }),
      messagePushDirectoryLogin: directoryLogin,
      agentBackend: bot.deps.agent.agent.backend,
      overviewRuntime: {
        gateway: () => ({
          enabled: ports.connectGateway,
          connected: gateway.connected,
          authenticated: gateway.authenticated,
        }),
        agent: () => {
          const agent = bot.deps.agent.agent
          const reason = "reason" in agent && typeof agent.reason === "string" ? agent.reason : undefined
          return { backend: agent.backend, ...(reason ? { reason } : {}) }
        },
      },
    },
    callback: { disabled: true },
  })

  const shutdown = async () => {
    log("进程", "正在退出（不影响现网 Python Bot）")
    bot.close()
    gateway.close()
    await servers.close()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
