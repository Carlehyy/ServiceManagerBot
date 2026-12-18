/**
 * Daemon 接入监听使用的 TLS 材料：平台身份是一对长期密钥，证书只是这把公钥的自签证明。
 * Daemon 固定的是公钥指纹（证书 SubjectPublicKeyInfo DER 的 SHA-256），所以证书在到期前用同一把密钥
 * 自动重签即可——证书换了、身份没换，续期永远不需要让电脑重新配对。
 * 私钥以 PKCS#8 形态交给 KeyProtector 保护后落盘（Windows 上是 DPAPI CurrentUser），从不明文落盘。
 */
import { createHash, generateKeyPair, X509Certificate } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { isIP } from "node:net"
import path from "node:path"
import { createSecureContext, type SecureContext, type SecureContextOptions, type Server as TlsServer } from "node:tls"
import { dpapiProtector, type KeyProtector } from "./secrets.js"
import { canonicalIpv6, selfSignedCertificate } from "./x509-self-signed.js"

export const ACP_DAEMON_TLS_FILE = "acp-daemon-tls.json"

/** 每张证书的有效期：到期前用同一把密钥续期，Daemon 无感。 */
export const DAEMON_TLS_VALIDITY_DAYS = 365
/** 剩余不足这么多天就续期。 */
export const DAEMON_TLS_RENEW_BEFORE_DAYS = 30
/** 运行期间的续期检查间隔。 */
export const DAEMON_TLS_RENEW_CHECK_MS = 6 * 3_600_000

const INVALID = "Daemon 接入证书记录无效"
const LEGACY_V1 = "Daemon 接入证书记录是已停用的 PFX 版本：请删除 acp-daemon-tls.json 后重启平台，并让所有电脑重新配对"
const KEY_LOCKED = "Daemon 接入证书私钥无法解开（可能不是同一个系统账号写入的）：请删除 acp-daemon-tls.json 后重启平台，并让所有电脑重新配对"

export interface DaemonTlsMaterial {
  /** PKCS#8 PEM 私钥；只在内存里解开使用，落盘时一定经过 KeyProtector。 */
  key: string
  cert: string
  /** 证书公钥（SubjectPublicKeyInfo DER）的 SHA-256，hex；续期不变，Daemon 固定的就是它。 */
  fingerprint: string
  notAfter: string
  /** 规范化后的证书覆盖名字：dns:<小写名字> / ip:<地址>，去重排序。 */
  names: string[]
}

export interface DaemonTlsIssued {
  cert: string
  fingerprint: string
  notAfter: string
  names: string[]
}

export interface DaemonTlsOptions {
  protector?: KeyProtector
  now?: () => Date
  /** 测试注入；只在首次生成时使用，续期始终复用记录里的私钥。 */
  generateKeyPair?: () => Promise<{ privateKey: string; publicKey: string }>
  validityDays?: number
  renewBeforeDays?: number
}

/** 落盘记录 v2：私钥是 protector 保护后的 base64，证书与指纹是公开部分。 */
interface TlsRecord {
  version: 2
  key: string
  cert: string
  fingerprint: string
  notAfter: string
  names: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const plainProtector: KeyProtector = { protect: (key) => key, unprotect: (blob) => blob }

function protectorFor(options: DaemonTlsOptions): KeyProtector {
  return options.protector ?? (process.platform === "win32" ? dpapiProtector() : plainProtector)
}

function pemFromDer(der: Buffer): string {
  const body = der.toString("base64").replace(/(.{64})/g, "$1\n")
  return `-----BEGIN CERTIFICATE-----\n${body.endsWith("\n") ? body : `${body}\n`}-----END CERTIFICATE-----\n`
}

/**
 * 公钥指纹：证书 SubjectPublicKeyInfo 的 DER 再取 SHA-256，小写 64 位 hex。
 * 这是平台与 Daemon 的共同契约：换证书不换密钥时指纹不变，安装命令里的 --pin 一直有效。
 */
export function publicKeyFingerprint(cert: string | Buffer): string {
  // X509Certificate.publicKey 已经是 KeyObject，直接导出 SPKI 即可与证书里的字节完全一致。
  // （Node 22 的 createPublicKey 只接受私钥 KeyObject，不能拿来“再包一层”。）
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })
  return createHash("sha256").update(spki).digest("hex")
}

/** 证书要覆盖的名字：IP 与 DNS 名分开，分别生成 iPAddress 与 dNSName 两条 SAN。 */
export interface TlsNameLists { dns: string[]; ip: string[] }

export function splitTlsNames(names: string[]): TlsNameLists {
  const lists: TlsNameLists = { dns: [], ip: [] }
  for (const raw of names) {
    const name = raw.trim().replace(/^\[|\]$/g, "").toLowerCase()
    if (name === "") continue
    const target = isIP(name) === 0 ? lists.dns : lists.ip
    if (!target.includes(name)) target.push(name)
  }
  return lists
}

/** 记录里读出来的名字已经带 dns:/ip: 前缀：重新规范化或签发前先剥掉，避免叠成 dns:dns:...。 */
function withoutPrefix(names: string[]): string[] {
  return names.map((name) => name.replace(/^(dns|ip):/i, ""))
}

/** 规范化名字列表（与落盘记录同一形态），用来判断证书是否覆盖本次所需的名字。 */
export function normalizeTlsNames(names: string[]): string[] {
  const lists = splitTlsNames(withoutPrefix(names))
  const normalized = [
    ...lists.dns.map((name) => `dns:${name}`),
    // IPv6 有压缩/展开两种写法，统一成规范形式，避免每次检查都误判“名字没覆盖”。
    ...lists.ip.map((address) => `ip:${canonicalIpv6(address) ?? address}`),
  ]
  return [...new Set(normalized)].sort()
}

/** 用给定私钥签发一张证书：名字是记录里的名字与本次所需名字的并集。 */
export function issueSelfSigned(key: string, names: string[], now = new Date(), validityDays = DAEMON_TLS_VALIDITY_DAYS): DaemonTlsIssued {
  const lists = splitTlsNames(withoutPrefix(names))
  const issued = selfSignedCertificate({ privateKey: key, dns: lists.dns, ip: lists.ip, now, validityDays })
  return {
    cert: pemFromDer(issued.der),
    fingerprint: publicKeyFingerprint(issued.der),
    notAfter: issued.notAfter.toISOString(),
    names: normalizeTlsNames(names),
  }
}

/** 证书剩余有效天数；负数表示已过期。 */
export function tlsDaysLeft(material: DaemonTlsMaterial, now = new Date()): number {
  return Math.floor((new Date(material.notAfter).getTime() - now.getTime()) / 86_400_000)
}

function renewalDue(material: DaemonTlsMaterial, names: string[], now: Date, renewBeforeDays: number): boolean {
  const days = tlsDaysLeft(material, now)
  // 到期时间读不出来时按“需要续期”处理：不能带着说不清有效期的证书继续跑。
  if (!Number.isFinite(days) || days <= renewBeforeDays) return true
  const covered = new Set(material.names)
  return normalizeTlsNames(names).some((name) => !covered.has(name))
}

/** 证书是否该续期：剩余天数不足，或当前要用的名字没有被证书覆盖。 */
export function tlsRenewalDue(material: DaemonTlsMaterial, names: string[], now = new Date()): boolean {
  return renewalDue(material, names, now, DAEMON_TLS_RENEW_BEFORE_DAYS)
}

/** 监听使用的 TLS 参数：私钥 + 证书；TLS 1.2 起步。 */
export function tlsServerOptions(material: DaemonTlsMaterial): SecureContextOptions {
  return { key: material.key, cert: material.cert, minVersion: "TLSv1.2" }
}

/**
 * 热替换监听正在使用的证书：Node 的 tls.Server 没有公开的 setContext，新连接建立时读的是内部字段
 * _sharedCreds.context，换掉它就能让之后的握手用新证书（已有连接不受影响）。
 * 该字段是内部实现，未来 Node 改结构时返回 false，由调用方记日志提示「续期已落盘，重启后生效」。
 */
export function applyTlsMaterial(server: TlsServer, material: DaemonTlsMaterial): boolean {
  const context: SecureContext = createSecureContext(tlsServerOptions(material))
  const target = server as unknown as { _sharedCreds?: SecureContext }
  if (target._sharedCreds === undefined) return false
  target._sharedCreds = context
  return true
}

/** 读取已生成的接入材料；文件不存在返回 null，损坏/版本不符/解不开都抛错（不能带着来路不明的证书监听）。 */
export function loadDaemonTls(configDir: string, options: DaemonTlsOptions = {}): DaemonTlsMaterial | null {
  const file = path.join(configDir, ACP_DAEMON_TLS_FILE)
  if (!existsSync(file)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
  } catch {
    throw new Error(INVALID)
  }
  if (!isRecord(parsed)) throw new Error(INVALID)
  // 旧版本的 PFX + 口令记录无法提供“长期密钥”，现网没有已配对的节点，直接要求删掉重来。
  if (parsed.version === 1) throw new Error(LEGACY_V1)
  if (parsed.version !== 2) throw new Error(INVALID)
  const { key, cert, fingerprint, notAfter, names } = parsed
  if (typeof key !== "string" || typeof cert !== "string" || typeof fingerprint !== "string" || typeof notAfter !== "string") throw new Error(INVALID)
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error(INVALID)
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) throw new Error(INVALID)
  if (!cert.startsWith("-----BEGIN CERTIFICATE-----")) throw new Error(INVALID)
  // 记录里的指纹必须与证书本身一致：换了证书或改了指纹都不能继续监听。
  let actualFingerprint: string
  try {
    actualFingerprint = publicKeyFingerprint(cert)
  } catch {
    throw new Error(INVALID)
  }
  if (actualFingerprint !== fingerprint) throw new Error(`${INVALID}：证书与公钥指纹不符`)

  let privateKey: string
  try {
    privateKey = protectorFor(options).unprotect(Buffer.from(key, "base64")).toString("utf8")
  } catch {
    throw new Error(KEY_LOCKED)
  }
  if (!privateKey.startsWith("-----BEGIN PRIVATE KEY-----")) throw new Error(KEY_LOCKED)
  // 私钥与证书必须配对：createSecureContext 会做 X509_check_private_key，不配对时不监听。
  try {
    createSecureContext({ key: privateKey, cert })
  } catch {
    throw new Error(`${INVALID}：私钥与证书不配对`)
  }
  return {
    key: privateKey,
    cert,
    fingerprint,
    // notAfter 以证书本身为准：记录里的值只是便于人工查看。
    notAfter: new Date(new X509Certificate(cert).validTo).toISOString(),
    names: names as string[],
  }
}

function writeRecord(configDir: string, material: DaemonTlsMaterial, protector: KeyProtector): void {
  const record: TlsRecord = {
    version: 2,
    key: protector.protect(Buffer.from(material.key, "utf8")).toString("base64"),
    cert: material.cert,
    fingerprint: material.fingerprint,
    notAfter: material.notAfter,
    names: material.names,
  }
  mkdirSync(configDir, { recursive: true })
  const file = path.join(configDir, ACP_DAEMON_TLS_FILE)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

function failure(prefix: string, error: unknown): Error {
  return new Error(`${prefix}：${error instanceof Error ? error.message : String(error)}`)
}

function newKeyPair(): Promise<{ privateKey: string; publicKey: string }> {
  return new Promise((resolve, reject) => {
    generateKeyPair("rsa", { modulusLength: 2048 }, (error, publicKey, privateKey) => {
      if (error) {
        reject(error)
        return
      }
      resolve({
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      })
    })
  })
}

/** 读取或生成：不存在就生成密钥并落盘；到了续期窗口或缺名字就用同一把密钥重签，否则原样返回。 */
export async function loadOrCreateDaemonTls(configDir: string, names: string[], options: DaemonTlsOptions = {}): Promise<DaemonTlsMaterial> {
  const existing = loadDaemonTls(configDir, options)
  if (existing !== null) {
    const due = renewalDue(existing, names, options.now?.() ?? new Date(), options.renewBeforeDays ?? DAEMON_TLS_RENEW_BEFORE_DAYS)
    return due ? renewDaemonTls(configDir, names, options) : existing
  }
  let material: DaemonTlsMaterial
  try {
    const pair = await (options.generateKeyPair ?? newKeyPair)()
    material = {
      key: pair.privateKey,
      ...issueSelfSigned(pair.privateKey, names, options.now?.() ?? new Date(), options.validityDays ?? DAEMON_TLS_VALIDITY_DAYS),
    }
    // 自检：私钥与证书必须配对、能建 TLS 上下文，否则不落盘。
    createSecureContext(tlsServerOptions(material))
  } catch (error) {
    throw failure("生成 Daemon 接入证书失败", error)
  }
  try {
    writeRecord(configDir, material, protectorFor(options))
  } catch (error) {
    throw failure("写入 Daemon 接入证书失败", error)
  }
  return material
}

/** 用记录里的私钥重新签发并原子写回；公钥指纹不变。没有记录时按首次生成处理。 */
export async function renewDaemonTls(configDir: string, names: string[], options: DaemonTlsOptions = {}): Promise<DaemonTlsMaterial> {
  const existing = loadDaemonTls(configDir, options)
  if (existing === null) return loadOrCreateDaemonTls(configDir, names, options)
  let material: DaemonTlsMaterial
  try {
    // 记录里的名字与本次所需名字的并集都签进新证书：只改公开主机名不会把旧名字弄丢。
    material = {
      key: existing.key,
      ...issueSelfSigned(existing.key, [...existing.names, ...names], options.now?.() ?? new Date(), options.validityDays ?? DAEMON_TLS_VALIDITY_DAYS),
    }
    createSecureContext(tlsServerOptions(material))
  } catch (error) {
    throw failure("续期 Daemon 接入证书失败", error)
  }
  try {
    writeRecord(configDir, material, protectorFor(options))
  } catch (error) {
    throw failure("续期 Daemon 接入证书失败", error)
  }
  return material
}
