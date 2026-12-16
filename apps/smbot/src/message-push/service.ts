import { createHash, randomBytes } from "node:crypto"
import { recordAdminAudit } from "../admin/audit.js"
import type { DirectedPushResult, DirectedPushStop, Messenger } from "../chat/sender.js"
import { normalizePersonId } from "../validators.js"
import type { Employee, EmployeeDirectoryProvider, EmployeeLookup, EmployeeSearch } from "./types.js"
import { PushError } from "./errors.js"
import { documentToMessage, validateMessageText } from "./text.js"

export type PushGrant = { scope: "all" } | { scope: "whitelist"; recipients: readonly string[] }
export type PushSource = { type: "web" | "mcp"; id: string; check: () => PushGrant | null }
export type WebPushSource = PushSource & { type: "web"; sessionToken: string }
export type PushMode = "outbox" | "gateway"
export type MessagePushResult = DirectedPushResult & {
  mode: PushMode
  status: "submitted" | "partial" | "not_submitted"
}

interface PendingConfirmation {
  id: string
  operator: string
  recipient: Employee
  text: string
  expiresAt: number
  timer: NodeJS.Timeout
}

const CONFIRMATION_TTL = 3 * 60_000
const MAX_CONFIRMATIONS = 512
const REQUEST_TTL = 24 * 60 * 60_000
const MAX_REQUESTS = 50_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function allows(grant: PushGrant, account: string): boolean {
  return grant.scope === "all" || grant.recipients.includes(account)
}

function sessionKey(source: WebPushSource): string {
  return createHash("sha256").update(source.sessionToken).digest("hex")
}

function checkedGrant(source: PushSource): PushGrant | null {
  try { return source.check() } catch { return null }
}

function requireGrant(source: PushSource): PushGrant {
  const grant = checkedGrant(source)
  if (!grant) throw new PushError(401, "source_revoked", "登录会话或密钥已失效")
  return grant
}

function requireAccount(input: unknown): string {
  const account = normalizePersonId(input)
  if (!account || account !== input) throw new PushError(400, "invalid_recipient", "请选择一个完整的 WeLink 员工账号")
  return account
}

export class MessagePushService {
  readonly directory: EmployeeDirectoryProvider
  private readonly confirmations = new Map<string, PendingConfirmation>()
  private readonly requests = new Map<string, number>()
  private nextRequestSweep = 0

  constructor(private readonly opts: {
    baseDir: string
    mode: PushMode
    messenger: Messenger
    directory: EmployeeDirectoryProvider
    now?: () => number
  }) {
    this.directory = opts.directory
  }

  async search(query: unknown, source: PushSource): Promise<EmployeeSearch> {
    const grant = requireGrant(source)
    const allowed = grant.scope === "all" ? null : new Set(grant.recipients)
    return this.directory.search(query, (account) => allowed === null || allowed.has(account))
  }

  /**
   * 批量解析 WeLink 账号的姓名/部门（消息路由页展示用）：只要来源仍有效即可，与推送范围无关——
   * 这里只读目录、不发消息、不落盘、不审计。目录实现没有批量接口时逐个按账号核验回落。
   */
  async lookup(accounts: readonly string[], source: PushSource): Promise<EmployeeLookup> {
    requireGrant(source)
    if (this.directory.lookup) return this.directory.lookup(accounts)
    const employees: Employee[] = []
    const unresolved: string[] = []
    for (const raw of new Set(accounts)) {
      const employee = await this.directory.find(raw)
      if (employee) employees.push(employee)
      else unresolved.push(raw)
    }
    return { employees, unresolved }
  }

  async previewWeb(input: { recipient: unknown; document: unknown }, source: WebPushSource) {
    const grant = requireGrant(source)
    const recipient = await this.verifyEmployee(requireAccount(input.recipient), grant)
    const text = documentToMessage(input.document)
    const key = sessionKey(source)
    if (!this.confirmations.has(key) && this.confirmations.size >= MAX_CONFIRMATIONS) {
      throw new PushError(503, "preview_busy", "待确认预览过多，请稍后再试")
    }
    this.clearConfirmation(key)
    const id = randomBytes(24).toString("base64url")
    const expiresAt = this.now() + CONFIRMATION_TTL
    const timer = setTimeout(() => this.clearConfirmation(key), CONFIRMATION_TTL)
    timer.unref()
    this.confirmations.set(key, { id, operator: source.id, recipient, text, expiresAt, timer })
    const parts = this.opts.messenger.directedPushParts(text)
    return { confirmation: id, expiresAt: new Date(expiresAt).toISOString(), recipient, text, mode: this.opts.mode, totalChunks: parts.length, parts }
  }

  async sendWeb(confirmation: unknown, source: WebPushSource): Promise<MessagePushResult> {
    requireGrant(source)
    if (typeof confirmation !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(confirmation)) {
      throw new PushError(400, "confirmation_required", "请先核对预览并确认发送")
    }
    const key = sessionKey(source)
    const pending = this.confirmations.get(key)
    if (!pending || pending.id !== confirmation || pending.operator !== source.id || pending.expiresAt <= this.now()) {
      throw new PushError(409, "confirmation_invalid", "预览已过期、已使用或不属于当前登录，请重新预览")
    }
    // 在第一个 await 前消费确认；即使发送结果不明，也不能重放这次确认。
    this.clearConfirmation(key)
    return this.dispatch(pending.recipient, pending.text, source)
  }

  async sendMcp(input: { recipient: unknown; text: unknown; confirm: unknown; requestId: unknown }, source: PushSource): Promise<MessagePushResult> {
    if (source.type !== "mcp") throw new PushError(403, "invalid_source", "此操作仅允许使用消息推送密钥")
    const grant = requireGrant(source)
    if (input.confirm !== true) throw new PushError(400, "confirmation_required", "发送前必须明确确认收件人和正文")
    if (typeof input.requestId !== "string" || !UUID.test(input.requestId)) {
      throw new PushError(400, "invalid_request_id", "request_id 必须是 UUID")
    }
    const account = requireAccount(input.recipient)
    const text = validateMessageText(input.text)
    const key = `${source.id}:${input.requestId.toLowerCase()}`
    this.reserveRequest(key)
    try {
      let recipient: Employee
      try {
        recipient = await this.verifyEmployee(account, grant)
      } catch (error) {
        this.audit(source, account, text.length, {
          mode: this.opts.mode, status: "not_submitted", sentChunks: 0, totalChunks: this.opts.messenger.directedPushParts(text).length,
        }, error instanceof PushError ? error.code : "send_failed")
        throw error
      }
      return await this.dispatch(recipient, text, source)
    } finally {
      this.requests.set(key, this.now() + REQUEST_TTL)
    }
  }

  private async verifyEmployee(account: string, grant: PushGrant): Promise<Employee> {
    if (!allows(grant, account)) throw new PushError(403, "recipient_out_of_scope", "收件人不在当前密钥的允许范围内")
    const employee = await this.directory.find(account)
    if (!employee) throw new PushError(404, "recipient_unavailable", "收件人不在在职员工目录中")
    return employee
  }

  private async checkRecipient(expected: Employee, source: PushSource): Promise<DirectedPushStop | null> {
    const grant = checkedGrant(source)
    if (!grant) return "source_revoked"
    if (!allows(grant, expected.account)) return "recipient_out_of_scope"
    try {
      const current = await this.directory.find(expected.account)
      if (!current) return "recipient_unavailable"
      if (current.employeeNo !== expected.employeeNo || current.name !== expected.name) return "recipient_changed"
    } catch {
      return "directory_unavailable"
    }
    return null
  }

  private async dispatch(recipient: Employee, text: string, source: PushSource): Promise<MessagePushResult> {
    const delivery = await this.opts.messenger.sendDirectedPush(text, recipient.account, () => this.checkRecipient(recipient, source))
    const status = !delivery.code ? "submitted" : delivery.sentChunks > 0 ? "partial" : "not_submitted"
    const result: MessagePushResult = { ...delivery, mode: this.opts.mode, status }
    this.audit(source, recipient.account, text.length, result, result.code)
    return result
  }

  private audit(source: PushSource, account: string, length: number, result: MessagePushResult, code?: string): void {
    recordAdminAudit({
      baseDir: this.opts.baseDir,
      operator: `${source.type}:${source.id}`,
      category: "对外派发",
      action: "message_push",
      target: `***${account.slice(-4)}`,
      scope: `模式=${result.mode}；正文 ${length} 字；状态=${result.status}；分片=${result.sentChunks}/${result.totalChunks}${code ? `；原因=${code}` : ""}`,
      allowed: result.status === "submitted",
    })
  }

  private reserveRequest(key: string): void {
    const now = this.now()
    if (now >= this.nextRequestSweep) {
      for (const [id, expiry] of this.requests) if (expiry <= now) this.requests.delete(id)
      this.nextRequestSweep = now + 60_000
    }
    const previous = this.requests.get(key)
    if (previous !== undefined && previous > now) {
      throw new PushError(409, "duplicate_request", "该请求已处理或正在处理，请勿重发")
    }
    if (previous === undefined && this.requests.size >= MAX_REQUESTS) {
      throw new PushError(503, "push_busy", "消息请求过多，请稍后再提交新请求")
    }
    this.requests.set(key, Infinity)
  }

  private clearConfirmation(key: string): void {
    const pending = this.confirmations.get(key)
    if (pending) clearTimeout(pending.timer)
    this.confirmations.delete(key)
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }
}
