/**
 * 受保护的配对配置。
 *
 * 落盘形态是信封：`{ version, protection, note?, data }`，`data` 是整份配置 JSON 的 base64，
 * 在 Windows 上再由 DPAPI 加密。之所以整份加密而不是逐字段加密：配置里除了服务器地址都不该被
 * 第三方读取，整份处理最不容易漏字段。
 */
import { PUBLIC_TLS } from "./transport.js"
import { createProtector, readFileIfExists, writeFileAtomic, type Protector } from "./protect.js"

export interface DaemonConfig {
  /** 服务器地址（`wss://host:port` 或回环 `ws://host:port`），不带路径。 */
  server: string
  nodeId: string
  /** 节点令牌：只出现在升级请求头 `Authorization: Bearer`。 */
  token: string
  /** 直连时为平台公钥指纹，公网 HTTPS 代理模式显式存 PUBLIC_TLS。 */
  pin: string
  /** 本机控制管道的令牌：`stop`/`status` 首个行必须带它，防止同机其它账号操作本进程。 */
  controlToken: string
  pairedAt: string
  computerName: string
}

interface Envelope {
  version: 1
  protection: "dpapi" | "plain"
  note?: string
  data: string
}

export class ConfigError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "ConfigError"
    this.code = code
  }
}

const SERVER_RE = /^wss?:\/\/[^\s/?#]+$/i
const PIN_RE = /^[0-9a-f]{64}$/

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new ConfigError("config_invalid", `配置字段 ${field} 无效，请重新配对`)
  }
  return value
}

/** 入站配置不可信：任何字段不符都要求重新配对，而不是带着半份配置上线。 */
export function parseConfig(value: unknown): DaemonConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError("config_invalid", "配置文件内容无效，请重新配对")
  }
  const record = value as Record<string, unknown>
  const server = requireString(record.server, "server", 2048)
  if (!SERVER_RE.test(server)) throw new ConfigError("config_invalid", "配置里的服务器地址无效，请重新配对")
  const pin = requireString(record.pin, "pin", 64).toLowerCase()
  if (pin === PUBLIC_TLS ? !server.startsWith("wss://") : !PIN_RE.test(pin)) throw new ConfigError("config_invalid", "配置里的平台公钥指纹无效，请重新配对")
  return {
    server,
    nodeId: requireString(record.nodeId, "nodeId", 200),
    token: requireString(record.token, "token", 4096),
    pin,
    controlToken: requireString(record.controlToken, "controlToken", 512),
    pairedAt: requireString(record.pairedAt, "pairedAt", 64),
    computerName: requireString(record.computerName, "computerName", 255),
  }
}

export interface ConfigStoreOptions {
  file: string
  protector?: Protector
  platform?: NodeJS.Platform
}

export class ConfigStore {
  private readonly protector: Protector

  constructor(private readonly options: ConfigStoreOptions) {
    this.protector = options.protector ?? createProtector(options.platform ?? process.platform)
  }

  /** 未配对返回 null；文件存在但解不开/不合规则抛错（调用方据此提示重新配对）。 */
  load(): DaemonConfig | null {
    let raw: Buffer | null
    try {
      raw = readFileIfExists(this.options.file)
    } catch {
      throw new ConfigError("config_unreadable", "本机配置无法读取，请重新配对")
    }
    if (raw === null) return null
    let envelope: Envelope
    try {
      envelope = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")) as Envelope
    } catch {
      throw new ConfigError("config_invalid", "本机配置已损坏，请重新配对")
    }
    if (!envelope || envelope.version !== 1 || typeof envelope.data !== "string") {
      throw new ConfigError("config_invalid", "本机配置已损坏，请重新配对")
    }
    if (envelope.protection !== this.protector.kind) {
      throw new ConfigError("config_invalid", "本机配置的保护方式与当前环境不符，请重新配对")
    }
    let plain: Buffer
    try {
      plain = this.protector.unprotect(Buffer.from(envelope.data, "base64"))
    } catch {
      throw new ConfigError("config_invalid", "本机配置无法解开（可能换过 Windows 账号），请重新配对")
    }
    try {
      return parseConfig(JSON.parse(plain.toString("utf8")))
    } catch (error) {
      if (error instanceof ConfigError) throw error
      throw new ConfigError("config_invalid", "本机配置已损坏，请重新配对")
    }
  }

  save(config: DaemonConfig): void {
    const plain = Buffer.from(`${JSON.stringify(parseConfig(config))}\n`, "utf8")
    const envelope: Envelope = { version: 1, protection: this.protector.kind, data: this.protector.protect(plain).toString("base64") }
    if (envelope.protection === "plain") {
      // 非 Windows 只用于测试：明文可读，明确标注，避免被误当成受保护存储。
      envelope.note = "非 Windows 测试环境：未使用 DPAPI，仅以 0600 权限保存"
    }
    writeFileAtomic(this.options.file, Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, "utf8"))
  }
}
