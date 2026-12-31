import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { dpapiProtector } from "../agent/acp/secrets.js"
import { atomicWriteText } from "./atomic-write.js"

const MAX_BYTES = 2 * 1024 * 1024
const IV_BYTES = 12
const TAG_BYTES = 16
const HEADER_BYTES = IV_BYTES + TAG_BYTES
const MAX_ENCODED = 4 * Math.ceil((MAX_BYTES + HEADER_BYTES) / 3)

function unavailable(): never { throw new Error("model_storage_unavailable") }

function readBounded(file: string, max: number): Buffer | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || !stat.size || stat.size > max) return unavailable()
  return readFileSync(file)
}

function aad(scope: string, accountId: number) {
  return Buffer.from(`smbot:${scope}:v1:${accountId}`)
}

/** 独立目录、独立主密钥。文档与密钥均不进入通用配置接口。 */
type StorageScope = "assistant-attachment" | "computer-grants" | "computer-tasks" | "operations" | "user-portrait" | "hot-topics" | "model-config" | "channels" | "personal-plugins" | "personal-plugin-calls" | "personal-plugin-claims" | "plugin-market"

export class AccountCipher {
  private readonly protector = process.platform === "win32" ? dpapiProtector() : undefined
  private cached?: { blob: Buffer; key: Buffer }
  private readonly ephemeral: Buffer | undefined

  constructor(private readonly directory: string | null, private readonly scope: StorageScope | "event-channels") {
    if (directory === null) this.ephemeral = randomBytes(32)
  }

  private masterKey(create: boolean): Buffer {
    if (this.directory === null) return this.ephemeral!
    const file = path.join(this.directory, "master.key")
    let blob = readBounded(file, 16 * 1024)
    if (!blob) {
      if (!create || this.cached) return unavailable()
      mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      // 即使是新账号也不能在已有密文时补建丢失的主密钥。
      if (readdirSync(this.directory).length) return unavailable()
      const key = randomBytes(32)
      blob = this.protector ? this.protector.protect(key) : key
      writeFileSync(file, blob, { flag: "wx", mode: 0o600, flush: true })
    }
    if (this.cached?.blob.equals(blob)) return this.cached.key
    if (this.protector && blob.length === 32) return unavailable()
    const key = this.protector ? this.protector.unprotect(blob) : blob
    if (key.length !== 32) return unavailable()
    this.cached = { blob, key }
    return key
  }

  open(accountId: number, text: string): unknown {
    try {
      const data = Buffer.from(text, "base64")
      if (data.toString("base64") !== text || data.length <= HEADER_BYTES || data.length > MAX_BYTES + HEADER_BYTES) return unavailable()
      const decipher = createDecipheriv("aes-256-gcm", this.masterKey(false), data.subarray(0, IV_BYTES))
      decipher.setAAD(aad(this.scope, accountId))
      decipher.setAuthTag(data.subarray(IV_BYTES, HEADER_BYTES))
      const plain = Buffer.concat([decipher.update(data.subarray(HEADER_BYTES)), decipher.final()])
      return JSON.parse(plain.toString("utf8"))
    } catch { return unavailable() }
  }

  seal(accountId: number, value: unknown, create: boolean): string {
    try {
      const plain = Buffer.from(JSON.stringify(value))
      if (plain.length > MAX_BYTES) return unavailable()
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv("aes-256-gcm", this.masterKey(create), iv)
      cipher.setAAD(aad(this.scope, accountId))
      const contents = Buffer.concat([cipher.update(plain), cipher.final()])
      const data = Buffer.concat([iv, cipher.getAuthTag(), contents])
      return data.toString("base64")
    } catch { return unavailable() }
  }
}

export class AccountStorage {
  private readonly cipher: AccountCipher

  constructor(private readonly directory: string, scope: StorageScope) {
    this.cipher = new AccountCipher(directory, scope)
  }

  private file(accountId: number) {
    if (!Number.isSafeInteger(accountId) || accountId <= 0) return unavailable()
    return path.join(this.directory, `${accountId}.enc`)
  }

  read(accountId: number): unknown {
    try {
      const raw = readBounded(this.file(accountId), MAX_ENCODED)
      if (!raw) return undefined
      return this.cipher.open(accountId, raw.toString("utf8"))
    } catch { return unavailable() }
  }

  write(accountId: number, value: unknown): void {
    try {
      const file = this.file(accountId)
      // 替换前校验原密文，损坏或密钥不匹配时保留原件。
      this.read(accountId)
      atomicWriteText(file, this.cipher.seal(accountId, value, true), MAX_ENCODED, 0o600)
    } catch { return unavailable() }
  }
}
