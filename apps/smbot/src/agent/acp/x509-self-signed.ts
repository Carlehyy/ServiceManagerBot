/**
 * 最小 DER 编码器与 X.509 v3 自签证书：只覆盖 Daemon 接入证书用到的结构，不引第三方库。
 * 证书由平台的长期密钥自签（RSA 2048 / sha256WithRSAEncryption），到期后可以用同一把密钥再签一张，
 * 公钥指纹不变——Daemon 固定的是公钥而不是证书，续期因此不需要重新配对。
 * DER 的细节（短/长长度、INTEGER 符号位、BIT STRING 未用位、上下文标签、时间、OID）都在这里集中处理。
 */
import { createPublicKey, randomBytes, sign, type KeyObject } from "node:crypto"

/** SHA-256 with RSA（PKCS#1 v1.5）的 OID：证书与 tbsCertificate 里的签名算法都用它。 */
const OID_SHA256_WITH_RSA = "1.2.840.113549.1.1.11"
const OID_COMMON_NAME = "2.5.4.3"
const OID_BASIC_CONSTRAINTS = "2.5.29.19"
const OID_KEY_USAGE = "2.5.29.15"
const OID_EXT_KEY_USAGE = "2.5.29.37"
const OID_SUBJECT_ALT_NAME = "2.5.29.17"
const OID_SERVER_AUTH = "1.3.6.1.5.5.7.3.1"

const TAG_INTEGER = 0x02
const TAG_BIT_STRING = 0x03
const TAG_OCTET_STRING = 0x04
const TAG_NULL = 0x05
const TAG_OID = 0x06
const TAG_UTF8_STRING = 0x0c
const TAG_SEQUENCE = 0x30
const TAG_SET = 0x31
const TAG_IA5_STRING = 0x16
const TAG_UTC_TIME = 0x17
const TAG_GENERALIZED_TIME = 0x18
const TAG_BOOLEAN = 0x01

/** 内容长度：短长度一个字节；长长度按 0x81/0x82… 给出后续字节数（2048 位 RSA 的 SPKI 约 294 字节会用 0x82）。 */
function derLength(length: number): Buffer {
  if (!Number.isInteger(length) || length < 0) throw new Error("DER 长度无效")
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

/** 一个 DER TLV：标签 + 长度 + 内容。 */
export function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

export function derSequence(...items: Buffer[]): Buffer {
  return der(TAG_SEQUENCE, Buffer.concat(items))
}

export function derSet(...items: Buffer[]): Buffer {
  return der(TAG_SET, Buffer.concat(items))
}

/** 正整数：入参是无符号大端字节，按需去掉多余的 0x00 前导，最高位为 1 时补 0x00 保证正数。 */
export function derInteger(value: Buffer | number): Buffer {
  const magnitude = typeof value === "number"
    ? (() => {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("DER INTEGER 必须是非负整数")
      const bytes: number[] = []
      for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff)
      return Buffer.from(bytes.length === 0 ? [0] : bytes)
    })()
    : Buffer.from(value)
  if (magnitude.length === 0) throw new Error("DER INTEGER 不能为空")
  let start = 0
  while (start < magnitude.length - 1 && magnitude[start] === 0) start += 1
  const body = magnitude.subarray(start)
  const content = body[0]! & 0x80 ? Buffer.concat([Buffer.from([0x00]), body]) : body
  return der(TAG_INTEGER, content)
}

/** BIT STRING：unusedBits 是最后一个字节里未使用的位数（keyUsage 的 7 位有效位就是 1）。 */
export function derBitString(content: Buffer, unusedBits = 0): Buffer {
  if (!Number.isInteger(unusedBits) || unusedBits < 0 || unusedBits > 7) throw new Error("DER BIT STRING 未用位数无效")
  if (content.length === 0 && unusedBits !== 0) throw new Error("DER BIT STRING 为空时不能有未用位")
  return der(TAG_BIT_STRING, Buffer.concat([Buffer.from([unusedBits]), content]))
}

export function derOctetString(content: Buffer): Buffer {
  return der(TAG_OCTET_STRING, content)
}

export function derBoolean(value: boolean): Buffer {
  return der(TAG_BOOLEAN, Buffer.from([value ? 0xff : 0x00]))
}

export function derNull(): Buffer {
  return der(TAG_NULL, Buffer.alloc(0))
}

export function derUtf8String(text: string): Buffer {
  return der(TAG_UTF8_STRING, Buffer.from(text, "utf8"))
}

export function derIa5String(text: string): Buffer {
  // "ascii" 编码会把 0x80 以上的字符悄悄截成低 7 位，证书里就多出一个来路不明的名字。
  if (/[^\x20-\x7e]/.test(text)) throw new Error(`IA5String 只能有可打印的 ASCII 字符：${JSON.stringify(text)}`)
  return der(TAG_IA5_STRING, Buffer.from(text, "ascii"))
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0")
}

/** 时间：1950–2049 用 UTCTime（两位年份），其余用 GeneralizedTime（四位年份）。 */
export function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear()
  const rest = `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  if (Number.isNaN(year)) throw new Error("DER 时间无效")
  if (year >= 1950 && year < 2050) return der(TAG_UTC_TIME, Buffer.from(`${pad2(year % 100)}${rest}`, "ascii"))
  return der(TAG_GENERALIZED_TIME, Buffer.from(`${year.toString().padStart(4, "0")}${rest}`, "ascii"))
}

function base128(value: number): number[] {
  const bytes = [value & 0x7f]
  for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) bytes.unshift((rest & 0x7f) | 0x80)
  return bytes
}

/** 对象标识符，例如 1.2.840.113549.1.1.11。 */
export function derOid(dotted: string): Buffer {
  const parts = dotted.split(".").map((part) => (/^(0|[1-9]\d*)$/.test(part) ? Number(part) : Number.NaN))
  const [first, second] = parts
  if (parts.length < 2 || parts.some((part) => !Number.isSafeInteger(part)) || first === undefined || second === undefined) {
    throw new Error(`DER OID 无效：${dotted}`)
  }
  if (first > 2 || (first < 2 && second >= 40)) throw new Error(`DER OID 无效：${dotted}`)
  const body = [40 * first + second]
  for (const part of parts.slice(2)) body.push(...base128(part))
  return der(TAG_OID, Buffer.from(body))
}

/** 上下文标签 [n] EXPLICIT：内容本身是完整的 TLV。 */
export function derExplicit(tagNumber: number, content: Buffer): Buffer {
  if (!Number.isInteger(tagNumber) || tagNumber < 0 || tagNumber > 30) throw new Error("DER 上下文标签无效")
  return der(0xa0 | tagNumber, content)
}

/** 上下文标签 [n] IMPLICIT：内容直接替换原类型的内容字节（SAN 的 dNSName / iPAddress 就是这样编码的）。 */
export function derImplicit(tagNumber: number, content: Buffer): Buffer {
  if (!Number.isInteger(tagNumber) || tagNumber < 0 || tagNumber > 30) throw new Error("DER 上下文标签无效")
  return der(0x80 | tagNumber, content)
}

/** IPv4 点分十进制：四段 0–255，不允许前导 0。 */
export function ipv4Bytes(address: string): Buffer | null {
  const parts = address.trim().split(".")
  if (parts.length !== 4) return null
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null
    const value = Number(part)
    if (value > 255) return null
    bytes.push(value)
  }
  return Buffer.from(bytes)
}

/**
 * IPv6 展开成 16 字节：处理 `::` 压缩（至多一处、至少省掉一组）与结尾的 IPv4 写法（如 ::ffff:192.168.1.1）。
 * 不合法时返回 null。
 */
export function ipv6Bytes(address: string): Buffer | null {
  const text = address.trim().replace(/^\[|\]$/g, "")
  if (text === "" || /[^0-9a-fA-F:.]/.test(text)) return null
  const halves = text.split("::")
  if (halves.length > 2) return null
  const compressed = halves.length === 2
  const head = halves[0] === "" ? [] : halves[0]!.split(":")
  const tail = !compressed || halves[1] === "" ? [] : halves[1]!.split(":")
  const all = [...head, ...tail]
  if (all.some((part) => part === "")) return null
  // 点分 IPv4 占两组：按组数而不是段数计，否则 `1:2:3:4:5:6:1.2.3.4` 这种不压缩的写法会被当成少一组。
  const groupCount = all.reduce((count, part) => count + (part.includes(".") ? 2 : 1), 0)
  if (compressed ? groupCount > 7 : groupCount !== 8) return null
  // 点分 IPv4 只能出现在整个地址的末尾。
  if (all.some((part, index) => part.includes(".") && index !== all.length - 1)) return null

  const groups: number[] = []
  for (const [index, part] of all.entries()) {
    if (part.includes(".")) {
      const bytes = ipv4Bytes(part)
      if (bytes === null) return null
      groups.push((bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!)
      if (index !== all.length - 1) return null
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null
    groups.push(Number.parseInt(part, 16))
  }
  const missing = 8 - groups.length
  if (compressed ? missing < 1 : missing !== 0) return null
  const full = compressed ? [...groups.slice(0, head.length), ...Array<number>(missing).fill(0), ...groups.slice(head.length)] : groups
  const bytes = Buffer.alloc(16)
  full.forEach((group, index) => bytes.writeUInt16BE(group, index * 2))
  return bytes
}

/** IPv6 的规范文本形式（小写、最长零段压缩），用于比较证书覆盖的名字，避免同一地址出现多种写法。 */
export function canonicalIpv6(address: string): string | null {
  const bytes = ipv6Bytes(address)
  if (bytes === null) return null
  const groups = Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2))
  let bestStart = -1
  let bestLength = 0
  for (let index = 0; index < groups.length;) {
    if (groups[index] !== 0) {
      index += 1
      continue
    }
    let end = index
    while (end < groups.length && groups[end] === 0) end += 1
    if (end - index > bestLength) {
      bestStart = index
      bestLength = end - index
    }
    index = end
  }
  const hex = groups.map((group) => group.toString(16))
  if (bestLength < 2) return hex.join(":")
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`
}

export interface SelfSignedSpec {
  /** 平台长期私钥：PKCS#8 PEM 或 KeyObject；证书只是这把公钥的自签证明。 */
  privateKey: string | KeyObject
  dns?: string[]
  ip?: string[]
  /** 签发时刻：notBefore 回退一天，notAfter 按 validityDays 前推。 */
  now?: Date
  validityDays?: number
}

export interface SelfSignedCertificate {
  der: Buffer
  notBefore: Date
  notAfter: Date
}

/** 去掉毫秒：DER 里的时间是秒精度，返回的日期要与证书里的一致。 */
function seconds(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 1000) * 1000)
}

/** 自签一张 X.509 v3 证书：CA:TRUE、签发服务器证书所需的 keyUsage、serverAuth 与全部名字的 SAN。 */
export function selfSignedCertificate(spec: SelfSignedSpec): SelfSignedCertificate {
  const validityDays = spec.validityDays ?? 365
  if (!Number.isInteger(validityDays) || validityDays < 1 || validityDays > 3650) throw new Error("证书有效期必须是 1 到 3650 天")
  const now = spec.now ?? new Date()
  if (Number.isNaN(now.getTime())) throw new Error("证书签发时间无效")
  const dns = spec.dns ?? []
  const ip = spec.ip ?? []
  const commonName = dns[0] ?? ip[0] ?? "ServiceManagerBot"
  const notBefore = seconds(new Date(now.getTime() - 86_400_000))
  const notAfter = seconds(new Date(now.getTime() + validityDays * 86_400_000))

  const { privateKey } = spec
  const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" })

  const algorithm = derSequence(derOid(OID_SHA256_WITH_RSA), derNull())
  const subject = derSequence(derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8String(commonName))))
  // keyUsage：digitalSignature(0) | keyEncipherment(2) | keyCertSign(5) | cRLSign(6)，7 位有效、1 位未用。
  const keyUsage = Buffer.from([0xa6])

  const generalNames: Buffer[] = [
    ...dns.map((name) => derImplicit(2, Buffer.from(name, "ascii"))),
    ...ip.map((address) => {
      const bytes = ipv4Bytes(address) ?? ipv6Bytes(address)
      if (bytes === null) throw new Error(`证书里的 IP 地址无效：${address}`)
      return derImplicit(7, bytes)
    }),
  ]
  const extensions: Buffer[] = [
    derSequence(derOid(OID_BASIC_CONSTRAINTS), derBoolean(true), derOctetString(derSequence(derBoolean(true)))),
    derSequence(derOid(OID_KEY_USAGE), derBoolean(true), derOctetString(derBitString(keyUsage, 1))),
    derSequence(derOid(OID_EXT_KEY_USAGE), derOctetString(derSequence(derOid(OID_SERVER_AUTH)))),
    ...(generalNames.length === 0
      ? []
      : [derSequence(derOid(OID_SUBJECT_ALT_NAME), derOctetString(derSequence(...generalNames)))]),
  ]

  // 序列号随机、正数；最高位清零后仍是随机的 128 位，DER 编码负责补 0x00 前导。
  const serial = randomBytes(16)
  serial[0] = serial[0]! & 0x7f
  if (serial.every((byte) => byte === 0)) serial[serial.length - 1] = 1

  const tbs = derSequence(
    derExplicit(0, derInteger(2)),
    derInteger(serial),
    algorithm,
    subject,
    derSequence(derTime(notBefore), derTime(notAfter)),
    subject,
    spki,
    derExplicit(3, derSequence(...extensions)),
  )
  // RSA 私钥 + sha256：crypto.sign 默认用 PKCS#1 v1.5，与 sha256WithRSAEncryption 一致。
  const signature = sign("sha256", tbs, privateKey)
  const derBytes = derSequence(tbs, algorithm, derBitString(signature))
  return { der: derBytes, notBefore, notAfter }
}
