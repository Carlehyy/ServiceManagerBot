import { readFileSync } from "node:fs"
import { isIP } from "node:net"
import Fastify from "fastify"
import type { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { XIAOLUBAN_MCP_PATH } from "./contracts.js"
import { registerXiaolubanMcpRoutes } from "./mcp-routes.js"
import type { XiaolubanService } from "./service.js"

interface XiaolubanHttpsSettings {
  host: string
  port: number
  url: URL
  cert: Buffer
  key: Buffer
}

/** 独立监听默认关闭；要求显式填写单个接口、客户端地址和 TLS 材料，不沿用后台的监听选项。 */
export function readXiaolubanHttpsSettings(
  env: NodeJS.Dict<string>, reservedPorts: readonly number[],
): XiaolubanHttpsSettings | null {
  if (env.SMBOT_XIAOLUBAN_MCP_HTTPS !== "1") return null
  try {
    const host = env.SMBOT_XIAOLUBAN_MCP_BIND?.trim() ?? ""
    const portText = env.SMBOT_XIAOLUBAN_MCP_PORT?.trim() ?? ""
    const port = Number(portText)
    // 用 URL 的 IPv6 规范形式识别全零地址；不允许监听所有接口，也不接受可被 DNS 改写的绑定地址。
    const ipKind = isIP(host)
    const normalized = ipKind === 6 && !host.includes("%") ? new URL(`http://[${host}]/`).hostname : host
    if (!ipKind || host.includes("%") || normalized === "0.0.0.0" || normalized === "[::]" || normalized === "[::ffff:0:0]"
      || !/^\d{1,5}$/.test(portText) || port < 1 || port > 65_535 || reservedPorts.includes(port)) {
      throw new Error()
    }
    const raw = env.SMBOT_XIAOLUBAN_MCP_URL?.trim() ?? ""
    const url = new URL(raw)
    if (!raw.startsWith("https://") || url.username || url.password || url.pathname !== XIAOLUBAN_MCP_PATH
      || url.href !== `${url.origin}${XIAOLUBAN_MCP_PATH}` || Number(url.port || 443) !== port
      || ["0.0.0.0", "[::]", "[::ffff:0:0]"].includes(url.hostname) || url.hostname.includes("*")) {
      throw new Error()
    }
    const cert = readFileSync(env.SMBOT_XIAOLUBAN_MCP_CERT_FILE?.trim() ?? "")
    const key = readFileSync(env.SMBOT_XIAOLUBAN_MCP_KEY_FILE?.trim() ?? "")
    return { host, port, url, cert, key }
  } catch {
    // 不透出证书目录、错误输入或底层 TLS 报错。
    throw new Error("小鲁班 MCP 专用 HTTPS 配置无效")
  }
}

export function createXiaolubanHttpsApp(settings: XiaolubanHttpsSettings, service: XiaolubanService, limiter: McpRateLimiter) {
  const app = Fastify({
    logger: false,
    trustProxy: false,
    requestTimeout: 30_000,
    connectionTimeout: 45_000,
    https: { cert: settings.cert, key: settings.key, minVersion: "TLSv1.2" },
  })
  registerXiaolubanMcpRoutes(app, { service, limiter, publicUrl: settings.url })
  return app
}
