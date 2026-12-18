/**
 * Daemon 接入监听的 TLS 行为：固定证书夹具的回环监听、wss 配对、普通 HTTP 404，
 * 以及用真实材料跑完整的自动续期 + 热替换（每个新连接都拿到新证书，公钥指纹不变）。
 * 全部只连 127.0.0.1 的空闲端口，临时目录由本文件创建并清理。
 */
import { generateKeyPairSync, X509Certificate } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { connect } from "node:tls"
import { fileURLToPath } from "node:url"
import { WebSocket } from "ws"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { certificateNames } from "../src/agent/acp/daemon-listener.js"
import {
  loadDaemonTls, loadOrCreateDaemonTls, publicKeyFingerprint, tlsServerOptions, type DaemonTlsMaterial,
} from "../src/agent/acp/daemon-tls.js"
import { startDaemonHarness, plainProtector, type DaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon } from "./fixtures/fake-daemon.js"

const FIXTURES = path.dirname(fileURLToPath(import.meta.url))
const TLS_DIR = path.join(FIXTURES, "fixtures", "tls")
const CERT_PEM = readFileSync(path.join(TLS_DIR, "server-cert.pem"), "utf8")
const KEY_PEM = readFileSync(path.join(TLS_DIR, "server-key.pem"), "utf8")
const CERT = new X509Certificate(CERT_PEM)
const FINGERPRINT = publicKeyFingerprint(CERT_PEM)

/** 固定夹具证书材料：证书与私钥是一对，指纹按公钥算。 */
function fixtureMaterial(): DaemonTlsMaterial {
  return {
    key: KEY_PEM, cert: CERT_PEM, fingerprint: FINGERPRINT,
    notAfter: new Date(CERT.validTo).toISOString(), names: [],
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function getUrl(url: string, ca?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const client = target.protocol === "https:" ? https : http
    const request = client.get({ host: target.hostname, port: target.port, path: target.pathname, ca, agent: false }, (response) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => { body += chunk })
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }))
    })
    request.on("error", reject)
  })
}

/** 期望连接在握手阶段失败：返回错误；若意外连上则失败。 */
function connectRejects(url: string): Promise<Error> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: 5_000, perMessageDeflate: false })
    let settled = false
    ws.on("error", (error) => {
      if (settled) return
      settled = true
      resolve(error)
    })
    ws.on("open", () => {
      if (settled) return
      settled = true
      ws.terminate()
      reject(new Error("握手意外成功"))
    })
  })
}

describe("固定证书夹具的 TLS 监听", () => {
  let dir: string
  let h: DaemonHarness
  let daemon: FakeDaemon | null = null

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-tls-listen-"))
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config"), secure: true, tls: fixtureMaterial() })
  })

  afterAll(async () => {
    daemon?.close()
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("配对视图的 pin 等于公钥指纹，安装命令带 --pin；FakeDaemon 信任证书后可完成配对", { timeout: 30_000 }, async () => {
    expect(h.url.startsWith("wss://")).toBe(true)
    expect(h.service.info().serverUrl).toBe(`wss://127.0.0.1:${h.port}`)
    // 证书到期对用户与管理员不可见：页面不再有到期天数。
    expect(h.service.info()).not.toHaveProperty("tlsDaysLeft")
    const pairing = h.service.createPairing(1, { name: "TLS 电脑" })
    expect(pairing.pin).toBe(FINGERPRINT)
    expect(pairing.installCommand).toContain(`--pin '${FINGERPRINT}'`)
    expect(pairing.installCommand).toContain(`--server 'wss://127.0.0.1:${h.port}'`)

    daemon = await FakeDaemon.connect({
      url: h.url, pairCode: pairing.pairingCode, computerName: "TLS-PC", tls: { ca: CERT_PEM },
    })
    await daemon.waitFor((frame) => frame.t === "welcome")
    expect(daemon.welcome?.nodeId).toBe(h.service.nodes.byHost(pairing.hostId)?.nodeId)
    expect(h.service.nodeViews([{ id: pairing.hostId, ownerId: 1, name: "TLS 电脑", kind: "daemon", os: "windows" }])[pairing.hostId])
      .toMatchObject({ state: "online", computerName: "TLS-PC" })
  })

  it("不信任自签证书的客户端握手失败；明文 ws:// 连 TLS 端口同样失败", { timeout: 30_000 }, async () => {
    const pairing = h.service.createPairing(1, { name: "不信任证书" })
    await expect(FakeDaemon.connect({ url: h.url, pairCode: pairing.pairingCode })).rejects.toThrow()
    const unauthorized = h.service.pairingStatus(pairing.pairingCode)
    // 握手失败发生在 HTTP 升级之前，配对码不会被占用。
    expect(unauthorized.state).toBe("pending")

    const error = await connectRejects(`ws://127.0.0.1:${h.port}/api/daemon/ws`)
    expect(error.message.length).toBeGreaterThan(0)
  })

  it("TLS 端口上的普通 HTTPS GET 一律 404，明文 HTTP 请求无法完成", { timeout: 30_000 }, async () => {
    expect(await getUrl(`https://127.0.0.1:${h.port}/`, CERT_PEM)).toEqual({ status: 404, body: "Not Found" })
    expect(await getUrl(`https://127.0.0.1:${h.port}/api/daemon/ws`, CERT_PEM)).toEqual({ status: 404, body: "Not Found" })
    await expect(getUrl(`http://127.0.0.1:${h.port}/`)).rejects.toThrow()
  })
})

describe("明文回环监听的普通 HTTP 请求", () => {
  let dir: string
  let h: DaemonHarness

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-plain-listen-"))
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })

  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("GET / 与 GET /api/daemon/ws 都返回 404，不暴露任何页面", async () => {
    expect(await getUrl(`http://127.0.0.1:${h.port}/`)).toEqual({ status: 404, body: "Not Found" })
    expect(await getUrl(`http://127.0.0.1:${h.port}/api/daemon/ws`)).toEqual({ status: 404, body: "Not Found" })
    expect(h.url.startsWith("ws://")).toBe(true)
    expect(h.service.info().serverUrl).toBe(`ws://127.0.0.1:${h.port}`)
  })
})

describe("真实材料的自动续期与热替换", () => {
  let dir: string
  let h: DaemonHarness
  // 密钥只生成一次：2048 位 RSA 生成较慢，续期本身只复用记录里的私钥。
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 })

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-tls-renew-"))
    h = await startDaemonHarness({
      configDir: path.join(dir, "eabot_config"),
      secure: true,
      tlsOptions: {
        validityDays: 1,
        renewBeforeDays: 30,
        generateKeyPair: async () => ({
          privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          publicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
        }),
      },
      renewCheckMs: 200,
    })
  })

  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function current(): DaemonTlsMaterial {
    const material = loadDaemonTls(h.registry.configDir, { protector: plainProtector })
    if (material === null) throw new Error("接入证书记录不存在")
    return material
  }

  interface Peer { serial: string; fingerprint: string }

  /** 真实 TLS 握手：rejectUnauthorized 保持 true，主机名校验按 127.0.0.1 照常进行。 */
  function handshake(material: DaemonTlsMaterial): Promise<Peer> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: h.port, ca: [material.cert], rejectUnauthorized: true })
      socket.once("secureConnect", () => {
        const cert = socket.getPeerCertificate()
        if (!cert.raw) {
          socket.destroy()
          reject(new Error("没有拿到对端证书"))
          return
        }
        socket.end()
        resolve({ serial: cert.serialNumber, fingerprint: publicKeyFingerprint(cert.raw) })
      })
      socket.once("error", reject)
    })
  }

  it("续期后新连接拿到新证书，公钥指纹与配对视图的 pin 不变", { timeout: 60_000 }, async () => {
    const initial = current()
    const first = await handshake(initial)
    expect(first.serial).toBe(new X509Certificate(initial.cert).serialNumber)
    expect(first.fingerprint).toBe(initial.fingerprint)
    const pinBefore = h.service.createPairing(1, { name: "热替换 A" }).pin
    expect(pinBefore).toBe(first.fingerprint)

    // 每次检查都在续期窗口内：等到落盘证书变化，再用新证书做一次真实握手。
    const deadline = Date.now() + 30_000
    let second: Peer | null = null
    let lastError: Error | null = null
    while (Date.now() < deadline && second === null) {
      const material = current()
      if (material.cert !== initial.cert) {
        try {
          // 文件先落盘、紧接着热替换：握手失败说明旧上下文还在用，下一轮再试。
          const peer = await handshake(material)
          if (peer.serial !== first.serial) second = peer
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
        }
      }
      if (second === null) await sleep(20)
    }
    if (second === null) throw new Error(`续期后没有完成新的 TLS 握手${lastError === null ? "" : `：${lastError.message}`}`)

    // 新连接真的用上了新证书：序列号变了、有效期后移，但公钥指纹与 pin 不变。
    expect(second.serial).not.toBe(first.serial)
    expect(second.fingerprint).toBe(first.fingerprint)
    const renewed = current()
    expect(renewed.fingerprint).toBe(pinBefore)
    expect(new Date(new X509Certificate(renewed.cert).validTo).getTime())
      .toBeGreaterThanOrEqual(new Date(initial.notAfter).getTime())
    expect(h.service.createPairing(1, { name: "热替换 B" }).pin).toBe(pinBefore)
    // 证书覆盖的仍是当前公开主机名与本机计算机名。
    const cert = new X509Certificate(renewed.cert)
    expect(cert.subjectAltName).toContain("IP Address:127.0.0.1")
    expect(certificateNames(`wss://127.0.0.1:${h.port}`)).toContain("127.0.0.1")
  })
})

describe("真实签发路径", () => {
  let dir = ""

  beforeAll(() => { dir = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-tls-issue-")) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  it("不注入密钥生成时真实生成 RSA 2048、签发并完成 https 握手", { timeout: 60_000 }, async () => {
    // 证书全部由 Node 原生代码签发：不写任何 Windows 证书存储，也不调用 PowerShell/.NET。
    const material = await loadOrCreateDaemonTls(dir, ["127.0.0.1"], { protector: plainProtector })
    expect(material.key.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true)
    expect(material.fingerprint).toBe(publicKeyFingerprint(material.cert))
    expect(new X509Certificate(material.cert).publicKey.asymmetricKeyType).toBe("rsa")

    const server = https.createServer(tlsServerOptions(material), (_req, res) => { res.writeHead(200); res.end("ok") })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => resolve())
    })
    try {
      const port = (server.address() as AddressInfo).port
      const body = await new Promise<string>((resolve, reject) => {
        const request = https.get({ host: "127.0.0.1", port, ca: [material.cert], agent: false }, (response) => {
          let text = ""
          response.setEncoding("utf8")
          response.on("data", (chunk: string) => { text += chunk })
          response.on("end", () => resolve(text))
        })
        request.on("error", reject)
      })
      expect(body).toBe("ok")
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
