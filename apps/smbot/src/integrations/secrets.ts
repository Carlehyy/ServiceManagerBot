/**
 * 小鲁班发送 Token 的密文存储与独立主密钥。
 *
 * 口径与 agent/acp/secrets.ts 一致，但文件、主密钥、DPAPI 熵值全部独立，不与 ACP 凭据共用任何密钥材料：
 * - 每个后台账号一条 AES-256-GCM 记录，AAD = 固定提供方 + 账号 ID + 连接代次。记录被挪到别的账号、
 *   或代次被改动，都解不开；更换 Token 会生成新的代次。
 * - 主密钥来源：注入（测试）> 配置目录 xiaoluban-secrets.key。Windows 上密钥文件必须是由 DPAPI
 *   CurrentUser 加熵保护的形态，只有保存时的同一系统账号能解开；其它系统是 0600 的裸密钥文件。
 *   Windows 上读到裸密钥不降级使用，也不自动改写。
 * - 密钥丢失时不生成替代品：只有在还没有任何密文记录时才允许创建密钥文件。已有密文却找不到密钥文件、
 *   或解不开密钥文件，一律返回固定错误并保持原样——换一把新密钥会让已保存的 Token 永久丢失。
 * - 主密钥与 Token 只经标准输入传递给 PowerShell，不进命令行、不进日志、不进错误文案。
 * - 幂等账本要比较“同一 request_id 是否对应同一内容（正文与收件人）”时，用这里派生的带密钥 HMAC，账本里不存正文。
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { closeSync, fsyncSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/atomic-write.js"
import { XIAOLUBAN_TOKEN_MAX, IntegrationError, integrationError } from "./contracts.js"

export const XIAOLUBAN_SECRETS_FILE = "xiaoluban-secrets.json"
export const XIAOLUBAN_SECRETS_KEY_FILE = "xiaoluban-secrets.key"
const SECRETS_MAX_BYTES = 1024 * 1024
const ACCOUNTS_MAX = 1000
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
/** 固定提供方标识：与账号、连接代次一起进入 AAD。 */
const CONTEXT = "smbot:integrations:xiaoluban:send-token:v1"
/** 请求摘要的派生上下文：从主密钥派生一把只用于 HMAC 的子密钥，不与加密共用。 */
const DIGEST_CONTEXT = "smbot:integrations:xiaoluban:request-digest:v1"
const DPAPI_ENTROPY = "ServiceManagerBot:xiaoluban-secrets:master-key:v1"
const TOKEN_CHARS = /^[\x21-\x7e]+$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export interface XiaolubanSecretRecord {
  accountId: number
  /** 连接代次：每次保存 Token 都换新；MCP 密钥与“最近结果”都绑定在代次上。 */
  generation: string
  iv: string
  ciphertext: string
  tag: string
  updatedAt: string
}

export interface XiaolubanSecretDocument {
  version: 1
  /** 键是账号 ID 的十进制字符串。 */
  records: Record<string, XiaolubanSecretRecord>
}

export interface XiaolubanKeyProtector { protect(key: Buffer): Buffer; unprotect(blob: Buffer): Buffer }

export interface XiaolubanSecretOptions {
  /** 测试注入的 32 字节主密钥；注入后不读取也不生成密钥文件。 */
  key?: Buffer
  /** 缺省取真实运行平台：Windows 要求密钥文件是受保护形态。 */
  platform?: NodeJS.Platform
  /** 测试注入的保护器；缺省 Windows 用 DPAPI CurrentUser，其它平台直接读写裸密钥文件（0600）。 */
  protector?: XiaolubanKeyProtector
  now?: () => number
}

export function emptyXiaolubanSecrets(): XiaolubanSecretDocument {
  return { version: 1, records: {} }
}

/** 发送 Token：可打印 ASCII，不允许空白，1 到 XIAOLUBAN_TOKEN_MAX 位；首尾空白视为粘贴带入的多余字符，去掉后保存。 */
export function validateXiaolubanToken(value: unknown): string {
  if (typeof value !== "string") throw integrationError("integration_token_invalid")
  const token = value.trim()
  if (!token || token.length > XIAOLUBAN_TOKEN_MAX || !TOKEN_CHARS.test(token)) throw integrationError("integration_token_invalid")
  return token
}

function canonicalBase64(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || value.length === 0) return false
  const bytes = Buffer.from(value, "base64")
  return bytes.length >= min && bytes.length <= max && bytes.toString("base64") === value
}

function accountIdKey(value: string): boolean {
  return /^(?:[1-9]\d{0,14})$/.test(value)
}

/** 严格解析：字段、类型、长度、编码形式任一不符都判为损坏，不猜测、不修补。 */
export function parseXiaolubanSecrets(value: unknown): XiaolubanSecretDocument {
  const invalid = () => integrationError("integration_store_unavailable")
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid()
  const doc = value as Record<string, unknown>
  if (Object.keys(doc).some(k => !["version", "records"].includes(k)) || doc.version !== 1) throw invalid()
  const raw = doc.records
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid()
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > ACCOUNTS_MAX) throw invalid()
  const records: Record<string, XiaolubanSecretRecord> = Object.create(null)
  for (const [key, item] of entries) {
    if (!accountIdKey(key) || !item || typeof item !== "object" || Array.isArray(item)) throw invalid()
    const record = item as Record<string, unknown>
    if (Object.keys(record).some(k => !["accountId", "generation", "iv", "ciphertext", "tag", "updatedAt"].includes(k))) throw invalid()
    if (record.accountId !== Number(key) || typeof record.generation !== "string" || !UUID.test(record.generation)) throw invalid()
    if (typeof record.updatedAt !== "string" || !ISO.test(record.updatedAt)) throw invalid()
    if (!canonicalBase64(record.iv, IV_BYTES, IV_BYTES) || !canonicalBase64(record.tag, TAG_BYTES, TAG_BYTES)) throw invalid()
    if (!canonicalBase64(record.ciphertext, 1, XIAOLUBAN_TOKEN_MAX)) throw invalid()
    records[key] = {
      accountId: record.accountId as number, generation: record.generation, updatedAt: record.updatedAt,
      iv: record.iv, ciphertext: record.ciphertext, tag: record.tag,
    }
  }
  return { version: 1, records }
}

function serialize(doc: XiaolubanSecretDocument): string {
  const records: Record<string, XiaolubanSecretRecord> = {}
  for (const key of Object.keys(doc.records).sort()) records[key] = doc.records[key]!
  return `${JSON.stringify({ version: 1, records }, null, 2)}\n`
}

function aad(accountId: number, generation: string): Buffer {
  return Buffer.from(JSON.stringify([CONTEXT, accountId, generation]), "utf8")
}

const plainProtector: XiaolubanKeyProtector = { protect: (key) => key, unprotect: (blob) => blob }

/** 系统 Windows PowerShell 的绝对路径：只采用有效的绝对 SystemRoot（空串或相对路径一律不用），否则按 C:\Windows。 */
export function systemPowershell(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SystemRoot ?? env.SYSTEMROOT
  // 结果始终按 Windows 路径规则拼成绝对路径，不随运行平台或无效的环境变量变成相对路径。
  const root = typeof configured === "string" && path.win32.isAbsolute(configured) ? configured : "C:\\Windows"
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

/**
 * Windows 主密钥用 DPAPI CurrentUser 加熵保护。密钥以 base64 经标准输入交给 PowerShell，
 * 脚本本身用 -EncodedCommand 传入：密钥不出现在命令行、环境变量或临时文件里。
 * 缺省使用系统 PowerShell 的绝对路径，不经 PATH 或当前目录解析：同名可执行文件一旦被截获，
 * 经标准输入传入的就是主密钥本身。测试可以显式注入另一个可执行文件。
 */
export function dpapiProtector(powershell: string = systemPowershell()): XiaolubanKeyProtector {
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
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") throw new Error("dpapi failed")
    const bytes = Buffer.from(result.stdout.trim(), "base64")
    if (bytes.length === 0) throw new Error("dpapi failed")
    return bytes
  }
  return { protect: (key) => run("Protect", key), unprotect: (blob) => run("Unprotect", blob) }
}

export class XiaolubanSecretStore {
  private readonly file: string
  private readonly keyFile: string
  private readonly protector: XiaolubanKeyProtector
  /** 运行平台要求密钥文件是受保护形态（Windows）。 */
  private readonly protectedKeyFile: boolean
  private keyCache: { stamp: string; key: Buffer } | null = null

  constructor(dir: string, private readonly options: XiaolubanSecretOptions = {}) {
    this.file = path.join(dir, XIAOLUBAN_SECRETS_FILE)
    this.keyFile = path.join(dir, XIAOLUBAN_SECRETS_KEY_FILE)
    // 缺省按真实运行平台判定：不能因为调用方没有显式传 platform 就在 Windows 上把裸密钥落盘。
    const platform = options.platform ?? process.platform
    this.protectedKeyFile = platform === "win32"
    this.protector = options.protector ?? (platform === "win32" ? dpapiProtector() : plainProtector)
  }

  /** 文件缺失按“尚未配置”处理；读不了或已损坏则抛固定错误，调用方不得继续保存。 */
  load(): XiaolubanSecretDocument {
    let raw: Buffer
    try {
      raw = readFileSync(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptyXiaolubanSecrets()
      throw integrationError("integration_store_unavailable")
    }
    if (raw.length > SECRETS_MAX_BYTES) throw integrationError("integration_store_unavailable")
    try {
      return parseXiaolubanSecrets(JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")))
    } catch (error) {
      if (error instanceof IntegrationError) throw error
      throw integrationError("integration_store_unavailable")
    }
  }

  /** 原子写入整份密文文档。 */
  save(doc: XiaolubanSecretDocument): void {
    try {
      atomicWriteText(this.file, serialize(doc), SECRETS_MAX_BYTES)
    } catch {
      throw integrationError("integration_store_unavailable")
    }
  }

  /** 返回写入了新密文记录的文档：旧记录被整条替换并换新代次。入参文档不变。 */
  put(doc: XiaolubanSecretDocument, accountId: number, token: unknown): XiaolubanSecretDocument {
    if (!Number.isSafeInteger(accountId) || accountId < 1) throw integrationError("integration_account_invalid")
    const value = validateXiaolubanToken(token)
    // 只有在还没有任何密文时才允许生成主密钥：已有密文却找不到密钥文件属于密钥丢失，不能换新密钥覆盖。
    const key = this.masterKey(Object.keys(doc.records).length === 0)
    const generation = randomUUID()
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(aad(accountId, generation))
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
    const record: XiaolubanSecretRecord = {
      accountId, generation, updatedAt: new Date(this.now()).toISOString(),
      iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
    }
    const next: XiaolubanSecretDocument = { version: 1, records: { ...doc.records, [String(accountId)]: record } }
    // 写盘前确认新记录确实能解回：保护器或密钥文件有问题时，不写出一份下次读不回来的密文。
    if (this.reveal(next, accountId) !== value) throw integrationError("integration_secret_undecryptable")
    return next
  }

  /** 返回去掉指定账号密文记录的新文档；入参不变。账号没有记录时原样返回。 */
  remove(doc: XiaolubanSecretDocument, accountId: number): XiaolubanSecretDocument {
    if (!Number.isSafeInteger(accountId) || accountId < 1) throw integrationError("integration_account_invalid")
    const key = String(accountId)
    if (!Object.hasOwn(doc.records, key)) return doc
    const records: Record<string, XiaolubanSecretRecord> = {}
    for (const [id, record] of Object.entries(doc.records)) if (id !== key) records[id] = record
    return { version: 1, records }
  }

  /** 解密指定账号的发送 Token；账号没有记录、归属或代次不符、密文被改动、主密钥不符都解不开。 */
  reveal(doc: XiaolubanSecretDocument, accountId: number): string {
    const key = String(accountId)
    const record = Object.hasOwn(doc.records, key) ? doc.records[key] : undefined
    if (record === undefined) throw integrationError("integration_not_configured")
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.masterKey(false), Buffer.from(record.iv, "base64"))
      decipher.setAAD(aad(accountId, record.generation))
      decipher.setAuthTag(Buffer.from(record.tag, "base64"))
      const value = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, "base64")), decipher.final()]).toString("utf8")
      if (value.length > XIAOLUBAN_TOKEN_MAX || !TOKEN_CHARS.test(value)) throw new Error("shape")
      return value
    } catch (error) {
      // 主密钥的问题保留自己的错误码（提示不同）；其余一律按“密文解不开”处理，不区分具体原因。
      if (error instanceof IntegrationError) throw error
      throw integrationError("integration_secret_undecryptable")
    }
  }

  /**
   * 请求内容摘要：HMAC-SHA256（子密钥由主密钥经 HKDF 派生），取前 16 字节。
   * 只用来判断“同一 request_id 是否对应同一内容”，从摘要反推不出正文或收件人；没有主密钥就无法计算，也就无法登记新请求。
   *
   * 收件人是请求级的，属于“内容”的一部分：同一 request_id 只有在正文与收件人都相同时才算重放（返回已登记的结局，
   * 不重复发送）；换了收件人摘要就不同，按 integration_request_conflict 拒绝。换收件人需换 request_id。
   * 调用方须传入规范化（去首尾空白并校验过）的收件人。收件人在摘要里占据的位置与旧版写死的固定收件人相同：
   * 旧版本登记的记录只有以同一收件人、同一正文重放时摘要才一致，其余情况一律按 conflict 拒绝，不会再次发送。
   */
  requestDigest(accountId: number, requestId: string, text: string, recipient: string): string {
    const digestKey = Buffer.from(hkdfSync("sha256", this.masterKey(false), Buffer.alloc(0), Buffer.from(DIGEST_CONTEXT, "utf8"), KEY_BYTES))
    return createHmac("sha256", digestKey).update(JSON.stringify([accountId, requestId, recipient, text]), "utf8").digest().subarray(0, 16).toString("base64url")
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /**
   * 取主密钥。create 只应在没有任何密文时为 true。
   * 拿不到、解不开或形态不符都返回同一个固定错误，不透露密钥文件的具体状态。
   */
  private masterKey(create: boolean): Buffer {
    if (this.options.key !== undefined) {
      if (this.options.key.length !== KEY_BYTES) throw integrationError("integration_master_key_unavailable")
      return this.options.key
    }
    let blob: Buffer
    try {
      blob = readFileSync(this.keyFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw integrationError("integration_master_key_unavailable")
      if (!create) throw integrationError("integration_master_key_unavailable")
      return this.createKeyFile()
    }
    let stamp: string
    try {
      const stats = statSync(this.keyFile)
      stamp = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
    } catch {
      throw integrationError("integration_master_key_unavailable")
    }
    // 同一进程内按文件状态缓存：Windows 上解开一次要启动 PowerShell，不能每次发送都重复。
    if (this.keyCache?.stamp === stamp) return this.keyCache.key
    // Windows 上不接受裸密钥文件（无明文降级），也不在这里改写它。
    if (this.protectedKeyFile && blob.length === KEY_BYTES) throw integrationError("integration_master_key_unavailable")
    let key: Buffer
    try {
      key = this.protector.unprotect(blob)
    } catch {
      throw integrationError("integration_master_key_unavailable")
    }
    if (key.length !== KEY_BYTES) throw integrationError("integration_master_key_unavailable")
    this.keyCache = { stamp, key }
    return key
  }

  /** 记住刚生成的密钥对应的文件状态，省掉同一进程内的下一次解开（Windows 上要启动 PowerShell）。 */
  private remember(key: Buffer): void {
    try {
      const stats = statSync(this.keyFile)
      this.keyCache = { stamp: `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`, key }
    } catch {
      // 下次使用时重新读取。
    }
  }

  /** 首次使用时生成主密钥并落盘：先确认保护后的内容能解回同一把密钥，再用独占方式写入并刷盘。 */
  private createKeyFile(): Buffer {
    try {
      const key = randomBytes(KEY_BYTES)
      const blob = this.protector.protect(key)
      if (!this.protector.unprotect(blob).equals(key)) throw new Error("protector roundtrip mismatch")
      writeFileSync(this.keyFile, blob, { mode: 0o600, flag: "wx" })
      const fd = openSync(this.keyFile, "r+")
      try { fsyncSync(fd) } finally { closeSync(fd) }
      this.remember(key)
      return key
    } catch {
      throw integrationError("integration_master_key_unavailable")
    }
  }
}
