/**
 * 消息通道身份凭据（AK/SK）的密文存储。
 *
 * 本期只保存、不使用：凭据不会进入 Agent 进程、Daemon 通道的 RPC 参数或环境变量，也不会出现在日志与接口响应里。
 * 每条记录用 AES-256-GCM 单独加密，AAD 绑定 归属账号 + 助手 ID + 代次（generation）：换归属或删除后重建同名助手都解不开旧密文。
 * 主密钥来源：注入（测试）> 环境变量 SMBOT_ACP_MASTER_KEY > 配置目录 acp-secrets.key
 *（Windows 由 DPAPI CurrentUser 保护，其它系统为 0600 文件；平台缺省取真实运行平台）。
 * Windows 上读到旧版本落下的 32 字节裸密钥时沿用同一把密钥，只把文件换成受保护的形态（见 upgradeRawKeyFile）。
 * 这里只做内存文档的加解密与读取；落盘统一经 workspace-journal 的两文件事务。
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

export const ACP_SECRETS_FILE = "acp-secrets.json"
export const ACP_SECRETS_KEY_FILE = "acp-secrets.key"
export const ACP_MASTER_KEY_ENV = "SMBOT_ACP_MASTER_KEY"
export const IDENTITY_FIELD_MAX = 256
const SECRETS_MAX_BYTES = 1024 * 1024
const RECORDS_MAX = 200
const RAW_KEY_BYTES = 32
const ACP_SECRET_CONTEXT = "acp-welink-identity"
const DPAPI_ENTROPY = "ServiceManagerBot:acp-secrets:master-key:v1"

export type MessageIdentity = { ak: string; sk: string }
export interface SecretRecord { ownerId: number; generation: string; iv: string; ciphertext: string; tag: string; updatedAt: string }
export interface SecretDocument { version: 1; records: Record<string, SecretRecord> }

/** 错误只带固定错误码：消息里绝不出现凭据、密钥或它们的片段。 */
export class AcpSecretError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = "AcpSecretError"
    this.code = code
  }
}

const PRINTABLE = /^[\x20-\x7e]+$/

/** AK/SK 必须成对提供且整条替换：可打印 ASCII，各 1 到 256 个字符。 */
export function validateMessageIdentity(value: unknown): MessageIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AcpSecretError("acp_welink_identity_invalid")
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some(k => !["ak", "sk"].includes(k))) throw new AcpSecretError("acp_welink_identity_invalid")
  const { ak, sk } = entry
  for (const part of [ak, sk]) {
    if (typeof part !== "string" || part.length === 0 || part.length > IDENTITY_FIELD_MAX || !PRINTABLE.test(part)) {
      throw new AcpSecretError("acp_welink_identity_invalid")
    }
  }
  return { ak: ak as string, sk: sk as string }
}

export function emptySecretDocument(): SecretDocument {
  return { version: 1, records: {} }
}

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(value)) throw new AcpSecretError("acp_secrets_invalid")
  return value
}

export function parseSecretDocument(value: unknown): SecretDocument {
  const invalid = () => new AcpSecretError("acp_secrets_invalid")
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid()
  const doc = value as Record<string, unknown>
  if (Object.keys(doc).some(k => !["version", "records"].includes(k)) || doc.version !== 1 || !doc.records || typeof doc.records !== "object" || Array.isArray(doc.records)) throw invalid()
  const raw = doc.records as Record<string, unknown>
  const entries = Object.entries(raw)
  if (entries.length > RECORDS_MAX) throw invalid()
  const records: Record<string, SecretRecord> = Object.create(null)
  const base64 = (v: unknown, length: number): string => {
    if (typeof v !== "string") throw invalid()
    const bytes = Buffer.from(v, "base64")
    if (bytes.length !== length || bytes.toString("base64") !== v) throw invalid()
    return v
  }
  for (const [key, item] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    const record = item as Record<string, unknown> | null
    if (!record || typeof record !== "object" || Array.isArray(record)) throw invalid()
    if (Object.keys(record).some(k => !["ownerId", "generation", "iv", "ciphertext", "tag", "updatedAt"].includes(k))) throw invalid()
    const { ownerId, generation, ciphertext, updatedAt } = record
    if (typeof ownerId !== "number" || !Number.isSafeInteger(ownerId) || ownerId < 1) throw invalid()
    if (typeof generation !== "string" || !/^[0-9a-f-]{36}$/.test(generation)) throw invalid()
    if (typeof updatedAt !== "string" || updatedAt.length > 40 || !/^\d{4}-\d{2}-\d{2}T/.test(updatedAt)) throw invalid()
    if (typeof ciphertext !== "string" || Buffer.from(ciphertext, "base64").length > IDENTITY_FIELD_MAX * 2 + 16) throw invalid()
    records[id(key)] = {
      ownerId, generation, updatedAt, ciphertext,
      iv: base64(record.iv, 12), tag: base64(record.tag, 16),
    }
  }
  return { version: 1, records }
}

export function serializeSecretDocument(doc: SecretDocument): string {
  const records: Record<string, SecretRecord> = {}
  for (const key of Object.keys(doc.records).sort()) records[key] = doc.records[key]!
  return `${JSON.stringify({ version: 1, records }, null, 2)}\n`
}

/** 只判断“是否已配置”，不解密、不需要主密钥。 */
export function hasMessageIdentity(doc: SecretDocument, ownerId: number, profileId: string): boolean {
  const record = Object.hasOwn(doc.records, profileId) ? doc.records[profileId] : undefined
  return record !== undefined && record.ownerId === ownerId
}

/** 返回去掉指定助手密文记录的新文档；入参不变。 */
export function withoutMessageIdentities(doc: SecretDocument, profileIds: Iterable<string>): SecretDocument {
  const removed = new Set(profileIds)
  const records: Record<string, SecretRecord> = {}
  for (const [key, record] of Object.entries(doc.records)) if (!removed.has(key)) records[key] = record
  return { version: 1, records }
}

function aad(ownerId: number, profileId: string, generation: string): Buffer {
  return Buffer.from(JSON.stringify([ACP_SECRET_CONTEXT, ownerId, profileId, generation]), "utf8")
}

export interface KeyProtector { protect(key: Buffer): Buffer; unprotect(blob: Buffer): Buffer }

const plainProtector: KeyProtector = { protect: (key) => key, unprotect: (blob) => blob }

/** Windows 主密钥用 DPAPI CurrentUser 加熵保护；只有同一系统账号的服务进程能解开。 */
export function dpapiProtector(powershell = "powershell.exe"): KeyProtector {
  const run = (method: "Protect" | "Unprotect", input: Buffer): Buffer => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Security",
      "$bytes = [Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())",
      `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
      `$out = [Security.Cryptography.ProtectedData]::${method}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
      "[Console]::Out.Write([Convert]::ToBase64String($out))",
    ].join("\n")
    const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      input: `${input.toString("base64")}\n`, encoding: "utf8", timeout: 30_000, windowsHide: true, shell: false,
    })
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") throw new AcpSecretError("acp_master_key_unavailable")
    const bytes = Buffer.from(result.stdout.trim(), "base64")
    if (bytes.length === 0) throw new AcpSecretError("acp_master_key_unavailable")
    return bytes
  }
  return { protect: (key) => run("Protect", key), unprotect: (blob) => run("Unprotect", blob) }
}

export interface AcpSecretStoreOptions {
  /** 测试注入的 32 字节主密钥；注入后不读取也不生成密钥文件。 */
  key?: Buffer
  env?: NodeJS.Dict<string>
  platform?: NodeJS.Platform
  protector?: KeyProtector
  now?: () => Date
}

function parseKey(text: string): Buffer {
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64")
  if (key.length !== 32) throw new AcpSecretError("acp_master_key_invalid")
  return key
}

export class AcpSecretStore {
  private readonly file: string
  private readonly keyFile: string
  private readonly protector: KeyProtector
  /** 运行平台要求密钥文件是受保护形态（Windows）：读到裸密钥时沿用同一把密钥并换成受保护的文件。 */
  private readonly protectedKeyFile: boolean
  private keyCache?: { stamp: string; key: Buffer }

  constructor(readonly configDir: string, private readonly options: AcpSecretStoreOptions = {}) {
    this.file = path.join(configDir, ACP_SECRETS_FILE)
    this.keyFile = path.join(configDir, ACP_SECRETS_KEY_FILE)
    // 缺省按真实运行平台判定：Windows 上必须由 DPAPI 保护，不能因为调用方没有显式传 platform 就把裸密钥落盘。
    const platform = options.platform ?? process.platform
    this.protectedKeyFile = platform === "win32"
    this.protector = options.protector ?? (platform === "win32" ? dpapiProtector() : plainProtector)
  }

  /** 文件缺失按“尚未配置任何凭据”处理；文件损坏则抛错，由调用方拒绝继续保存。 */
  load(): SecretDocument {
    let raw: Buffer
    try {
      raw = readFileSync(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptySecretDocument()
      throw new AcpSecretError("acp_secrets_unreadable")
    }
    if (raw.length > SECRETS_MAX_BYTES) throw new AcpSecretError("acp_secrets_invalid")
    try {
      return parseSecretDocument(JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")))
    } catch (error) {
      if (error instanceof AcpSecretError) throw error
      throw new AcpSecretError("acp_secrets_invalid")
    }
  }

  /** 新文档内容对应的落盘字节；没有任何记录时返回 null（表示删除密文文件）。 */
  bytes(doc: SecretDocument): Buffer | null {
    return Object.keys(doc.records).length === 0 ? null : Buffer.from(serializeSecretDocument(doc), "utf8")
  }

  configured(ownerId: number, profileIds: readonly string[]): Set<string> {
    const doc = this.load()
    return new Set(profileIds.filter(id => hasMessageIdentity(doc, ownerId, id)))
  }

  /** 返回写入了新密文记录的文档：旧记录被整条替换并换新代次。入参文档不变。 */
  put(doc: SecretDocument, ownerId: number, profileId: string, identity: MessageIdentity): SecretDocument {
    if (!Number.isSafeInteger(ownerId) || ownerId < 1) throw new AcpSecretError("acp_secret_owner_invalid")
    id(profileId)
    const key = this.masterKey(true)
    if (key === null) throw new AcpSecretError("acp_master_key_unavailable")
    const generation = randomUUID()
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(aad(ownerId, profileId, generation))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify([identity.ak, identity.sk]), "utf8"), cipher.final()])
    const record: SecretRecord = {
      ownerId, generation, updatedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
    }
    const records = { ...doc.records, [profileId]: record }
    return { version: 1, records }
  }

  /** 解密指定助手的凭据；归属、助手 ID、代次任一不符都解不开。本期没有运行时调用方，留给后续网关身份使用。 */
  reveal(doc: SecretDocument, ownerId: number, profileId: string): MessageIdentity {
    const record = Object.hasOwn(doc.records, profileId) ? doc.records[profileId] : undefined
    if (record === undefined) throw new AcpSecretError("acp_secret_missing")
    if (record.ownerId !== ownerId) throw new AcpSecretError("acp_secret_forbidden")
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.masterKey(false)!, Buffer.from(record.iv, "base64"))
      decipher.setAAD(aad(ownerId, profileId, record.generation))
      decipher.setAuthTag(Buffer.from(record.tag, "base64"))
      const plain = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, "base64")), decipher.final()])
      const parsed = JSON.parse(plain.toString("utf8")) as unknown
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new Error("shape")
      return { ak: parsed[0], sk: parsed[1] }
    } catch (error) {
      if (error instanceof AcpSecretError) throw error
      throw new AcpSecretError("acp_secret_undecryptable")
    }
  }

  private masterKey(create: boolean): Buffer | null {
    if (this.options.key !== undefined) {
      if (this.options.key.length !== 32) throw new AcpSecretError("acp_master_key_invalid")
      return this.options.key
    }
    const injected = (this.options.env ?? process.env)[ACP_MASTER_KEY_ENV]
    if (injected) return parseKey(injected.trim())
    let blob: Buffer
    try {
      blob = readFileSync(this.keyFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new AcpSecretError("acp_master_key_unreadable")
      if (!create) return null
      const created = this.protector.protect(randomBytes(32))
      try {
        writeFileSync(this.keyFile, created, { mode: 0o600, flag: "wx" })
        const fd = openSync(this.keyFile, "r+")
        try { fsyncSync(fd) } finally { closeSync(fd) }
        return this.protector.unprotect(created)
      } catch {
        // 并发创建时以先落盘的为准，不能各用各的密钥。
        try {
          blob = readFileSync(this.keyFile)
        } catch {
          throw new AcpSecretError("acp_master_key_unavailable")
        }
      }
    }
    let stamp: string
    try {
      const stats = statSync(this.keyFile)
      stamp = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
    } catch {
      throw new AcpSecretError("acp_master_key_unavailable")
    }
    if (this.keyCache?.stamp === stamp) return this.keyCache.key
    if (this.protectedKeyFile && blob.length === RAW_KEY_BYTES) return this.upgradeRawKeyFile(blob)
    let key: Buffer
    try {
      key = this.protector.unprotect(blob)
    } catch (error) {
      if (error instanceof AcpSecretError) throw error
      throw new AcpSecretError("acp_master_key_unavailable")
    }
    if (key.length !== RAW_KEY_BYTES) throw new AcpSecretError("acp_master_key_invalid")
    this.keyCache = { stamp, key }
    return key
  }

  /**
   * 旧版本在 Windows 上会把 32 字节裸密钥直接落盘。读到这种文件时沿用同一把密钥（旧密文继续可解），
   * 只把文件换成受保护的形态：先确认保护后的内容能读回同一把密钥，再写同目录暂存文件并原子替换。
   * 任何一步失败都保留旧字节、返回固定错误，绝不重新生成密钥；下一次使用时会再试一次。
   */
  private upgradeRawKeyFile(raw: Buffer): Buffer {
    let staging: string | null = null
    try {
      const protectedBlob = this.protector.protect(raw)
      if (!this.protector.unprotect(protectedBlob).equals(raw)) throw new Error("protector roundtrip mismatch")
      staging = `${this.keyFile}.${randomUUID()}.tmp`
      writeFileSync(staging, protectedBlob, { mode: 0o600, flag: "wx" })
      const fd = openSync(staging, "r+")
      try { fsyncSync(fd) } finally { closeSync(fd) }
      // 替换前再读一次：期间有人换过密钥文件就放弃，不覆盖别人刚写进去的内容。
      if (!readFileSync(this.keyFile).equals(raw)) throw new Error("key file changed")
      renameSync(staging, this.keyFile)
      staging = null
      this.remember(raw)
      return raw
    } catch {
      throw new AcpSecretError("acp_master_key_unavailable")
    } finally {
      if (staging !== null) {
        try {
          rmSync(staging, { force: true })
        } catch {
          // 暂存文件里只有受保护的内容；清理失败不影响仍然完好的旧密钥文件。
        }
      }
    }
  }

  /** 记住当前密钥文件对应的密钥，省掉同一进程内重复解开受保护文件的开销；读不到文件状态时下次再读。 */
  private remember(key: Buffer): void {
    try {
      const stats = statSync(this.keyFile)
      this.keyCache = { stamp: `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`, key }
    } catch {
      // 下次使用时重新读取。
    }
  }
}
