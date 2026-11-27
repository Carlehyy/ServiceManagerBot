/**
 * 服务经理Bot TypeScript 入口。
 * 开发期默认监听 4181 / 4182 / 3111，绝不抢占现网 4080/4081/4082，也不连接现网网关。
 */
import path from "node:path"
import { ConfigLoader } from "./config/loader.js"
import { resolvePorts } from "./config/ports.js"
import { GatewayClient } from "./gateway/client.js"
import { startServers } from "./http/server.js"
import { loadOrCreateToken } from "./admin/token.js"
import { CONFIG_DIR_NAME, projectRoot } from "./paths.js"
import { log, nowText } from "./logger.js"
import { MemoryAgentClient } from "./agent/client.js"
import { GroupContextBuffer } from "./chat/group-context.js"
import { SessionIdleTracker } from "./session/idle.js"

async function main(): Promise<void> {
  const baseDir = process.env.SMBOT_BASE_DIR?.trim() || projectRoot()
  const ports = resolvePorts(process.env)
  const loader = new ConfigLoader(baseDir)
  try { loader.load() } catch (e) { log("配置", `加载警告: ${e}`) }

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
  console.log(`  现网 Python Bot（4080/4081/4082）保持不动`)
  console.log("============================================================")

  const agent = new MemoryAgentClient()
  void agent
  const idle = new SessionIdleTracker()
  void idle
  const groupCtx = new GroupContextBuffer({
    baseDir,
    maxMessages: Number(loader.get("group_context_max_messages", 50)),
    ttlSec: Number(loader.get("group_context_ttl_sec", 4 * 3600)),
  })
  void groupCtx

  const gateway = new GatewayClient({
    url: ports.wsUrl,
    secret: "", // 密钥只从 secrets.json 在显式连接时读取，开发默认不连
    connect: ports.connectGateway,
  })
  await gateway.connect()

  const webDir = [
    path.join(baseDir, "dist", "web"),
    path.join(baseDir, "apps", "web", "dist"),
  ].find((p) => p)

  const servers = await startServers({
    ports,
    webDir: webDir && (await import("node:fs")).existsSync(webDir) ? webDir : undefined,
    admin: { baseDir, loader, token, ports },
    callback: {
      adminAcct,
      async sendText(account, text) {
        log("回调", `开发期未连接网关，丢弃发送 ${account} (${text.length} 字)`)
      },
    },
  })

  const shutdown = async () => {
    log("进程", "正在退出（不影响现网 Python Bot）")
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
