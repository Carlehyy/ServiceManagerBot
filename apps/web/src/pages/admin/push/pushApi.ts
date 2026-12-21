/**
 * 消息推送 API（/api/admin/message-push/**）。
 *
 * 契约（与后端 apps/smbot/src/message-push/service.ts + chat/sender.ts 对齐）：
 * - GET  /message-push/recipients?query=  => { employees:[{name,employeeNo,account,department}], truncated }
 *   department 只用于界面区分同名人员，不参与身份核验。
 * - POST /message-push/preview  {recipient, document} => { confirmation, expiresAt, recipient, text,
 *   mode, totalChunks, parts:string[] }；expiresAt 线上为 ISO 字符串（兼容 epoch 毫秒）。
 *   parts 为逐分片线上原文：多分片含 "(i/n)\n" 前缀，单分片恰为正文本身（恒返回、非可选）。
 * - POST /message-push/send     {confirmation}         => { mode, status, sentChunks, totalChunks, code? }；
 *   无效 / 过期 / 重放的 confirmation 以结构化 HTTP 错误（{error, code}）返回。
 * - POST /message-push/directory/lookup {accounts}      => { employees:[{name,employeeNo,account,department}],
 *   unresolved:string[] }；按 WeLink 账号批量解析姓名/部门（只读目录、不发消息），目录不可用 503。
 * - 密钥：GET/POST /message-push/keys、PATCH/DELETE /message-push/keys/:id；
 *   GET 返回 {keys, enabled}，未启用入口时仅可查询和撤销；PATCH 不接受名称。
 * HTTP 错误体统一 { error, code }；401 与 lib/api.ts 一致派发全局 smbot:unauthorized。
 * 请求语义沿用 sessionsApi：自带 AbortSignal 支持，响应做防御性归一化，不信任后端形状。
 * 归一化只收敛类型、不「修复」语义：mode / totalChunks 等异常形状原样保留（'unknown' / 0），
 * 由 pushFlow 的预览完整性校验拦截并禁止发送，绝不静默回退成看似可用的默认值。
 */
import { ApiError } from '@/lib/api'

export type PushMode = 'outbox' | 'gateway'
/** 服务端 mode 归一化结果：未知形状保留为 'unknown'（预览侧禁止发送，发送结果侧按未知口径展示）。 */
export type PushResponseMode = PushMode | 'unknown'
export type PushSendStatus = 'submitted' | 'partial' | 'not_submitted' | 'unknown'
export type PushKeyScope = 'all' | 'whitelist'

export interface PushEmployee { name: string; employeeNo: string; account: string; department: string }
export interface PushRecipientResult { employees: PushEmployee[]; truncated: boolean }
export interface PushPreview {
  confirmation: string
  expiresAt: number
  recipient: PushEmployee
  text: string
  /** 逐分片线上原文（多分片含 "(i/n)\n" 前缀，单分片恰为正文）；空数组表示服务端未提供 → 禁止发送。 */
  parts: string[]
  mode: PushResponseMode
  totalChunks: number
}
export interface PushSendResult {
  mode: PushResponseMode
  status: PushSendStatus
  sentChunks: number
  totalChunks: number
  code?: string
}
export interface PushKey {
  id: string
  name: string
  scope: PushKeyScope
  recipients: string[]
  createdAt: string
}
export interface PushKeyList { keys: PushKey[]; enabled: boolean }
export interface PushKeyDraft {
  name: string
  scope: PushKeyScope
  recipients: string[]
  confirmAll?: boolean
}
/** PATCH 契约只允许调整范围与白名单（confirmAll 仅为全员二次确认），名称不可修改。 */
export interface PushKeyScopeDraft {
  scope: PushKeyScope
  recipients: string[]
  confirmAll?: boolean
}

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return 0
}
const resultCount = (v: unknown): number => {
  if (typeof v !== 'number' && !(typeof v === 'string' && v.trim())) return -1
  const n = Number(v)
  return Number.isInteger(n) ? n : -1
}
const bool = (v: unknown): boolean => v === true
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** 过期时间兼容两种线上形态：epoch 毫秒（number）或 ISO 字符串，统一归一成 epoch 毫秒。 */
const epochMs = (v: unknown): number => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v)
    if (Number.isFinite(n) && v.trim() !== '') return n
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

async function requestJson(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Obj> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch('/api/admin' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', signal })
  const text = await res.text()
  let data: unknown = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  if (res.status === 401) window.dispatchEvent(new Event('smbot:unauthorized'))
  const payload = isObj(data) ? data : null
  if (!res.ok) {
    const code = str(payload?.code) || undefined
    throw new ApiError(str(payload?.error) || str(payload?.reason) || `HTTP ${res.status}`, res.status, code)
  }
  if (!payload) throw new ApiError('消息推送接口返回了非 JSON 数据', res.status)
  return payload
}

function normalizeEmployee(v: unknown): PushEmployee {
  const o = isObj(v) ? v : {}
  return { name: str(o.name), employeeNo: str(o.employeeNo), account: str(o.account), department: str(o.department) }
}

function normalizeMode(v: unknown): PushResponseMode {
  return v === 'outbox' || v === 'gateway' ? v : 'unknown'
}

function normalizeSendStatus(v: unknown): PushSendStatus {
  return v === 'submitted' || v === 'partial' || v === 'not_submitted' ? v : 'unknown'
}

function normalizeKey(v: unknown): PushKey {
  const o = isObj(v) ? v : {}
  return {
    id: str(o.id),
    name: str(o.name),
    scope: o.scope === 'all' ? 'all' : 'whitelist',
    recipients: list(o.recipients).map(str).filter(Boolean),
    createdAt: str(o.createdAt),
  }
}

/** 通讯录检索：姓名 / 工号 / WeLink 账号。空关键词直接拒绝（不发请求）。 */
export async function searchPushRecipients(query: string, signal?: AbortSignal): Promise<PushRecipientResult> {
  const q = query.trim()
  if (!q) return { employees: [], truncated: false }
  const raw = await requestJson('GET', `/message-push/recipients?query=${encodeURIComponent(q)}`, undefined, signal)
  return {
    employees: list(raw.employees).map(normalizeEmployee).filter(e => e.account || e.employeeNo || e.name),
    truncated: bool(raw.truncated),
  }
}

/** 批量按 WeLink 账号解析的结果：查到的给姓名/部门；查不到（离职、无完整账号）的原样放在 unresolved。 */
export interface PushLookupResult { employees: PushEmployee[]; unresolved: string[] }

/**
 * 批量按账号取姓名/部门（消息网关页展示用；服务端内存缓存约 5 分钟、不落盘）。
 * 一次最多 500 个账号；目录不可用以 503 directory_unavailable 返回，由调用方回落为只显示工号。
 */
export async function lookupPushAccounts(accounts: string[], signal?: AbortSignal): Promise<PushLookupResult> {
  const raw = await requestJson('POST', '/message-push/directory/lookup', { accounts }, signal)
  return {
    employees: list(raw.employees).map(normalizeEmployee).filter(e => e.account),
    unresolved: list(raw.unresolved).map(str).filter(Boolean),
  }
}

/** 员工目录登录状态（服务端只返回状态与登录页地址，绝不返回 Cookie）。 */
export type DirectoryLoginState =
  | { status: 'idle' }
  | { status: 'waiting'; loginUrl: string; startedAt: string }
  | { status: 'done'; account: string | null; finishedAt: string }
  | { status: 'failed'; error: string; finishedAt: string }

function normalizeDirectoryLogin(raw: Obj): DirectoryLoginState {
  const status = str(raw.status)
  if (status === 'waiting') return { status, loginUrl: str(raw.loginUrl), startedAt: str(raw.startedAt) }
  if (status === 'done') return { status, account: str(raw.account) || null, finishedAt: str(raw.finishedAt) }
  if (status === 'failed') return { status, error: str(raw.error) || '登录失败', finishedAt: str(raw.finishedAt) }
  return { status: 'idle' }
}

/** 查询员工目录登录状态。 */
export async function getDirectoryLogin(): Promise<DirectoryLoginState> {
  return normalizeDirectoryLogin(await requestJson('GET', '/message-push/directory/login'))
}

/** 发起员工目录登录（浏览器 SSO + 服务端长轮询）；已在等待时返回当前状态。 */
export async function startDirectoryLogin(): Promise<DirectoryLoginState> {
  return normalizeDirectoryLogin(await requestJson('POST', '/message-push/directory/login', {}))
}

/** 取消正在等待的登录。 */
export async function cancelDirectoryLogin(): Promise<DirectoryLoginState> {
  return normalizeDirectoryLogin(await requestJson('DELETE', '/message-push/directory/login'))
}

/** 生成纯文本预览与一次性发送凭据；document 只传受限 doc JSON，不传 HTML。 */
export async function createPushPreview(input: { recipient: string; document: unknown }, signal?: AbortSignal): Promise<PushPreview> {
  const raw = await requestJson('POST', '/message-push/preview', input, signal)
  const recipientRaw = isObj(raw.recipient) ? raw.recipient : {}
  return {
    confirmation: str(raw.confirmation),
    expiresAt: epochMs(raw.expiresAt),
    recipient: normalizeEmployee(recipientRaw),
    text: str(raw.text),
    parts: list(raw.parts).map(str).filter(Boolean),
    mode: normalizeMode(raw.mode),
    // 保留原始计数（缺失/异常为 0），由 previewIntegrityError 拦截，不静默回退成 1。
    totalChunks: num(raw.totalChunks),
  }
}

/** 用一次性凭据确认发送。错误 / 超时由调用方显式处理，不做自动重发。 */
export async function sendPush(confirmation: string, signal?: AbortSignal): Promise<PushSendResult> {
  const raw = await requestJson('POST', '/message-push/send', { confirmation }, signal)
  return {
    mode: normalizeMode(raw.mode),
    status: normalizeSendStatus(raw.status),
    sentChunks: resultCount(raw.sentChunks),
    totalChunks: resultCount(raw.totalChunks),
    code: str(raw.code) || undefined,
  }
}

/** 仅登录账号自己的密钥列表，以及当前监听是否启用了专用 MCP 入口。 */
export async function listPushKeys(signal?: AbortSignal): Promise<PushKeyList> {
  const raw = await requestJson('GET', '/message-push/keys', undefined, signal)
  return { keys: list(raw.keys).map(normalizeKey).filter(k => k.id), enabled: bool(raw.enabled) }
}

/** 签发新密钥；明文 token 只在本次响应里出现一次，由调用方在弹窗内展示。 */
export async function createPushKey(draft: PushKeyDraft, signal?: AbortSignal): Promise<{ key: PushKey; token: string }> {
  const raw = await requestJson('POST', '/message-push/keys', draft, signal)
  const keyRaw = isObj(raw.key) ? raw.key : raw
  return { key: normalizeKey(keyRaw), token: str(raw.token) }
}

/** 调整范围与白名单（契约不接受名称修改）；切换到全员需 confirmAll。 */
export async function updatePushKey(id: string, draft: PushKeyScopeDraft, signal?: AbortSignal): Promise<PushKey> {
  const raw = await requestJson('PATCH', `/message-push/keys/${encodeURIComponent(id)}`, draft, signal)
  return normalizeKey(isObj(raw.key) ? raw.key : raw)
}

/** 撤销密钥：不可恢复，使用该密钥的推送会立即失败。 */
export async function deletePushKey(id: string, signal?: AbortSignal): Promise<void> {
  await requestJson('DELETE', `/message-push/keys/${encodeURIComponent(id)}`, undefined, signal)
}
