/**
 * 员工目录登录与自动续签：借鉴 ops_cli 的 IDaaS 浏览器登录办法，在本服务内自取 Cookie，不依赖 ops_cli。
 *
 * 交互登录（start）：
 *   1. 生成 clientId，登录页 `${IDAAS_BASE}/login?clientId=…` 交给管理员在浏览器里完成 SSO/MFA；
 *   2. 服务端长轮询 `${IDAAS_BASE}/longpolling?clientId=…`（默认最长 8 分钟），取回 { cookie, msg, user }；
 *   3. 校验 Cookie 含 hwsso_login，并用在线目录的「我是谁」接口确认接口接受它；
 *   4. 接受才原子写入 eabot_config/smbot_w3_cookie.txt（先写 .tmp 再改名），目录提供方下次请求即生效。
 *
 * 自动续签（renew / startKeeper）：带上现有 Cookie 重走同一套流程——SSO 会话仍有效时服务端直接放行，
 * 长轮询马上返回新 Cookie，全程不需要浏览器；会话已过期时长轮询会一直等待人工登录，短暂超时后放弃并进入冷却。
 * 目录提供方在查询遇到登录失效时也会调用 renew()，成功就重读 Cookie 重试一次。
 *
 * 安全：登录页地址只交给已登录的后台会话；所有请求都不跟随跳转；Cookie、token、响应内容绝不进日志、
 * 不进接口返回，错误文案只含状态与原因。
 */
import { randomUUID } from "node:crypto"
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME } from "../paths.js"
import { isRecord } from "./errors.js"
import { normalizeCookieHeader, W3_COOKIE_FILE } from "./w3-directory.js"

export const IDAAS_BASE = "https://console.his.huawei.com/jalor_studio_service/studio"
const DEFAULT_POLL_TIMEOUT_MS = 8 * 60_000
const DEFAULT_RENEW_TIMEOUT_MS = 8_000
const DEFAULT_RENEW_COOLDOWN_MS = 60_000
const DEFAULT_KEEPER_INTERVAL_MS = 30 * 60_000
const SSO_COOKIE = "hwsso_login"

export type DirectoryLoginState =
  | { status: "idle" }
  | { status: "waiting"; loginUrl: string; startedAt: string }
  | { status: "done"; account: string | null; finishedAt: string }
  | { status: "failed"; error: string; finishedAt: string }

export interface DirectoryLoginVerify {
  (cookie: string): Promise<{ ok: boolean; account: string | null; reason?: string }>
}

export interface W3DirectoryLoginOptions {
  baseDir: string
  /** 用给定 Cookie 确认在线目录接受它并返回登录账号；接受才落盘。 */
  verify: DirectoryLoginVerify
  /** 登录服务地址；隔离验收指向本地桩服务。 */
  idaasBase?: string
  fetch?: typeof globalThis.fetch
  pollTimeoutMs?: number
  /** 静默续签的等待上限（会话有效时通常一秒内返回）。 */
  renewTimeoutMs?: number
  /** 续签失败后的冷却时间，期间不再重试。 */
  renewCooldownMs?: number
  now?: () => number
  log?: (message: string) => void
}

function cookieNames(cookie: string): string[] {
  return cookie.split(";").map((pair) => pair.trim().split("=")[0]?.trim() ?? "").filter(Boolean)
}

/** 错误文案只留状态与原因：截断，并抹掉任何形如 name=value 的片段。 */
function safeMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/[A-Za-z0-9_.-]+=[^;\s]+/g, "***").slice(0, 200) || "未知错误"
}

function timeoutMessage(error: unknown): string {
  return error instanceof Error && error.name === "TimeoutError" ? "等待登录超时，请重新发起" : safeMessage(error)
}

export class W3DirectoryLogin {
  private current: DirectoryLoginState = { status: "idle" }
  private abort: AbortController | null = null
  private renewing: Promise<boolean> | null = null
  private renewCooldownUntil = 0
  private keeper: NodeJS.Timeout | null = null
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly cookieFile: string

  constructor(private readonly opts: W3DirectoryLoginOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch
    this.cookieFile = path.join(opts.baseDir, CONFIG_DIR_NAME, W3_COOKIE_FILE)
  }

  state(): DirectoryLoginState {
    return this.current
  }

  /** 发起一次交互登录；已在等待时返回当前状态，不重复发起。 */
  start(): DirectoryLoginState {
    if (this.current.status === "waiting") return this.current
    const base = this.opts.idaasBase ?? IDAAS_BASE
    const clientId = randomUUID()
    const controller = new AbortController()
    this.abort = controller
    this.current = { status: "waiting", loginUrl: `${base}/login?clientId=${clientId}`, startedAt: this.timestamp() }
    void this.run(base, clientId, controller)
    return this.current
  }

  cancel(): DirectoryLoginState {
    if (this.current.status === "waiting") {
      this.abort?.abort()
      this.abort = null
      this.current = { status: "idle" }
    }
    return this.current
  }

  /**
   * 静默续签：用现有 Cookie 重走一次登录换取新 Cookie。并发调用合并为一次；失败后进入冷却。
   * 返回 true 表示 Cookie 文件已更新；会话已过期（需要人工登录）时返回 false。
   */
  async renew(): Promise<boolean> {
    if (this.renewing) return this.renewing
    if (this.now() < this.renewCooldownUntil) return false
    const run = this.runSilent().finally(() => { if (this.renewing === run) this.renewing = null })
    this.renewing = run
    return run
  }

  /** 定时续签（默认每 30 分钟）；定时器不阻止进程退出。 */
  startKeeper(intervalMs = DEFAULT_KEEPER_INTERVAL_MS): void {
    if (this.keeper) return
    this.keeper = setInterval(() => { void this.renew() }, intervalMs)
    this.keeper.unref?.()
  }

  stopKeeper(): void {
    if (!this.keeper) return
    clearInterval(this.keeper)
    this.keeper = null
  }

  private async run(base: string, clientId: string, controller: AbortController): Promise<void> {
    try {
      const timeout = AbortSignal.timeout(this.opts.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS)
      const { cookie, account } = await this.exchange(base, clientId, { signal: AbortSignal.any([controller.signal, timeout]) })
      this.store(cookie)
      this.current = { status: "done", account, finishedAt: this.timestamp() }
      this.opts.log?.("员工目录登录成功，Cookie 已更新")
    } catch (error) {
      // 取消时状态已由 cancel() 置回 idle，不再覆盖。
      if (controller.signal.aborted) return
      const message = timeoutMessage(error)
      this.current = { status: "failed", error: message, finishedAt: this.timestamp() }
      this.opts.log?.(`员工目录登录失败：${message}`)
    } finally {
      if (this.abort === controller) this.abort = null
    }
  }

  private async runSilent(): Promise<boolean> {
    let cookie: string
    try {
      cookie = normalizeCookieHeader(readFileSync(this.cookieFile, "utf8"))
    } catch {
      return false
    }
    if (!cookie) return false
    const base = this.opts.idaasBase ?? IDAAS_BASE
    const clientId = randomUUID()
    try {
      const { cookie: fresh } = await this.exchange(base, clientId, {
        cookie,
        signal: AbortSignal.timeout(this.opts.renewTimeoutMs ?? DEFAULT_RENEW_TIMEOUT_MS),
      })
      this.store(fresh)
      this.opts.log?.("员工目录 Cookie 已自动续签")
      return true
    } catch (error) {
      this.renewCooldownUntil = this.now() + (this.opts.renewCooldownMs ?? DEFAULT_RENEW_COOLDOWN_MS)
      const message = error instanceof Error && error.name === "TimeoutError" ? "等待登录超时（会话可能已过期，需要人工登录）" : safeMessage(error)
      this.opts.log?.(`员工目录自动续签未成功：${message}`)
      return false
    }
  }

  /** 长轮询取回 Cookie 并校验；拿不到就抛错（文案不含 Cookie）。 */
  private async exchange(base: string, clientId: string, opts: { cookie?: string; signal: AbortSignal }): Promise<{ cookie: string; account: string | null }> {
    const headers = (accept: string) => ({ accept, ...(opts.cookie ? { cookie: opts.cookie } : {}) })
    if (opts.cookie) {
      // 静默续签时由服务端代替浏览器打开登录页（带现有 Cookie）；它只是触发流程，结果以长轮询为准。
      await this.fetchImpl(`${base}/login?clientId=${clientId}`, { redirect: "manual", headers: headers("text/html"), signal: opts.signal }).catch(() => undefined)
    }
    const response = await this.fetchImpl(`${base}/longpolling?clientId=${clientId}`, { redirect: "manual", headers: headers("application/json"), signal: opts.signal })
    if (response.status !== 200) throw new Error(`登录服务返回 HTTP ${response.status}`)
    let body: unknown
    try {
      body = JSON.parse(await response.text())
    } catch {
      throw new Error("登录服务返回的不是 JSON")
    }
    if (!isRecord(body) || typeof body.cookie !== "string") throw new Error("登录服务未返回 Cookie，登录可能未完成")
    const cookie = normalizeCookieHeader(body.cookie)
    if (!cookie || !cookieNames(cookie).includes(SSO_COOKIE)) throw new Error("登录未完成 SSO（Cookie 不含 hwsso_login）")
    const verified = await this.opts.verify(cookie)
    if (!verified.ok) throw new Error(verified.reason ?? "员工目录接口未接受该登录 Cookie")
    return { cookie, account: verified.account }
  }

  private store(cookie: string): void {
    const tmp = `${this.cookieFile}.tmp`
    writeFileSync(tmp, `${cookie}\n`, { encoding: "utf8", mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* Windows 上尽力而为 */ }
    renameSync(tmp, this.cookieFile)
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString()
  }
}
