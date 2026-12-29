import { request as httpsRequest, type RequestOptions } from "node:https"
import { request as httpRequest } from "node:http"
import { HttpsProxyAgent } from "https-proxy-agent"
import { getProxyForUrl } from "proxy-from-env"
import { DAEMON_UPDATE_PATH } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { macProxyEnv, systemProxy } from "./mac-proxy.js"
import { PUBLIC_TLS, probePinnedCertificate, type ServerEndpoint } from "./transport.js"

export interface UpdateOrigin {
  endpoint: ServerEndpoint
  authorization: string
  pin: string
  version: string
}

// Preserve NO_PROXY (including port-qualified entries) when falling back
// to a system HTTP CONNECT proxy on a Mac without shell variables.
export function staticProxy(url: URL, env: NodeJS.ProcessEnv) {
  const bypass = env.no_proxy || env.NO_PROXY || ""
  for (const item of bypass.toLowerCase().split(/[\s,]+/)) {
    if (!item) continue
    const port = /:(\d+)$/.exec(item)?.[1]
    if (port && port !== (url.port || "443")) continue
    const name = port ? item.slice(0, -port.length - 1) : item
    const suffix = name.replace(/^\*/, "")
    if (
      name === "*" ||
      name === url.hostname ||
      ((name.startsWith("*") || name.startsWith(".")) && url.hostname.endsWith(suffix))
    )
      return ""
  }
  return env.HTTPS_PROXY || env.HTTP_PROXY || ""
}

export async function agentFor(url: URL) {
  let proxy = getProxyForUrl(url.href)
  if (
    !proxy &&
    !process.env.https_proxy &&
    !process.env.HTTPS_PROXY &&
    !process.env.all_proxy &&
    !process.env.ALL_PROXY
  ) {
    if (process.env.http_proxy || process.env.HTTP_PROXY) {
      // Select a CONNECT proxy only. The actual origin remains HTTPS.
      proxy = getProxyForUrl("http://" + url.hostname + ":" + (url.port || "443"))
    } else if (process.platform === "darwin") {
      proxy = staticProxy(url, macProxyEnv(process.env, await systemProxy()))
    }
  }
  if (!proxy) return undefined
  if (!/^https?:\/\//i.test(proxy)) throw Error("unsupported_proxy")
  return new HttpsProxyAgent(proxy)
}

export type UpdatePhase = "check" | "download" | "progress" | "install" | "complete" | "failed"

// All requests target the paired authority. No offer-supplied URLs, cookies,
// redirects or platform admin credentials. Only loopback fixtures may use HTTP.
export class HttpUpdate {
  private constructor(
    private readonly url: URL,
    private readonly options: RequestOptions,
    private readonly headers: Record<string, string>,
  ) {}

  static async connect(origin: UpdateOrigin, os: string) {
    const { endpoint, pin, authorization } = origin
    if (!/^Bearer [^\s]+$/.test(authorization) || (!endpoint.secure && !endpoint.loopback))
      throw Error("invalid_endpoint")
    const url = new URL(DAEMON_UPDATE_PATH, endpoint.url.replace(/^ws/, "http"))
    const headers = { authorization, "x-smbot-os": os, "x-smbot-version": origin.version, "content-length": "0" }
    if (!endpoint.secure) return new HttpUpdate(url, {}, headers)
    if (pin === PUBLIC_TLS) {
      const agent = endpoint.loopback ? undefined : await agentFor(url)
      return new HttpUpdate(url, { agent, rejectUnauthorized: true, minVersion: "TLSv1.2" }, headers)
    }
    // The independent listener uses the same self-signed leaf and SPKI pin as WSS.
    const ca = await probePinnedCertificate(endpoint, pin)
    const pinned: RequestOptions = {
      ca: [ca],
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
      agent: false,
    }
    return new HttpUpdate(url, pinned, headers)
  }

  async control(
    phase: Exclude<UpdatePhase, "download">,
    signal: AbortSignal,
    id?: string,
    received?: number,
    version?: string,
  ) {
    const bytes = await this.request(phase, signal, id, received, version)
    const data: unknown = JSON.parse(bytes.toString())
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("invalid_manifest")
    return data as Record<string, unknown>
  }

  download(id: string, size: number, signal: AbortSignal, progress: (bytes: number) => void) {
    return this.request("download", signal, id, undefined, undefined, size, progress)
  }

  private request(
    phase: UpdatePhase,
    signal: AbortSignal,
    id?: string,
    received?: number,
    version?: string,
    size?: number,
    progress?: (bytes: number) => void,
  ): Promise<Buffer> {
    const headers = {
      ...this.headers,
      "x-smbot-phase": phase,
      ...(id ? { "x-smbot-transfer": id } : {}),
      ...(version ? { "x-smbot-version": version } : {}),
      ...(received === undefined ? {} : { "x-smbot-received": String(received) }),
    }
    return new Promise((resolve, reject) => {
      const send = this.url.protocol === "https:" ? httpsRequest : httpRequest
      // Allow large Windows packages on a slow link. The idle timeout below
      // still interrupts a stalled connection regardless of package size.
      const budget = size ? Math.min(6 * 60 * 60_000, Math.max(15 * 60_000, Math.ceil(size / 16384) * 1000)) : 15_000
      const deadline = AbortSignal.timeout(budget)
      const req = send(
        this.url,
        { ...this.options, method: "POST", headers, signal: AbortSignal.any([signal, deadline]) },
        (res) => {
          clearTimeout(waitingForHeaders)
          const length = Number(res.headers["content-length"])
          if (res.statusCode !== 200 || (size !== undefined && length !== size)) {
            res.destroy()
            reject(Error("update_response"))
            return
          }
          let offset = 0
          const data = Buffer.allocUnsafe(size ?? 8192)
          res.on("data", (chunk: Buffer) => {
            if (offset + chunk.length > data.length) {
              res.destroy(Error("oversize"))
              return
            }
            chunk.copy(data, offset)
            offset += chunk.length
            progress?.(offset)
          })
          res.once("error", reject)
          res.once("end", () => {
            if (!res.complete || (size !== undefined && offset !== size)) reject(Error("incomplete"))
            else resolve(data.subarray(0, offset))
          })
        },
      )
      // Socket idle timers only start after the proxy CONNECT handshake.
      const waitingForHeaders = setTimeout(() => req.destroy(Error("update_timeout")), 45_000)
      req.once("error", (error) => {
        clearTimeout(waitingForHeaders)
        reject(error)
      })
      req.setTimeout(45_000, () => req.destroy(Error("update_timeout")))
      req.end()
    })
  }
}
