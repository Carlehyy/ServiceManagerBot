/**
 * 连接层：地址校验、公钥固定、重连退避。
 * 证书相关的断言全部打在本机回环的 `wss://` 自签服务上，证书是 `tests/fixtures/tls` 里明确标注
 * 「仅测试用」的长期夹具，不连任何外部地址。
 */
import { spawn } from "node:child_process"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { issueSelfSigned } from "../../smbot/src/agent/acp/daemon-tls.js"
import {
  derToPem,
  nextReconnectDelay,
  normalizePin,
  openSocket,
  parseServerAddress,
  probeCertificate,
  probePinnedCertificate,
  publicKeyFingerprint,
  TransportError,
  type ServerEndpoint,
} from "../src/transport.js"
import {
  startFakePlatform,
  startSwappingPlatform,
  TLS_CERT_PATH,
  TLS_IMPOSTOR_CERT_PATH,
  TLS_IMPOSTOR_KEY_PATH,
  TLS_KEY_PATH,
  TLS_RENEWED_CERT_PATH,
} from "./helpers/fake-platform.js"

const CERT_PEM = readFileSync(TLS_CERT_PATH, "utf8")
const KEY_PEM = readFileSync(TLS_KEY_PATH, "utf8")
/** 安装命令里的 --pin：平台公钥指纹，不是整张证书的。 */
const CERT_PIN = publicKeyFingerprint(CERT_PEM)
/** 旧语义（证书 DER 的 SHA-256）：改造后必须被拒绝。 */
const CERT_DER_SHA256 = createHash("sha256").update(new X509Certificate(CERT_PEM).raw).digest("hex")
/** 子进程夹具：在设了 NODE_TLS_REJECT_UNAUTHORIZED=0 的进程里做一次两步 TLS 连接，见文件头注释。 */
const TLS_ENV_CHILD = fileURLToPath(new URL("./fixtures/tls-env-child.ts", import.meta.url))
/** `tsx` 从仓库根的依赖里解析，子进程的工作目录必须是根。 */
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url))

function pinError(pin: string): TransportError {
  try {
    normalizePin(pin)
  } catch (error) {
    return error as TransportError
  }
  throw new Error(`应当拒绝 pin：${pin}`)
}

/** 数据连接：用给定信任锚建 WSS，连上即关闭。 */
function openPinned(endpoint: ServerEndpoint, pinnedCertPem: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = openSocket(endpoint, { headers: { Authorization: "Pair ABCDEF-GHJKLM" }, pinnedCertPem })
    socket.once("open", () => {
      socket.terminate()
      resolve()
    })
    socket.once("error", reject)
  })
}

/** 数据连接必须失败：连上就说明伪造的证书被接受了。返回握手错误供调用方确认失败原因。 */
function openPinnedError(endpoint: ServerEndpoint, pinnedCertPem: string): Promise<Error> {
  return new Promise<Error>((resolve, reject) => {
    const socket = openSocket(endpoint, { headers: { Authorization: "Pair ABCDEF-GHJKLM" }, pinnedCertPem })
    socket.once("open", () => {
      socket.terminate()
      reject(new Error("数据连接不该连上：服务端出示的是另一把密钥签发的证书"))
    })
    socket.once("error", (error: Error) => resolve(error))
  })
}

describe("parseServerAddress", () => {
  it("wss 地址补全默认端口与 WebSocket 路径", () => {
    const endpoint = parseServerAddress("wss://platform.example.com")
    expect(endpoint).toMatchObject({
      url: "wss://platform.example.com",
      wsUrl: "wss://platform.example.com/api/daemon/ws",
      host: "platform.example.com",
      port: 443,
      secure: true,
      loopback: false,
    })
  })

  it("回环地址允许 ws://", () => {
    for (const address of ["ws://127.0.0.1:3111", "ws://localhost:3111", "ws://[::1]:3111"]) {
      const endpoint = parseServerAddress(address)
      expect(endpoint.secure).toBe(false)
      expect(endpoint.loopback).toBe(true)
    }
  })

  it("非回环地址用 ws:// 直接拒绝", () => {
    expect(() => parseServerAddress("ws://platform.example.com:80")).toThrow(TransportError)
    try {
      parseServerAddress("ws://platform.example.com:80")
      expect.unreachable()
    } catch (error) {
      expect((error as TransportError).code).toBe("server_scheme_insecure")
    }
  })

  it("拒绝非 ws/wss 协议、带路径或查询串、空地址", () => {
    expect(() => parseServerAddress("https://example.com")).toThrow(/wss:\/\//)
    expect(() => parseServerAddress("wss://example.com/api/daemon/ws")).toThrow(/路径/)
    expect(() => parseServerAddress("wss://example.com/?a=1")).toThrow(/查询串/)
    expect(() => parseServerAddress("")).toThrow(/不能为空/)
    expect(() => parseServerAddress("not a url")).toThrow(TransportError)
  })
})

describe("公钥指纹", () => {
  it("PEM 与 DER 得到同一个指纹，且是 64 位小写十六进制", () => {
    expect(publicKeyFingerprint(CERT_PEM)).toBe(CERT_PIN)
    expect(publicKeyFingerprint(new X509Certificate(CERT_PEM).raw)).toBe(CERT_PIN)
    expect(CERT_PIN).toMatch(/^[0-9a-f]{64}$/)
    // 固定的对象是公钥而不是整张证书：两者必须不同，否则说明语义没切换。
    expect(CERT_PIN).not.toBe(CERT_DER_SHA256)
  })

  it("续期只换序列号与有效期，公钥指纹不变", () => {
    const renewed = readFileSync(TLS_RENEWED_CERT_PATH, "utf8")
    expect(publicKeyFingerprint(renewed)).toBe(CERT_PIN)
    const original = new X509Certificate(CERT_PEM)
    const next = new X509Certificate(renewed)
    expect(next.raw.equals(original.raw)).toBe(false)
    expect(next.serialNumber).not.toBe(original.serialNumber)
    expect(next.validTo).not.toBe(original.validTo)
  })
})

describe("normalizePin / derToPem", () => {
  it("接受冒号分段并统一小写", () => {
    // openssl 的输出是 `AA:BB:...` 形式，两种写法都要能接受。
    const coloned = CERT_PIN.toUpperCase().replace(/(.{2})(?=.)/g, "$1:")
    expect(coloned).toContain(":")
    expect(normalizePin(coloned)).toBe(CERT_PIN)
  })

  it("格式非法时报 pin_invalid，并提示从安装命令原样复制", () => {
    for (const pin of ["", "abcd", "z".repeat(64), CERT_PIN.slice(0, 63)]) {
      const error = pinError(pin)
      expect(error).toBeInstanceOf(TransportError)
      expect(error.code).toBe("pin_invalid")
      expect(error.message).toContain("--pin 必须是平台公钥指纹（64 位十六进制）")
      expect(error.message).toContain("请从后台的安装命令原样复制")
    }
  })

  it("DER 转 PEM 每行 64 字符", () => {
    const der = new X509Certificate(CERT_PEM).raw
    const pem = derToPem(der)
    expect(pem.startsWith("-----BEGIN CERTIFICATE-----\n")).toBe(true)
    expect(pem.trimEnd().endsWith("-----END CERTIFICATE-----")).toBe(true)
    expect(new X509Certificate(pem).raw.equals(der)).toBe(true)
  })
})

describe("公钥固定", () => {
  it("探测到的公钥指纹与夹具证书一致", async () => {
    const platform = await startFakePlatform({ tls: true })
    try {
      const endpoint = parseServerAddress(platform.url)
      const probed = await probeCertificate(endpoint)
      expect(probed.publicKeyFingerprint).toBe(CERT_PIN)
    } finally {
      await platform.close()
    }
  })

  it("指纹不符时中止，且不发送任何升级请求", async () => {
    const platform = await startFakePlatform({ tls: true })
    try {
      const endpoint = parseServerAddress(platform.url)
      await expect(probePinnedCertificate(endpoint, "0".repeat(64))).rejects.toThrow(/平台公钥与安装命令里的 --pin 不一致/)
      // 探测只完成 TLS 握手，不写 HTTP 请求；升级请求头里会带配对码，必须一条都没有。
      expect(platform.upgradeHeaders).toHaveLength(0)
    } finally {
      await platform.close()
    }
  })

  it("证书 DER 的 SHA-256 不再是合法 pin：按公钥固定后必须被拒绝", async () => {
    const platform = await startFakePlatform({ tls: true })
    try {
      const endpoint = parseServerAddress(platform.url)
      const error = await probePinnedCertificate(endpoint, CERT_DER_SHA256).catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(TransportError)
      expect((error as TransportError).code).toBe("certificate_mismatch")
      expect(platform.upgradeHeaders).toHaveLength(0)
    } finally {
      await platform.close()
    }
  })

  it("指纹相符时返回可用的 PEM", async () => {
    const platform = await startFakePlatform({ tls: true })
    try {
      const endpoint = parseServerAddress(platform.url)
      const pem = await probePinnedCertificate(endpoint, CERT_PIN)
      expect(new X509Certificate(pem).raw.equals(new X509Certificate(CERT_PEM).raw)).toBe(true)
    } finally {
      await platform.close()
    }
  })

  it("续期：平台用同一把密钥重签的证书仍被同一个 pin 接受，并用它建起加密连接", async () => {
    // 平台在证书到期前用同一把密钥重签：序列号与有效期都变，公钥不变（issueSelfSigned 即平台的续期实现）。
    const renewed = issueSelfSigned(KEY_PEM, ["127.0.0.1", "localhost"])
    expect(renewed.fingerprint).toBe(CERT_PIN)
    expect(renewed.cert).not.toBe(CERT_PEM)
    const platform = await startFakePlatform({ tls: { key: KEY_PEM, cert: renewed.cert } })
    try {
      const endpoint = parseServerAddress(platform.url)
      const pinnedCertPem = await probePinnedCertificate(endpoint, CERT_PIN)
      // 信任锚是这次探测到的证书（续期后的新证书），不是配对时那张。
      expect(new X509Certificate(pinnedCertPem).raw.equals(new X509Certificate(renewed.cert).raw)).toBe(true)
      await openPinned(endpoint, pinnedCertPem)
    } finally {
      await platform.close()
    }
  })

  it("探测通过后数据连接仍校验证书：换一把密钥签发的证书连不上", async () => {
    const platform = await startSwappingPlatform(
      { key: KEY_PEM, cert: CERT_PEM },
      { key: readFileSync(TLS_IMPOSTOR_KEY_PATH, "utf8"), cert: readFileSync(TLS_IMPOSTOR_CERT_PATH, "utf8") },
    )
    try {
      const endpoint = parseServerAddress(platform.url)
      const pinnedCertPem = await probePinnedCertificate(endpoint, CERT_PIN)
      const error = await openPinnedError(endpoint, pinnedCertPem)
      // 失败原因必须是证书校验，而不是连接被拒这类无关错误。
      expect((error as NodeJS.ErrnoException).code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY|CERT/)
      // 冒充者从没收到升级请求：配对码与令牌一条都没有发出去。
      expect(platform.dataUpgradeHeaders).toHaveLength(0)
      expect(platform.probeUpgradeHeaders).toHaveLength(0)
    } finally {
      await platform.close()
    }
  })

  it("系统级设置了 NODE_TLS_REJECT_UNAUTHORIZED=0 时，数据连接照样校验证书", async () => {
    // 这个环境变量只是把「没有显式设置」时的默认值改成不校验；openSocket 显式写了 rejectUnauthorized: true。
    // 两者谁优先是 Node 的实现细节、随版本可能变，而有的电脑会在系统级设它，所以锁进回归。
    // 变量只在 Node 进程启动时读取，测试进程里改环境无效，只能放到子进程里验证。
    const platform = await startSwappingPlatform(
      { key: KEY_PEM, cert: CERT_PEM },
      { key: readFileSync(TLS_IMPOSTOR_KEY_PATH, "utf8"), cert: readFileSync(TLS_IMPOSTOR_CERT_PATH, "utf8") },
    )
    try {
      const child = spawn(process.execPath, ["--import", "tsx", TLS_ENV_CHILD], {
        cwd: REPO_ROOT,
        env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0", SMBOT_TEST_URL: platform.url, SMBOT_TEST_PIN: CERT_PIN },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      const stdout = await new Promise<string>((resolve, reject) => {
        let output = ""
        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk })
        const timer = setTimeout(() => child.kill(), 8000)
        child.once("error", (error) => {
          clearTimeout(timer)
          reject(error)
        })
        child.once("close", () => {
          clearTimeout(timer)
          resolve(output)
        })
      })
      // 失败原因必须是证书校验；连上或崩溃都不算通过。
      expect(stdout).not.toContain("RESULT open")
      expect(stdout).toMatch(/RESULT error code=[A-Z_]*(SELF_SIGNED|UNABLE_TO_VERIFY|CERT)/)
      // 冒充者从没收到升级请求：配对码与令牌一条都没有发出去。
      expect(platform.dataUpgradeHeaders).toHaveLength(0)
    } finally {
      await platform.close()
    }
  })
})

describe("nextReconnectDelay", () => {
  it("1s 起步、30s 封顶", () => {
    const options = { jitter: 0 }
    expect(nextReconnectDelay(0, options)).toBe(1000)
    expect(nextReconnectDelay(1, options)).toBe(2000)
    expect(nextReconnectDelay(4, options)).toBe(16_000)
    expect(nextReconnectDelay(5, options)).toBe(30_000)
    expect(nextReconnectDelay(30, options)).toBe(30_000)
  })

  it("抖动落在 [delay*(1-jitter), delay] 且不超过上限", () => {
    const delay = nextReconnectDelay(3, { jitter: 0.5, random: () => 0 })
    expect(delay).toBe(8000)
    const jittered = nextReconnectDelay(3, { jitter: 0.5, random: () => 1 })
    expect(jittered).toBe(4000)
    expect(nextReconnectDelay(10, { jitter: 1, maxDelayMs: 1000, random: () => 1 })).toBe(0)
  })

  it("参数可注入", () => {
    expect(nextReconnectDelay(0, { initialDelayMs: 5, maxDelayMs: 20, jitter: 0 })).toBe(5)
    expect(nextReconnectDelay(9, { initialDelayMs: 5, maxDelayMs: 20, jitter: 0 })).toBe(20)
  })
})

it("公网模式拒绝不受信任的自签证书，握手失败前没有发送配对凭据", async () => {
  const platform = await startFakePlatform({ tls: true })
  try {
    const ws = openSocket(parseServerAddress(platform.url), {
      publicTls: true, pinnedCertPem: "", headers: { Authorization: "Pair ABCDEF-GHJKLM" },
    })
    const result = await new Promise<string>(resolve => {
      ws.once("error", () => resolve("rejected"))
      ws.once("open", () => { ws.close(); resolve("opened") })
    })
    expect(result).toBe("rejected")
    expect(platform.upgradeHeaders).toHaveLength(0)
  } finally { await platform.close() }
})
