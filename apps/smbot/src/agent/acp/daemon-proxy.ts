import type { IncomingHttpHeaders } from "node:http"
import { isIP } from "node:net"

export interface DaemonProxy {
  peer: string
  host: string
  origin: string
}

/** 唯一可写入安装命令的公网来源是部署配置，不能从请求头推导。显式配置必须成对提供。 */
export function resolveDaemonProxy(env: NodeJS.Dict<string>): DaemonProxy | null {
  const dedicated = env.SMBOT_DAEMON_HTTPS_PROXY_IP !== undefined || env.SMBOT_DAEMON_HTTPS_PROXY_ORIGIN !== undefined
  const prefix = dedicated ? "SMBOT_DAEMON_HTTPS_PROXY_" : "SMBOT_WEKNORA_HTTPS_PROXY_"
  const peer = env[prefix + "IP"]?.trim().toLowerCase()
  const origin = env[prefix + "ORIGIN"]?.trim()
  if (!peer || !isIP(peer) || !origin) return null
  try {
    const url = new URL(origin)
    if (url.protocol !== "https:" || !/^[a-z0-9.-]+$/.test(url.hostname) ||
        (origin !== url.origin && origin !== url.origin + "/")) return null
    return { peer, host: url.host, origin: url.origin }
  } catch { return null }
}

/** 只信任固定代理最后写入的客户端地址。握手失败计数与下载限流共用这个边界。 */
export function daemonProxyClient(proxy: DaemonProxy | null | undefined, req: { socket: { remoteAddress?: string | undefined }; headers: IncomingHttpHeaders }): string | null {
  if (!proxy || req.socket.remoteAddress?.toLowerCase() !== proxy.peer ||
      req.headers.host?.toLowerCase() !== proxy.host || req.headers["x-forwarded-proto"] !== "https") return null
  const chain = req.headers["x-forwarded-for"]
  if (typeof chain !== "string") return null
  const client = chain.slice(chain.lastIndexOf(",") + 1).trim().toLowerCase()
  return isIP(client) ? client : null
}
