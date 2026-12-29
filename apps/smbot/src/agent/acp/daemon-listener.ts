/**
 * Daemon 接入监听的启动与关闭：独立端口、独立服务器，与后台 / 回调端口互不影响。
 * 启动失败（端口被占用、证书生成失败）只让 Daemon 功能不可用，由调用方降级，不影响平台其余部分。
 * 证书到期前用同一把密钥自动续期并热替换，Daemon 固定的公钥指纹不变，续期不需要重新配对。
 */
import { DAEMON_POLL_PATH } from "./poll-protocol.js"
import { DAEMON_UPDATE_PATH } from "./daemon-protocol.js"
import http from "node:http"
import https from "node:https"
import os from "node:os"
import type { Server } from "node:http"
import type { Server as TlsServer } from "node:tls"
import type { DaemonListen } from "../../config/daemon.js"
import { log } from "../../logger.js"
import { DAEMON_WS_PATH } from "./daemon-protocol.js"
import { AcpDaemonService, type AcpDaemonServiceOptions } from "./daemon-service.js"
import {
  applyTlsMaterial, DAEMON_TLS_RENEW_CHECK_MS, loadOrCreateDaemonTls, renewDaemonTls, tlsRenewalDue, tlsServerOptions,
  type DaemonTlsMaterial, type DaemonTlsOptions,
} from "./daemon-tls.js"

export interface DaemonListenerOptions extends Omit<AcpDaemonServiceOptions, "listen" | "tls"> {
  listen: DaemonListen
  /** 测试注入：直接提供证书材料，跳过签发与落盘（注入的材料不续期）。 */
  tls?: DaemonTlsMaterial | null
  /** 测试注入：签发/续期参数（密钥生成、有效期、续期窗口）。 */
  tlsOptions?: DaemonTlsOptions
  /** 测试注入：自动续期的检查间隔。 */
  renewCheckMs?: number
}

/** 证书签给的两个名字：安装命令里的公开主机名，以及本机计算机名（管理员日后把公开主机名改成短名时不必换证书）。 */
export function certificateNames(publicUrl: string): string[] {
  const names = [new URL(publicUrl).hostname]
  try {
    names.push(os.hostname())
  } catch {
    /* 取不到计算机名时只签公开主机名 */
  }
  // 主机名不区分大小写：Windows 的计算机名通常是大写，而 URL 会把主机名小写化，
  // 按原样去重会得到同一台电脑的两条 SAN 记录。
  // 非 ASCII 的名字签不进证书（SAN 是 IA5String）：丢掉它，只给其余名字签发。
  const seen = new Set<string>()
  return names.filter((name) => {
    const key = name.toLowerCase()
    if (name.length === 0 || name.length > 253 || /[^\x20-\x7e]/.test(name) || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export async function startDaemonListener(options: DaemonListenerOptions): Promise<{ service: AcpDaemonService; close(): Promise<void> }> {
  const { listen } = options
  const injected = options.tls ?? null
  const tlsOptions: DaemonTlsOptions = { ...options.tlsOptions, protector: options.protector, now: options.now }
  let tls: DaemonTlsMaterial | null = null
  if (listen.secure) {
    tls = injected ?? await loadOrCreateDaemonTls(options.registry.configDir, certificateNames(listen.publicUrl), tlsOptions)
    if (injected === null) log("Daemon", `接入证书有效期至 ${tls.notAfter}，到期前自动续期`)
  }
  // 独立监听与同域代理使用相同的通道和升级处理。
  const server: Server = tls
    ? https.createServer(tlsServerOptions(tls))
    : http.createServer()
  server.on("request", (req, res) => {
    if (req.url === DAEMON_POLL_PATH && req.method === "POST") return void service.httpPoll(req, res, true)
    if (req.url === DAEMON_UPDATE_PATH && req.method === "POST") return service.httpUpdate(req, res, true)
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("Not Found")
  })
  const service = new AcpDaemonService({ ...options, listen, tls: tls ? { fingerprint: tls.fingerprint, notAfter: tls.notAfter } : null })
  const hub = service.hub
  if (hub === null) throw new Error("Daemon 接入服务未启用")
  hub.attach(server)
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => reject(error)
      server.once("error", onError)
      server.listen(listen.port, listen.host, () => {
        server.off("error", onError)
        resolve()
      })
    })
  } catch (error) {
    await hub.close().catch(() => undefined)
    server.close()
    throw error
  }

  // 真实材料才需要续期：注入的材料属于测试夹具，不落盘也不改。
  let timer: NodeJS.Timeout | null = null
  let renewing = false
  const renewIfDue = async (): Promise<void> => {
    // 同一时刻只允许一个续期：检查间隔很短或写盘慢时不能并发重签。
    if (renewing || tls === null || !tlsRenewalDue(tls, certificateNames(listen.publicUrl), options.now?.() ?? new Date())) return
    renewing = true
    try {
      const renewed = await renewDaemonTls(options.registry.configDir, certificateNames(listen.publicUrl), tlsOptions)
      const applied = applyTlsMaterial(server as unknown as TlsServer, renewed)
      tls = renewed
      log("Daemon", applied
        ? `接入证书已续期，有效期至 ${renewed.notAfter}（公钥指纹不变，无需重新配对）`
        : `接入证书已续期并落盘，有效期至 ${renewed.notAfter}；当前进程无法热加载，重启后生效`)
    } catch (error) {
      // 续期失败不影响监听：继续用现有证书，下一次检查再试。
      log("Daemon", `接入证书续期失败，继续使用现有证书：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      renewing = false
    }
  }
  if (tls !== null && injected === null) {
    timer = setInterval(() => { void renewIfDue() }, options.renewCheckMs ?? DAEMON_TLS_RENEW_CHECK_MS)
    timer.unref()
  }

  log("Daemon", `接入监听 ${listen.publicUrl}${DAEMON_WS_PATH}（绑定 ${listen.host}:${listen.port}，${tls ? "TLS" : "明文回环，仅供自测"}）`)
  return {
    service,
    async close() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      // 先让 Daemon 收到 SERVER_SHUTDOWN（可以重连），再关监听。
      await hub.close()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
