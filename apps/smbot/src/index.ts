/**
 * 服务经理Bot TypeScript 入口。
 * 开发期默认监听 4181 / 4182 / 3111，绝不抢占现网 4080/4081/4082，也不连接现网网关。
 */
import path from "node:path"
import { ConfigLoader } from "./config/loader.js"
import { allowProductionPorts, resolvePorts } from "./config/ports.js"
import { GatewayClient } from "./gateway/client.js"
import { startServers } from "./http/server.js"
import { loadOrCreateToken } from "./admin/token.js"
import { CONFIG_DIR_NAME, projectRoot } from "./paths.js"
import { log, nowText } from "./logger.js"
import { GatewayTransport, OutboxTransport, type Transport } from "./chat/sender.js"
import { parseWsMessage } from "./chat/messaging.js"
import { gatewayDownloader } from "./chat/download.js"
import { existsSync } from "node:fs"
import { runtimeDataPath, dataMode } from "./paths.js"
import { assembleBot } from "./bot/assemble.js"
import { readSecret } from "./agent/factory.js"
import { resolvePiAgentDir } from "./agent/pi/models.js"
import { MODEL_SYNC_INTERVAL_MS, startModelSync } from "./agent/pi/model-sync.js"
import type { TaskRunner } from "./features/scheduler.js"

async function main(): Promise<void> {
  const baseDir = process.env.SMBOT_BASE_DIR?.trim() || projectRoot()
  const ports = resolvePorts(process.env)
  const loader = new ConfigLoader(baseDir)
  try { loader.load() } catch (e) { log("配置", `加载警告: ${e}`) }

  // 平台模型配置是唯一事实源：启动即预置空配置并同步到 Pi，之后每 5s 单向幂等同步（Pi 侧手工改动会被覆盖回来）。
  const modelSync = startModelSync({
    baseDir,
    agentDir: () => resolvePiAgentDir(baseDir, loader.current as Record<string, unknown>, process.env),
    intervalMs: MODEL_SYNC_INTERVAL_MS,
    log: (m) => log("模型同步", m),
  })

  const token = loadOrCreateToken(path.join(baseDir, CONFIG_DIR_NAME))
  const display = String(loader.get("bot_display_name", "服务经理Bot"))
  const adminAcct = () => String(loader.get("admin_acct", "h00914276"))

  console.log("============================================================")
  console.log(`  服务经理Bot  (TypeScript)  ${nowText()}`)
  console.log(`  作者：胡溢洋 / h00914276`)
  console.log(`  显示名：${display}`)
  console.log(`  仓库根：${baseDir}`)
  console.log(`  回调：http://${ports.host}:${ports.callback}`)
  console.log(`  管理：http://${ports.host}:${ports.admin}/api/admin/health`)
  console.log(`  后台：http://${ports.host}:${ports.ui}/`)
  console.log(ports.connectGateway ? `  网关：${ports.wsUrl}` : `  现网 Python Bot（4080/4081/4082）保持不动`)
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
  const pending = bot.resume.collect()
  if (pending.length) log("MR检视", `发现 ${pending.length} 条中断检视（开发期不自动对外续跑；需网关已认证且 SMBOT_RESUME=1）`)
  if (gateway.authenticated && process.env.SMBOT_RESUME === "1") {
    log("MR检视", "已具备续跑条件，但当前实现仍不向现网群自动推送，请显式切换后再开启")
  }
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

  let scheduler: TaskRunner | null = null
  if (process.env.SMBOT_SCHEDULER === "1") {
    scheduler = bot.makeScheduler()
    scheduler.start()
    log("调度", `已启用（数据模式=${bot.mode}；共享模式加载系统 tasks.json + 用户任务表；发送=${transport.name}）`)
  } else log("调度", "未启用（设置 SMBOT_SCHEDULER=1 开启）")

  const webDir = [
    path.join(baseDir, "dist", "web"),
    path.join(baseDir, "apps", "web", "dist"),
  ].find((p) => p)

  const servers = await startServers({
    ports,
    webDir: webDir && (await import("node:fs")).existsSync(webDir) ? webDir : undefined,
    admin: {
      baseDir,
      loader,
      token,
      ports,
      startedAt: new Date(),
      env: process.env,
      agentBackend: bot.deps.agent.agent.backend,
    },
    callback: {
      adminAcct,
      async sendText(account, text) {
        if (!(await bot.messenger.sendText(text, account))) throw new Error("发送失败")
      },
    },
  })

  const shutdown = async () => {
    log("进程", "正在退出（不影响现网 Python Bot）")
    scheduler?.stop()
    modelSync.stop()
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
