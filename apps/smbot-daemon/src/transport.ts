/**
 * 与平台的连接：地址校验、公钥固定、WebSocket 建立、重连退避。
 *
 * 经 HTTPS 代理时，只在显式指定公网模式下按标准 CA 链和主机名验证，禁止降级。
 * 直连固定的是平台证书的公钥（SubjectPublicKeyInfo 的 SHA-256），不是整张证书：平台在证书到期前会用
 * 同一把密钥续期，证书本身会变而公钥不变，只有固定公钥才不会被续期打断。
 * 连接分两步，任何一步都不把配对码/令牌发出去：
 *   1. 探测 socket（`rejectUnauthorized:false`）只完成握手并读取对端证书，比对公钥指纹与 pin；
 *      不符立刻中止——此时还没有发送任何应用数据。
 *   2. 指纹相符后，用**本次探测到的那张证书**作为唯一 CA，`rejectUnauthorized:true` 建立真正的 WSS。
 *      信任锚必须是这次连接前刚读到的证书：配对时存下的 PEM 在续期后已经过期，不能再用。
 * 主机名与证书 SAN 的校验交给 `checkServerIdentity`：平台是自签证书，名字对不上是常态，
 * 身份完全由固定公钥保证。
 */
import { createHash, X509Certificate } from "node:crypto"
import { isIP } from "node:net"
import tls from "node:tls"
import WebSocket from "ws"
import { DAEMON_MAX_FRAME_BYTES, DAEMON_WS_PATH } from "../../smbot/src/agent/acp/daemon-protocol.js"

/** 配置中的显式信任模式。缺失或无效的指纹不能自动切换为公网模式。 */
export const PUBLIC_TLS = "web-pki"
export const DEFAULT_TLS_PROBE_TIMEOUT_MS = 10_000

export type TransportErrorCode =
  | "server_url_invalid"
  | "server_scheme_insecure"
  | "pin_invalid"
  | "tls_probe_failed"
  | "certificate_mismatch"

export class TransportError extends Error {
  readonly code: TransportErrorCode
  constructor(code: TransportErrorCode, message: string) {
    super(message)
    this.name = "TransportError"
    this.code = code
  }
}

export interface ServerEndpoint {
  /** 规范化后的服务器地址（只有协议、主机、端口，不带路径）。 */
  url: string
  /** 实际连接的 WebSocket 地址，含 `DAEMON_WS_PATH`。 */
  wsUrl: string
  host: string
  port: number
  secure: boolean
  loopback: boolean
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (LOOPBACK_HOSTS.has(host)) return true
  return isIP(host) === 4 && host.startsWith("127.")
}

/**
 * 非回环地址只允许 `wss://`：`ws://` 会把配对码与节点令牌明文发到网络上。
 * 回环地址允许 `ws://`，因为流量不出本机，测试也就用它。
 */
export function parseServerAddress(value: string): ServerEndpoint {
  const text = typeof value === "string" ? value.trim() : ""
  if (text === "") throw new TransportError("server_url_invalid", "服务器地址不能为空")
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new TransportError("server_url_invalid", "服务器地址格式无效，应为 wss://主机:端口")
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new TransportError("server_url_invalid", "服务器地址只支持 wss:// 或回环地址的 ws://")
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (url.username || url.password) throw new TransportError("server_url_invalid", "服务器地址不能带凭据")
  if (host === "") throw new TransportError("server_url_invalid", "服务器地址缺少主机名")
  const loopback = isLoopbackHost(host)
  const secure = url.protocol === "wss:"
  if (!secure && !loopback) {
    throw new TransportError("server_scheme_insecure", "非本机地址必须使用 wss://（加密连接），请检查安装命令里的服务器地址")
  }
  if (url.pathname !== "" && url.pathname !== "/") {
    throw new TransportError("server_url_invalid", "服务器地址不要带路径，只填协议、主机与端口")
  }
  if (url.search !== "" || url.hash !== "") {
    throw new TransportError("server_url_invalid", "服务器地址不要带查询串或片段")
  }
  const port = url.port === "" ? (secure ? 443 : 80) : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TransportError("server_url_invalid", "服务器端口无效")
  }
  const hostForUrl = isIP(host) === 6 ? `[${host}]` : host
  const normalized = `${url.protocol}//${hostForUrl}${url.port === "" ? "" : `:${url.port}`}`
  const wsUrl = new URL(DAEMON_WS_PATH, `${url.protocol}//${hostForUrl}${url.port === "" ? "" : `:${url.port}`}`).toString()
  return { url: normalized, wsUrl, host, port, secure, loopback }
}

/** pin 允许带冒号分段（与 openssl 输出一致），入库统一成小写 hex。 */
export function normalizePin(pin: string): string {
  const hex = typeof pin === "string" ? pin.replace(/[:\s]/g, "").toLowerCase() : ""
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new TransportError("pin_invalid", "--pin 必须是平台公钥指纹（64 位十六进制），请从后台的安装命令原样复制")
  }
  return hex
}

/** 与平台约定的固定对象：证书公钥（SubjectPublicKeyInfo DER）的 SHA-256，小写 hex。证书续期后不变。 */
export function publicKeyFingerprint(cert: string | Buffer): string {
  // `X509Certificate.publicKey` 已经是公钥 KeyObject；`createPublicKey` 只接受私钥，会对它抛类型错误。
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })
  return createHash("sha256").update(spki).digest("hex")
}

export function derToPem(der: Buffer): string {
  const base64 = der.toString("base64")
  const lines: string[] = []
  for (let index = 0; index < base64.length; index += 64) lines.push(base64.slice(index, index + 64))
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`
}

export interface ProbeResult {
  der: Buffer
  /** 对端证书的公钥指纹，与安装命令里的 pin 比对。 */
  publicKeyFingerprint: string
}

/**
 * 只做握手取证书，不发任何应用数据。返回前已经销毁 socket，
 * 因此调用方在比对失败时无需担心「升级请求泄露配对码」。
 */
export function probeCertificate(endpoint: ServerEndpoint, timeoutMs = DEFAULT_TLS_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    if (!endpoint.secure) {
      reject(new TransportError("tls_probe_failed", "非加密地址没有可固定的证书"))
      return
    }
    let settled = false
    const socket = tls.connect({
      host: endpoint.host,
      port: endpoint.port,
      servername: isIP(endpoint.host) === 0 ? endpoint.host : undefined,
      rejectUnauthorized: false,
      timeout: timeoutMs,
    })
    const fail = (error: TransportError): void => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error)
    }
    socket.once("secureConnect", () => {
      if (settled) return
      settled = true
      const certificate = socket.getPeerCertificate()
      const der = certificate?.raw
      socket.destroy()
      if (!der || der.length === 0) {
        reject(new TransportError("tls_probe_failed", "平台没有提供证书，无法固定公钥指纹"))
        return
      }
      resolve({ der, publicKeyFingerprint: publicKeyFingerprint(der) })
    })
    socket.once("timeout", () => fail(new TransportError("tls_probe_failed", "连接平台超时，请检查服务器地址与网络")))
    socket.once("error", (error: Error) => fail(new TransportError("tls_probe_failed", `TLS 握手失败：${error.message}`)))
  })
}

/** 探测 + 比对公钥指纹。返回本次探测到的证书 PEM，只能给这次连接当唯一 CA。 */
export async function probePinnedCertificate(endpoint: ServerEndpoint, pin: string, timeoutMs?: number): Promise<string> {
  const expected = normalizePin(pin)
  const probed = await probeCertificate(endpoint, timeoutMs)
  if (probed.publicKeyFingerprint !== expected) {
    throw new TransportError(
      "certificate_mismatch",
      "平台公钥与安装命令里的 --pin 不一致，已中止连接。请核对访问地址；如平台重装或密钥丢失，请重新配对",
    )
  }
  return derToPem(probed.der)
}

export interface OpenSocketOptions {
  /** 升级请求头；配对码与令牌只出现在这里。 */
  headers: Record<string, string>
  /** 本次连接前刚探测到、且公钥与 pin 相符的证书 PEM；`ws://` 回环测试时传空串。 */
  publicTls?: boolean
  pinnedCertPem: string
  handshakeTimeoutMs?: number
  maxPayload?: number
}

/**
 * `ws` 的类型把 `checkServerIdentity` 声明成返回 boolean，但 Node 的约定是「返回 Error 表示失败，
 * 返回 undefined 表示通过」。平台是自签证书、主机名对不上是常态，身份完全由固定公钥保证，
 * 所以这里恒返回 undefined（truthy 会被当成校验失败，不能用 true）。
 */
const acceptAnyIdentity = (() => undefined) as unknown as (...args: unknown[]) => boolean

export function openSocket(endpoint: ServerEndpoint, options: OpenSocketOptions): WebSocket {
  const base: WebSocket.ClientOptions = {
    headers: options.headers,
    handshakeTimeout: options.handshakeTimeoutMs ?? 15_000,
    maxPayload: options.maxPayload ?? DAEMON_MAX_FRAME_BYTES,
    perMessageDeflate: false,
  }
  if (options.publicTls) {
    if (!endpoint.secure || options.pinnedCertPem) throw new TransportError("pin_invalid", "公网模式只支持使用域名证书的 WSS")
    return new WebSocket(endpoint.wsUrl, {
      ...base, rejectUnauthorized: true, minVersion: "TLSv1.2", followRedirects: false,
    })
  }
  if (endpoint.secure) {
    if (options.pinnedCertPem === "") throw new TransportError("tls_probe_failed", "缺少本次探测到的平台证书，无法建立加密连接")
    return new WebSocket(endpoint.wsUrl, {
      ...base,
      ca: [options.pinnedCertPem],
      rejectUnauthorized: true,
      checkServerIdentity: acceptAnyIdentity,
    })
  }
  return new WebSocket(endpoint.wsUrl, base)
}

export interface BackoffOptions {
  initialDelayMs?: number
  maxDelayMs?: number
  /** 抖动比例（0~1）：实际等待时间落在 `[delay*(1-jitter), delay]`。 */
  jitter?: number
  random?: () => number
}

/** 指数退避：1s 起步、30s 封顶、带抖动，避免平台重启时所有节点同时冲上来。 */
export function nextReconnectDelay(attempt: number, options: BackoffOptions = {}): number {
  const initial = options.initialDelayMs ?? 1000
  const max = options.maxDelayMs ?? 30_000
  const jitter = Math.min(Math.max(options.jitter ?? 0.2, 0), 1)
  const random = options.random ?? Math.random
  const exponent = Math.max(0, Math.floor(attempt))
  const base = Math.min(max, initial * 2 ** Math.min(exponent, 30))
  const jittered = base * (1 - random() * jitter)
  return Math.max(0, Math.min(max, Math.round(jittered)))
}
