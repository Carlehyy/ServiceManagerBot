/**
 * 小鲁班集成的两份非密持久数据：MCP 密钥表与发送账本。
 *
 * 共同口径：
 * - 每次读写都重读磁盘，不缓存：撤销密钥、改密之后，下一次调用立即生效。
 * - 严格解析：结构、字段、类型任一不符即视为损坏。损坏时读取抛固定错误（fail closed），管理变更一律报错，
 *   绝不覆写原文件，等待人工从备份恢复。
 * - 写入统一走 atomicWriteText（同目录暂存后改名）；写前限长，不写出下次读取即判为损坏的文件。
 *
 * MCP 密钥表（xiaoluban-mcp-keys.json）：只存明文密钥的 SHA-256。每行记录签发时的连接代次与凭据版本，
 * 二者任一与当前不符，这把密钥即失效。失效由读取方按代次与版本判定，不依赖撤销时的物理删除是否成功。
 *
 * 发送账本（xiaoluban-requests.json）：
 * - requests：幂等登记。发送前先原子写入一条 pending 记录，结局回来后改成 done。同一账号重复提交同一
 *   request_id 不再发送；进程在写入结局前退出时记录停在 pending，此后同一 request_id 只会得到“结果未确认”。
 * - sends：账号级限流的发送时刻，与登记同一次写入，重启后继续生效。
 * - lastResult：每个账号最近一次已入账的结局，带连接代次。
 * 账本里只有请求编号、时间与带密钥的摘要，没有消息正文。
 */
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/atomic-write.js"
import {
  XIAOLUBAN_KEY_NAME_MAX, integrationError, isIntegrationOutcome, isIntegrationRequestId, type IntegrationOutcome,
} from "./contracts.js"

export const XIAOLUBAN_KEYS_FILE = "xiaoluban-mcp-keys.json"
export const XIAOLUBAN_LEDGER_FILE = "xiaoluban-requests.json"
/** 密钥表的行数硬上限（解析与写入共用），防止文件无限增长。 */
export const XIAOLUBAN_KEY_ROWS_MAX = 2000
const KEYS_MAX_BYTES = 1024 * 1024
const LEDGER_MAX_BYTES = 4 * 1024 * 1024
/** 解析时的数量上限只防异常文件；实际容量由服务的限额控制，且可注入，所以这里取得更宽。 */
const REQUESTS_PER_ACCOUNT_MAX = 5000
const SENDS_PER_ACCOUNT_MAX = 1000

export interface XiaolubanKeyRow {
  id: string
  accountId: number
  name: string
  /** 明文密钥的 SHA-256（十六进制）。 */
  tokenHash: string
  /** 签发时的连接代次与账号凭据版本；任一与当前不符，这把密钥即失效。 */
  generation: string
  credentialsVersion: number
  createdAt: string
}

export interface XiaolubanKeyDocument {
  version: 1
  keys: XiaolubanKeyRow[]
}

export interface XiaolubanRequestRow {
  requestId: string
  /** 登记时的连接代次：结局只回写到同一代次的“最近结果”。 */
  generation: string
  /** 请求内容的带密钥摘要（16 字节 HMAC，base64url），不是正文。 */
  digest: string
  /** pending：已登记但结局尚未写入（进行中，或进程在写入前退出）；done：结局已入账。 */
  state: "pending" | "done"
  /** 只有 done 才有值。 */
  outcome: IntegrationOutcome | null
  createdAt: number
  updatedAt: number
}

export interface XiaolubanLastResult {
  generation: string
  outcome: IntegrationOutcome
  at: string
}

export interface XiaolubanLedgerDocument {
  version: 1
  /** 按账号分组的请求记录，键是账号 ID 的十进制字符串。幂等按账号计、跨连接代次，界面测试与 MCP 共用。 */
  requests: Record<string, XiaolubanRequestRow[]>
  /** 每个账号在限流窗口内的发送时刻（毫秒时间戳）。 */
  sends: Record<string, number[]>
  /** 每个账号最近一次已入账的结局。 */
  lastResult: Record<string, XiaolubanLastResult>
}

export function emptyXiaolubanLedger(): XiaolubanLedgerDocument {
  return { version: 1, requests: {}, sends: {}, lastResult: {} }
}

const ACCOUNT_KEY = /^[1-9]\d{0,14}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const DIGEST = /^[A-Za-z0-9_-]{22}$/
const NAME_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u

function unavailable(): never {
  throw integrationError("integration_store_unavailable")
}

/** 必须是恰好包含这些字段的对象。 */
function exactFields(value: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  return Object.keys(record).length === fields.length && fields.every(field => Object.hasOwn(record, field)) ? record : null
}

function isAccountId(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1
}

function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isTime(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isName(value: unknown): value is string {
  return typeof value === "string" && Array.from(value).length >= 1 && Array.from(value).length <= XIAOLUBAN_KEY_NAME_MAX && !NAME_FORBIDDEN.test(value)
}

export function parseXiaolubanKeys(value: unknown): XiaolubanKeyDocument {
  const doc = exactFields(value, ["version", "keys"])
  if (!doc || doc.version !== 1 || !Array.isArray(doc.keys) || doc.keys.length > XIAOLUBAN_KEY_ROWS_MAX) unavailable()
  const ids = new Set<string>()
  const hashes = new Set<string>()
  const keys = (doc.keys as unknown[]).map((item) => {
    const row = exactFields(item, ["id", "accountId", "name", "tokenHash", "generation", "credentialsVersion", "createdAt"])
    if (!row || typeof row.id !== "string" || !UUID.test(row.id) || !isAccountId(row.accountId) || !isName(row.name)
      || typeof row.tokenHash !== "string" || !SHA256_HEX.test(row.tokenHash)
      || typeof row.generation !== "string" || !UUID.test(row.generation) || !isVersion(row.credentialsVersion)
      || typeof row.createdAt !== "string" || !ISO.test(row.createdAt)) unavailable()
    // 同一 ID 或同一哈希出现多行：同一明文可能命中多把密钥，按损坏处理。
    if (ids.has(row.id) || hashes.has(row.tokenHash)) unavailable()
    ids.add(row.id)
    hashes.add(row.tokenHash)
    return {
      id: row.id, accountId: row.accountId, name: row.name, tokenHash: row.tokenHash,
      generation: row.generation, credentialsVersion: row.credentialsVersion, createdAt: row.createdAt,
    }
  })
  return { version: 1, keys }
}

export function parseXiaolubanLedger(value: unknown): XiaolubanLedgerDocument {
  const doc = exactFields(value, ["version", "requests", "sends", "lastResult"])
  if (!doc || doc.version !== 1) unavailable()

  const requests: Record<string, XiaolubanRequestRow[]> = Object.create(null)
  if (!doc.requests || typeof doc.requests !== "object" || Array.isArray(doc.requests)) unavailable()
  for (const [account, rows] of Object.entries(doc.requests as Record<string, unknown>)) {
    if (!ACCOUNT_KEY.test(account) || !Array.isArray(rows) || rows.length > REQUESTS_PER_ACCOUNT_MAX) unavailable()
    const seen = new Set<string>()
    requests[account] = (rows as unknown[]).map((item) => {
      const row = exactFields(item, ["requestId", "generation", "digest", "state", "outcome", "createdAt", "updatedAt"])
      if (!row || !isIntegrationRequestId(row.requestId) || typeof row.generation !== "string" || !UUID.test(row.generation)
        || typeof row.digest !== "string" || !DIGEST.test(row.digest) || (row.state !== "pending" && row.state !== "done")
        || (row.state === "pending" ? row.outcome !== null : !isIntegrationOutcome(row.outcome))
        || !isTime(row.createdAt) || !isTime(row.updatedAt) || seen.has(row.requestId)) unavailable()
      seen.add(row.requestId)
      return {
        requestId: row.requestId, generation: row.generation, digest: row.digest, state: row.state,
        outcome: row.outcome as IntegrationOutcome | null, createdAt: row.createdAt, updatedAt: row.updatedAt,
      }
    })
  }

  const sends: Record<string, number[]> = Object.create(null)
  if (!doc.sends || typeof doc.sends !== "object" || Array.isArray(doc.sends)) unavailable()
  for (const [account, stamps] of Object.entries(doc.sends as Record<string, unknown>)) {
    if (!ACCOUNT_KEY.test(account) || !Array.isArray(stamps) || stamps.length > SENDS_PER_ACCOUNT_MAX || !stamps.every(isTime)) unavailable()
    sends[account] = stamps as number[]
  }

  const lastResult: Record<string, XiaolubanLastResult> = Object.create(null)
  if (!doc.lastResult || typeof doc.lastResult !== "object" || Array.isArray(doc.lastResult)) unavailable()
  for (const [account, item] of Object.entries(doc.lastResult as Record<string, unknown>)) {
    const row = exactFields(item, ["generation", "outcome", "at"])
    if (!ACCOUNT_KEY.test(account) || !row || typeof row.generation !== "string" || !UUID.test(row.generation)
      || !isIntegrationOutcome(row.outcome) || typeof row.at !== "string" || !ISO.test(row.at)) unavailable()
    lastResult[account] = { generation: row.generation, outcome: row.outcome, at: row.at }
  }
  return { version: 1, requests, sends, lastResult }
}

/** 读不到、不是普通文件、超过上限或不是合法 JSON，都按存储不可用处理；文件不存在返回 undefined。 */
function readDocument(file: string, maxBytes: number): unknown {
  let raw: Buffer
  try {
    const stats = statSync(file, { throwIfNoEntry: false })
    if (stats === undefined) return undefined
    if (!stats.isFile() || stats.size > maxBytes) unavailable()
    raw = readFileSync(file)
  } catch (error) {
    if (error instanceof Error && error.name === "IntegrationError") throw error
    unavailable()
  }
  if (raw.length > maxBytes) unavailable()
  try {
    return JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""))
  } catch {
    unavailable()
  }
}

function writeDocument(file: string, value: unknown, maxBytes: number, pretty: boolean): void {
  // 账本每次发送都会重写，用紧凑格式控制体积；密钥表很小，保留缩进便于人工核对。
  const text = `${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`
  if (Buffer.byteLength(text, "utf8") > maxBytes) unavailable()
  try {
    atomicWriteText(file, text, maxBytes)
  } catch {
    unavailable()
  }
}

export function loadXiaolubanKeys(dir: string): XiaolubanKeyDocument {
  const value = readDocument(path.join(dir, XIAOLUBAN_KEYS_FILE), KEYS_MAX_BYTES)
  return value === undefined ? { version: 1, keys: [] } : parseXiaolubanKeys(value)
}

export function saveXiaolubanKeys(dir: string, doc: XiaolubanKeyDocument): void {
  writeDocument(path.join(dir, XIAOLUBAN_KEYS_FILE), doc, KEYS_MAX_BYTES, true)
}

export function loadXiaolubanLedger(dir: string): XiaolubanLedgerDocument {
  const value = readDocument(path.join(dir, XIAOLUBAN_LEDGER_FILE), LEDGER_MAX_BYTES)
  return value === undefined ? emptyXiaolubanLedger() : parseXiaolubanLedger(value)
}

export function saveXiaolubanLedger(dir: string, doc: XiaolubanLedgerDocument): void {
  writeDocument(path.join(dir, XIAOLUBAN_LEDGER_FILE), doc, LEDGER_MAX_BYTES, false)
}
