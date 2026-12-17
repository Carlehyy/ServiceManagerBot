/**
 * 小鲁班 MCP 专用 HTTPS 监听的合成 TLS 夹具（仅自动化测试使用，与任何真实证书无关）。
 *
 * 口径：
 * - 证书材料在测试进程内用本机 openssl 现场生成：一张合成测试 CA，加一张只含回环地址 SAN 的叶证书。
 *   材料不进入仓库，只放在本次运行独占的临时目录，用完即删。
 * - 客户端只信任这一张合成 CA：每次连接都显式开启证书校验（rejectUnauthorized: true），并且只把该 CA
 *   作为信任锚。开发机若设置了 NODE_TLS_REJECT_UNAUTHORIZED=0，Node 客户端会默认不校验证书；
 *   本夹具不读取也不修改该变量，而是在连接上显式强制校验，使「没有禁用 TLS」在测试里是被真正验证的。
 * - 不提供任何关闭校验的选项。
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { checkServerIdentity as verifyPeerCertificate } from "node:tls"
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"

export interface SyntheticTls {
  /** 合成测试 CA 的证书：客户端唯一信任的锚。 */
  ca: Buffer
  /** 专用监听使用的叶证书，由上面的合成 CA 签发，SAN 只有回环地址。 */
  cert: Buffer
  /** 叶证书对应的私钥。 */
  key: Buffer
  /** 删除本次生成的临时材料目录。 */
  dispose(): void
}

const CA_SUBJECT = "/CN=smbot-xiaoluban-synthetic-test-ca"
const LEAF_SUBJECT = "/CN=127.0.0.1"
/** 叶证书只允许用于回环地址的服务端，不能当作 CA 使用。 */
const LEAF_EXTENSIONS = [
  "subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost",
  "basicConstraints=CA:FALSE",
  "keyUsage=critical,digitalSignature",
  "extendedKeyUsage=serverAuth",
].join("\n") + "\n"

/** 优先用 PATH 上的 openssl；Windows 上再探测 Git for Windows 的常见安装位置。 */
function resolveOpenSsl(): string {
  const candidates = ["openssl"]
  const programFiles = process.env.ProgramFiles
  if (process.platform === "win32" && programFiles) {
    candidates.push(
      path.join(programFiles, "Git", "mingw64", "bin", "openssl.exe"),
      path.join(programFiles, "Git", "usr", "bin", "openssl.exe"),
    )
  }
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["version"], { stdio: "ignore", windowsHide: true })
      return candidate
    } catch {
      // 这个候选不可用，继续试下一个。
    }
  }
  throw new Error("合成 TLS 夹具需要本机 openssl 现场生成测试证书，未找到可执行文件")
}

/** 现场生成合成 CA 与回环叶证书；任何一步失败都清理临时目录并原样抛出。 */
export function createSyntheticTls(): SyntheticTls {
  const openssl = resolveOpenSsl()
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-xiaoluban-tls-"))
  const remove = () => rmSync(dir, { recursive: true, force: true })
  const run = (args: string[]) => {
    try {
      execFileSync(openssl, args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"], windowsHide: true })
    } catch (error) {
      const stderr = (error as { stderr?: Buffer }).stderr
      throw new Error(`合成 TLS 夹具生成证书失败：${stderr ? stderr.toString("utf8").trim() : String(error)}`)
    }
  }
  const read = (name: string) => readFileSync(path.join(dir, name))
  const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"]
  try {
    writeFileSync(path.join(dir, "leaf.ext"), LEAF_EXTENSIONS, "utf8")
    run(["req", "-x509", ...newKey, "-keyout", "ca.key", "-out", "ca.crt", "-days", "36500", "-subj", CA_SUBJECT,
      "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"])
    run(["req", ...newKey, "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", LEAF_SUBJECT])
    run(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial",
      "-out", "leaf.crt", "-days", "36500", "-extfile", "leaf.ext"])
    return {
      ca: read("ca.crt"),
      cert: read("leaf.crt"),
      key: read("leaf.key"),
      dispose: remove,
    }
  } catch (error) {
    remove()
    throw error
  }
}

interface StrictRequest {
  method?: string
  headers?: Record<string, string>
  body?: string
}

/**
 * 经严格校验的 TLS 发出一次请求。trust 省略时使用系统默认信任库（只用于反向验证）。
 * 返回原始响应；证书或主机名校验失败时以 rejected 加原因码返回，不抛出。
 */
function sendStrict(url: URL, trust: Buffer | undefined, init: StrictRequest): Promise<IncomingMessage | { rejected: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      agent: false,
      // 显式开启：不继承开发机可能设置的 NODE_TLS_REJECT_UNAUTHORIZED=0。
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      ...(trust ? { ca: trust } : {}),
      // Node 默认用 Host 头推算主机名校验对象；这里固定为真实连接的回环地址，校验本身保持开启。
      // 这样调用方伪造 Host 头时，才能单独验证服务端应用层对 Host 的判断。
      checkServerIdentity: (_host, certificate) => verifyPeerCertificate("127.0.0.1", certificate),
    }, resolve)
    req.on("error", (error) => {
      const code = (error as { code?: unknown }).code
      if (typeof code === "string" && /^(?:ERR_TLS|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|CERT_|HOSTNAME_MISMATCH)/.test(code)) {
        resolve({ rejected: code })
        return
      }
      reject(error)
    })
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

/** 把 Node 的原始响应转成 fetch 的 Response，供官方 SDK 客户端的传输层读取。 */
function toResponse(res: IncomingMessage): Response {
  const headers = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    if (typeof value === "string") headers.set(name, value)
    else if (Array.isArray(value)) headers.set(name, value.filter((item): item is string => typeof item === "string").join(", "))
  }
  const status = res.statusCode ?? 0
  const statusText = res.statusMessage ?? ""
  // 这些状态码按规范不带响应体。
  const bodyless = status === 204 || status === 205 || status === 304
  const body = bodyless ? null : (Readable.toWeb(res) as unknown as ReadableStream)
  return new Response(body, { status, statusText, headers })
}

/** 只信任给定 CA 的 fetch 实现，交给官方 SDK 客户端使用；证书与主机名校验全程开启。 */
export function strictTlsFetch(ca: Buffer): FetchLike {
  return async (input, init) => {
    const body = init?.body
    if (body !== undefined && body !== null && typeof body !== "string") {
      throw new TypeError("合成 TLS 夹具只支持字符串请求体")
    }
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value })
    const url = new URL(input instanceof URL ? input.href : String(input))
    const res = await sendStrict(url, ca, { method: init?.method, headers, body: body ?? undefined })
    if ("rejected" in res) throw new Error(`TLS 校验拒绝：${res.rejected}`)
    return toResponse(res)
  }
}

export type TlsProbe = { status: number; headers: IncomingMessage["headers"]; text: string } | { rejected: string }

/** 直连探测专用 HTTPS 监听：返回状态码与正文；证书校验不通过时返回 rejected 与原因码。 */
export async function probeTls(port: number, urlPath: string, trust: Buffer | undefined, init: StrictRequest = {}): Promise<TlsProbe> {
  const res = await sendStrict(new URL(`https://127.0.0.1:${port}${urlPath}`), trust, init)
  if ("rejected" in res) return res
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk as Buffer)
  return { status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }
}
