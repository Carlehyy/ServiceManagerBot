/**
 * 在线员工目录：W3 找人搜索接口（ai.huawei.com）。
 *
 * - 只用登录 Cookie 鉴权。Cookie 存 eabot_config/smbot_w3_cookie.txt（gitignored 运行态），
 *   每次请求重读，替换文件立即生效；接口不需要 Referer，也不带任何其它凭据。
 * - 只查在职人员（dismission_flag:"N"）。返回记录只取姓名、工号、WeLink 账号与部门四项
 *   （部门只用于界面区分同名人员），其余字段（手机号、邮箱等）一律丢弃：不落盘、不进日志、不回给调用方。
 * - 任何失败（Cookie 缺失或失效、HTTP 非 200、非 JSON、status 非 success、超时、网络错误）
 *   都抛 503 directory_unavailable，失败结果不缓存：预览与发送前逐片复核每次实时查询，检索在缓存未命中时实时查询。
 *   登录失效时先交给 renew() 静默换新 Cookie，成功就重试一次；换新失败才按不可用处理。
 * - 检索词被通讯录判为敏感词（status:"fail" + error_code:"Error.001"）时抛 400 query_rejected；
 *   status:"success" 但没有结果列表时按「无匹配」处理。
 * - 检索结果做 30 秒内存缓存（上限 500 条），请求并发上限 5；按账号核验（find）每次都重新查询，
 *   保证预览与发送之间的复核看到的是最新状态。
 * - 批量解析（lookup，消息路由页展示姓名/部门用）：逐个账号在线查询，结果连同「查无此人」
 *   内存缓存 5 分钟（上限 5000 个账号）；目录故障整体抛 503 且不缓存，已查到的结果随缓存保留。
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME } from "../paths.js"
import { normalizePersonId } from "../validators.js"
import { isRecord, PushError } from "./errors.js"
import type { Employee, EmployeeDirectoryProvider, EmployeeLookup, EmployeeSearch } from "./types.js"

export const W3_COOKIE_FILE = "smbot_w3_cookie.txt"
export const W3_DIRECTORY_URL = "https://ai.huawei.com/unisearch/isp_unisearch__employee"

const APP_ID = "S007019"
const TENANT_ID = "82eb927a-cc3e-11f0-bfad-02550c0b308d"
const ORIGIN = "https://ai.huawei.com"
const PAGE_SIZE = 20
const RESULT_LIMIT = 20
const QUERY_MIN = 2
const QUERY_MAX = 80
const NAME_MAX = 100
const EMPLOYEE_NO = /^[a-z0-9-]{1,32}$/
const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_CACHE_TTL_MS = 30_000
const CACHE_MAX = 500
const DEFAULT_MAX_CONCURRENT = 5
const DEFAULT_LOOKUP_TTL_MS = 5 * 60_000
const LOOKUP_CACHE_MAX = 5_000

const COOKIE_MISSING = "员工目录未配置登录 Cookie，请联系维护人员"
const AUTH_EXPIRED = "员工目录登录已失效，请重新获取 Cookie"
const UNAVAILABLE = "员工目录暂不可用，请稍后再试"

export interface W3EmployeeDirectoryOptions {
  baseDir: string
  /** 接口地址；隔离验收指向本地桩服务。 */
  url?: string
  /** Cookie 文件路径；默认 <baseDir>/eabot_config/smbot_w3_cookie.txt。 */
  cookieFile?: string
  timeoutMs?: number
  cacheTtlMs?: number
  /** 批量解析结果（含查无此人）的缓存时长，默认 5 分钟；0 表示不缓存。 */
  lookupTtlMs?: number
  maxConcurrent?: number
  fetch?: typeof globalThis.fetch
  now?: () => number
  /** 目录不可用时记一条原因（不含 Cookie、检索词与响应内容）。 */
  onUnavailable?: (reason: string) => void
  /** 登录失效时静默换新 Cookie；返回 true 表示已换新，调用方重读 Cookie 后重试一次。 */
  renew?: () => Promise<boolean>
}

interface DirectoryPage {
  rows: Employee[]
  total: number | null
  /** 接口本页返回的原始记录数（未裁剪、未按范围过滤）。 */
  rowCount: number
}

function searchKey(text: string): string {
  return text.normalize("NFKC").trim().toLowerCase()
}

/** Cookie 头字符串归一：允许带 `Cookie:` 前缀与换行。 */
export function normalizeCookieHeader(raw: string): string {
  return raw.replace(/^\s*cookie\s*:/i, "").replace(/[\r\n]+/g, " ").trim()
}

/** 只保留能安全展示与核验的字段；姓名、工号、账号任一缺失或非法都整条丢弃。部门只用于展示，非法时置空。 */
function toEmployee(row: unknown): Employee | null {
  if (!isRecord(row)) return null
  const name = typeof row.employee_cn_name === "string" ? row.employee_cn_name.trim() : ""
  const employeeNo = typeof row.empNumber === "string" ? row.empNumber.normalize("NFKC").trim() : ""
  const account = normalizePersonId(row.w3_account) ?? normalizePersonId(row.welink_id)
  if (!name || name.length > NAME_MAX || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(name)) return null
  if (!EMPLOYEE_NO.test(employeeNo.toLowerCase()) || !account) return null
  const department = typeof row.department_name === "string" ? row.department_name.trim() : ""
  const safeDepartment = department.length <= NAME_MAX && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(department) ? department : ""
  return { name, employeeNo, account, department: safeDepartment }
}

export class W3EmployeeDirectory implements EmployeeDirectoryProvider {
  private readonly url: string
  private readonly cookieFile: string
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly lookupTtlMs: number
  private readonly maxConcurrent: number
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private readonly onUnavailable?: (reason: string) => void
  private readonly renew?: () => Promise<boolean>
  private readonly cache = new Map<string, { expiresAt: number; page: DirectoryPage }>()
  /** 批量解析缓存：账号 → 员工（null=查无此人）。 */
  private readonly known = new Map<string, { expiresAt: number; employee: Employee | null }>()
  private readonly inflight = new Map<string, Promise<DirectoryPage>>()
  private readonly waiting: Array<() => void> = []
  private active = 0

  constructor(opts: W3EmployeeDirectoryOptions) {
    this.url = opts.url ?? W3_DIRECTORY_URL
    this.cookieFile = opts.cookieFile ?? path.join(opts.baseDir, CONFIG_DIR_NAME, W3_COOKIE_FILE)
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.lookupTtlMs = opts.lookupTtlMs ?? DEFAULT_LOOKUP_TTL_MS
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)
    this.fetchImpl = opts.fetch ?? globalThis.fetch
    this.now = opts.now ?? Date.now
    this.onUnavailable = opts.onUnavailable
    this.renew = opts.renew
  }

  async search(query: unknown, allowed: (account: string) => boolean): Promise<EmployeeSearch> {
    const key = typeof query === "string" && query.length <= QUERY_MAX ? searchKey(query) : ""
    if (key.length < QUERY_MIN || key.length > QUERY_MAX) {
      throw new PushError(400, "invalid_query", "请输入至少 2 个字符的姓名、工号或完整 WeLink 账号")
    }
    const page = await this.load(`search:${key}`, String(query).normalize("NFKC").trim(), true)
    const inScope = page.rows.filter((employee) => allowed(employee.account))
    // 工号和账号只做完整匹配：精确命中时只返回精确结果，其余按接口相关度返回。
    const exact = inScope.filter((employee) => employee.account === key || searchKey(employee.employeeNo) === key)
    if (exact.length) return { employees: exact.map((employee) => ({ ...employee })), truncated: false }
    const employees = inScope.slice(0, RESULT_LIMIT).map((employee) => ({ ...employee }))
    // 截断只反映「目录里还有更多匹配」，与当前密钥范围无关，不泄露范围内的人数。
    return { employees, truncated: page.total !== null && page.total > page.rowCount }
  }

  async find(account: unknown): Promise<Employee | null> {
    const normalized = normalizePersonId(account)
    if (!normalized) return null
    const page = await this.load(`find:${normalized}`, normalized, false)
    const employee = page.rows.find((row) => row.account === normalized)
    return employee ? { ...employee } : null
  }

  /**
   * 批量按 WeLink 账号取姓名/部门（消息路由页展示用）。逐个账号在线查询（与 find 同一口径），
   * 结果连同「查无此人」缓存 lookupTtlMs；非法账号直接按未解析返回，不发请求。
   * 目录故障（Cookie 缺失/失效、超时、非 200）整体抛 503，保留已成功的查询，不缓存失败账号，停止分派后续查询。
   * 个别账号被通讯录判为敏感词（query_rejected）只算未解析，不影响其余账号。
   */
  async lookup(accounts: readonly string[]): Promise<EmployeeLookup> {
    const order: string[] = []
    const invalid: string[] = []
    const seen = new Set<string>()
    for (const raw of new Set(accounts)) {
      const account = normalizePersonId(raw)
      if (!account) invalid.push(raw)
      else if (!seen.has(account)) {
        seen.add(account)
        order.push(account)
      }
    }
    const resolved = new Map<string, Employee>()
    const missing: string[] = []
    const now = this.now()
    for (const account of order) {
      const hit = this.known.get(account)
      if (hit && hit.expiresAt > now) {
        if (hit.employee) resolved.set(account, hit.employee)
      } else {
        this.known.delete(account)
        missing.push(account)
      }
    }
    // 先确认 Cookie 可读：缺失时只报一次不可用，不为每个账号各发一次请求、各记一条日志。
    if (missing.length) this.readCookie()
    let failure: unknown = null
    let next = 0
    const worker = async (): Promise<void> => {
      while (failure === null) {
        const account = missing[next++]
        if (account === undefined) return
        try {
          const employee = await this.find(account)
          if (employee) resolved.set(account, employee)
          this.remember(account, employee)
        } catch (error) {
          if (!(error instanceof PushError && error.code === "query_rejected")) failure = error
        }
      }
    }
    // 与目录并发上限一致的分批查询：首个故障即停，避免 Cookie 失效时为整份名单各打一次接口。
    await Promise.all(Array.from({ length: Math.min(this.maxConcurrent, missing.length) }, () => worker()))
    if (failure) throw failure
    return {
      employees: order.flatMap((account) => { const employee = resolved.get(account); return employee ? [{ ...employee }] : [] }),
      unresolved: [...order.filter((account) => !resolved.has(account)), ...invalid],
    }
  }

  private remember(account: string, employee: Employee | null): void {
    if (this.lookupTtlMs <= 0) return
    if (this.known.size >= LOOKUP_CACHE_MAX) {
      const oldest = this.known.keys().next().value
      if (oldest !== undefined) this.known.delete(oldest)
    }
    this.known.set(account, { expiresAt: this.now() + this.lookupTtlMs, employee })
  }

  /** 相同键的并发请求只发一次；只有检索结果进缓存，核验请求始终取最新。 */
  private async load(cacheKey: string, text: string, cacheable: boolean): Promise<DirectoryPage> {
    if (cacheable) {
      const hit = this.cache.get(cacheKey)
      if (hit && hit.expiresAt > this.now()) return hit.page
    }
    const pending = this.inflight.get(cacheKey)
    if (pending) return pending
    const run = this.request(text)
    this.inflight.set(cacheKey, run)
    const done = () => { if (this.inflight.get(cacheKey) === run) this.inflight.delete(cacheKey) }
    run.then(done, done)
    const page = await run
    if (cacheable && this.cacheTtlMs > 0) {
      if (this.cache.size >= CACHE_MAX) {
        const oldest = this.cache.keys().next().value
        if (oldest !== undefined) this.cache.delete(oldest)
      }
      this.cache.set(cacheKey, { expiresAt: this.now() + this.cacheTtlMs, page })
    }
    return page
  }

  /** 用给定 Cookie 问一次「我是谁」（登录与续签的校验）：只判断接口是否接受该 Cookie，并返回登录账号。不读 Cookie 文件、不进缓存。 */
  async whoami(cookie: string): Promise<{ ok: boolean; account: string | null; reason?: string }> {
    const release = await this.acquire()
    let response: Response
    try {
      response = await this.fetchImpl(new URL("user", this.url).href, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", accept: "application/json", origin: ORIGIN, cookie: normalizeCookieHeader(cookie) },
        body: "{}",
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch {
      return { ok: false, account: null, reason: UNAVAILABLE }
    } finally {
      release()
    }
    const authStatus = response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)
    const serverError = response.status !== 200 && !authStatus
    let payload: unknown
    try {
      payload = JSON.parse(await response.text())
    } catch {
      // 非 JSON：登录页或跳转算登录失效，其它状态码算接口故障。
      return { ok: false, account: null, reason: serverError ? UNAVAILABLE : AUTH_EXPIRED }
    }
    if (serverError || !isRecord(payload)) return { ok: false, account: null, reason: serverError ? UNAVAILABLE : AUTH_EXPIRED }
    if (payload.status !== "success") {
      const message = typeof payload.message === "string" ? payload.message : ""
      const auth = payload.status === "401" || authStatus || /login|登录/i.test(message)
      return { ok: false, account: null, reason: auth ? AUTH_EXPIRED : UNAVAILABLE }
    }
    const account = isRecord(payload.data) ? normalizePersonId(payload.data.uid) : null
    return account ? { ok: true, account } : { ok: false, account: null, reason: UNAVAILABLE }
  }

  /** 登录失效：先让登录模块静默换新 Cookie（只试一次），成功就重读 Cookie 重试；否则按目录不可用处理。 */
  private async renewAndRetry(text: string, pageSize: number, allowRenew: boolean, reason: string): Promise<DirectoryPage> {
    if (allowRenew && this.renew && await this.renew()) {
      return this.request(text, this.readCookie(), pageSize, false)
    }
    throw this.unavailable(reason, AUTH_EXPIRED)
  }

  private async request(text: string, cookie = this.readCookie(), pageSize = PAGE_SIZE, allowRenew = true): Promise<DirectoryPage> {
    const body = {
      app_id: APP_ID,
      w3_version: 2,
      tenant_id: TENANT_ID,
      search_txt: text,
      sort: 2,
      page_index: 1,
      page_size: pageSize,
      custom_params: [
        { custom_param_name: "knowledgegraph_only", custom_param_value: false },
        { custom_param_name: "person_type", custom_param_value: [] },
        { custom_param_name: "dismission_flag", custom_param_value: "N" },
        { custom_param_name: "l1_department", custom_param_value: "" },
        // 中文部门名：通讯录按此参数返回中文（发 "cn" 会拿到英文部门名），与联系人页中文环境一致。
        { custom_param_name: "language", custom_param_value: "zh" },
      ],
    }
    const release = await this.acquire()
    let response: Response
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        // 不跟随跳转：登录失效时接口可能跳到登录页，不能把 Cookie 带去别的主机。
        redirect: "manual",
        headers: { "content-type": "application/json", accept: "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error"
      throw this.unavailable(reason)
    } finally {
      release()
    }
    if (response.status !== 200) {
      const auth = response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)
      if (auth) return this.renewAndRetry(text, pageSize, allowRenew, "auth_expired")
      throw this.unavailable(`http_${response.status}`, UNAVAILABLE)
    }
    let payload: unknown
    try {
      payload = JSON.parse(await response.text())
    } catch {
      return this.renewAndRetry(text, pageSize, allowRenew, "non_json")
    }
    if (!isRecord(payload)) throw this.unavailable("bad_payload")
    const status = payload.status
    if (status !== "success") {
      // 通讯录的敏感词拦截：问题在检索词本身，不算目录不可用（与联系人页一致，只提示敏感词）。
      if (status === "fail" && payload.error_code === "Error.001") {
        throw new PushError(400, "query_rejected", "该检索词被通讯录判定为敏感词，无法检索，请换用工号或完整 WeLink 账号")
      }
      const message = typeof payload.message === "string" ? payload.message : ""
      const auth = status === "401" || /login|登录/i.test(message)
      if (auth) return this.renewAndRetry(text, pageSize, allowRenew, "auth_expired")
      throw this.unavailable(`status_${String(status).slice(0, 24)}`, UNAVAILABLE)
    }
    // 成功但没有结果列表（data 为空或形状不同）：按「无匹配」处理，与联系人页一致，不算故障。
    const data = isRecord(payload.data) ? payload.data : null
    const rawRows = data && Array.isArray(data.data) ? data.data : []
    const rows: Employee[] = []
    const seen = new Set<string>()
    for (const row of rawRows) {
      const employee = toEmployee(row)
      if (!employee || seen.has(employee.account)) continue
      seen.add(employee.account)
      rows.push(employee)
    }
    const total = data && typeof data.total === "number" && Number.isFinite(data.total) ? data.total : null
    return { rows, total, rowCount: rawRows.length }
  }

  private readCookie(): string {
    let raw: string
    try {
      raw = readFileSync(this.cookieFile, "utf8")
    } catch {
      throw this.unavailable("cookie_missing", COOKIE_MISSING)
    }
    const cookie = normalizeCookieHeader(raw)
    if (!cookie) throw this.unavailable("cookie_empty", COOKIE_MISSING)
    return cookie
  }

  private unavailable(reason: string, message = UNAVAILABLE): PushError {
    this.onUnavailable?.(reason)
    return new PushError(503, "directory_unavailable", message)
  }

  private async acquire(): Promise<() => void> {
    if (this.active >= this.maxConcurrent) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      this.waiting.shift()?.()
    }
  }
}
