import path from "node:path"
import type { ListenPorts } from "./ports.js"

/**
 * Daemon 接入监听的部署参数。
 * 默认不启动：只有显式配置 SMBOT_DAEMON_LISTEN_HOST 才监听，且必须绑定到明确的网卡地址（不允许 0.0.0.0 / ::）。
 * 非回环地址恒走 TLS（平台首次启动自动生成自签证书）；回环地址默认明文 ws://，只供本机自测。
 */
export interface DaemonListen {
  host: string
  port: number
  /** 写进安装命令的服务器地址（不含路径）。 */
  publicUrl: string
  secure: boolean
  /** Daemon 安装包目录：含 smbot-daemon.exe 与 release.json。 */
  releaseDir: string
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"])
const UNSPECIFIED = new Set(["0.0.0.0", "::", "*", "[::]"])
/**
 * 主机会原样写进安装命令（PowerShell 单引号字符串）、连接地址和接入证书的名字：
 * 只允许字母、数字与 . - _，IP 另有 :；引号、空白与任何 shell 符号一律拒绝。
 */
const HOST_ALLOWED = /^[a-z0-9._:-]+$/
export const DAEMON_DEFAULT_PORT = 443

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase().replace(/^\[|\]$/g, ""))
}

function isUnspecifiedHost(host: string): boolean {
  return UNSPECIFIED.has(host.trim().toLowerCase().replace(/^\[|\]$/g, ""))
}

export function resolveDaemonListen(
  env: NodeJS.Dict<string> = process.env,
  baseDir: string,
  ports?: Pick<ListenPorts, "callback" | "admin" | "ui">,
): DaemonListen | null {
  const raw = env.SMBOT_DAEMON_LISTEN_HOST?.trim() ?? ""
  if (raw === "") return null
  const host = raw.toLowerCase().replace(/^\[|\]$/g, "")
  if (UNSPECIFIED.has(host)) {
    throw new Error("SMBOT_DAEMON_LISTEN_HOST 不能是 0.0.0.0 或 ::：Daemon 接入监听必须绑定到明确的网卡地址")
  }
  if (host.length > 253 || !HOST_ALLOWED.test(host)) throw new Error("SMBOT_DAEMON_LISTEN_HOST 无效：请填写网卡 IP 或主机名")
  const parsed = Number(env.SMBOT_DAEMON_PORT)
  const port = env.SMBOT_DAEMON_PORT?.trim() && Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : DAEMON_DEFAULT_PORT
  if (ports && [ports.callback, ports.admin, ports.ui].includes(port)) {
    throw new Error(`SMBOT_DAEMON_PORT=${port} 与回调/管理/后台端口冲突，请换一个端口`)
  }
  const secure = isLoopbackHost(host) ? env.SMBOT_DAEMON_TLS === "1" || env.SMBOT_DAEMON_TLS === "true" : true
  const configured = env.SMBOT_DAEMON_PUBLIC_HOST?.trim() ?? ""
  const publicHost = configured === "" ? host : configured.toLowerCase().replace(/^\[|\]$/g, "")
  if (publicHost.length > 253 || !HOST_ALLOWED.test(publicHost)) throw new Error("SMBOT_DAEMON_PUBLIC_HOST 无效：请填写目标机能够访问的 IP 或主机名")
  // 公开主机可以是计算机名，也可以是 IP（目标机未必能解析平台的计算机名）：
  // Daemon 认平台靠安装命令里的证书指纹，不依赖名字解析，也不看证书里的 SAN。
  const shown = publicHost.includes(":") ? `[${publicHost}]` : publicHost
  const releaseRaw = env.SMBOT_DAEMON_RELEASE_DIR?.trim() ?? ""
  return {
    host,
    port,
    publicUrl: `${secure ? "wss" : "ws"}://${shown}:${port}`,
    secure,
    releaseDir: releaseRaw === "" ? path.join(baseDir, "apps", "smbot-daemon", "release") : path.resolve(releaseRaw),
  }
}

/**
 * 安装命令里下载安装包的地址：后台页面的访问来源（协议 + 主机 + 后台端口），不含路径。
 * 后台绑定 0.0.0.0 / :: 时用 Daemon 的公开主机名，保证目标机按安装命令能访问到；可用 SMBOT_DAEMON_DOWNLOAD_ORIGIN 覆盖。
 */
export function resolveDaemonDownloadOrigin(
  env: NodeJS.Dict<string> = process.env,
  ports: Pick<ListenPorts, "host" | "ui">,
  listen: DaemonListen,
): string {
  const invalid = () => new Error("SMBOT_DAEMON_DOWNLOAD_ORIGIN 无效：请填写形如 http://计算机名:3111 的地址，不含路径")
  const configured = env.SMBOT_DAEMON_DOWNLOAD_ORIGIN?.trim() ?? ""
  if (configured !== "") {
    let url: URL
    try {
      url = new URL(configured)
    } catch {
      throw invalid()
    }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.pathname !== "/" || url.search || url.hash || url.username) throw invalid()
    return url.origin
  }
  const host = isUnspecifiedHost(ports.host) ? new URL(listen.publicUrl).hostname.replace(/^\[|\]$/g, "") : ports.host
  return `http://${host.includes(":") ? `[${host}]` : host}:${ports.ui}`
}
