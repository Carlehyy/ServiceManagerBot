/**
 * 小鲁班集成核心：连接状态、发送 Token 的保存与断开、MCP 密钥的签发与鉴权、发送（幂等 + 限流）。
 *
 * 真相的归属（各份持久数据各管一件事，读取时按规则判定是否仍然有效，所以不依赖跨文件事务）：
 * - 密文记录（secrets.ts）：哪个 Token 是当前的、连接代次、保存时间。更换 Token 即换新代次。
 * - 账号（getAccount）：账号是否仍可用、当前的凭据版本。改密、停用、启用都会推进版本。
 * - MCP 密钥表、发送账本（store.ts）：带代次与凭据版本的派生数据。密钥只有在“签发时的连接代次仍是当前代次，
 *   且账号凭据版本没变过”时才有效；连接状态（已配置、保存时间、最近结果）在改密或停用后保留，
 *   但旧密钥永远失效，重新启用也不会复活。断开或更换 Token 时旧代次的密钥与最近结果随之失效。
 *
 * 发送的安全顺序（sendTest 与 sendWithKey 共用 dispatch）：
 * 1. 同步复核账号、连接与密钥，解出 Token，然后才原子登记幂等请求——调用上游之前没有任何等待，
 *    复核与登记之间不存在被撤销的窗口。登记之前的任何失败都不留痕迹，同一 request_id 可以重试。
 * 2. 登记先于发送：同一账号重复提交同一 request_id 不再发送，只返回已入账的结局或“结果未确认”。
 *    登记与账号级限流计数是同一次写入；进程在写入结局前退出时记录停在 pending，之后也不会补发。
 * 3. 结局回来后重新读取账本再入账；只有连接代次没变时才更新“最近结果”，旧请求的结局不会改到新连接上。
 *    结局写不进账本时按“结果未确认”回报，不回报一个没有留档的结局。
 *
 * 边界（都是有意为之的保守选择）：
 * - 幂等与限流按账号计，界面测试与该账号的全部 MCP 密钥共用；幂等跨连接代次，重启后仍然有效。
 * - 幂等保证以记录保留时长为界：记录创建超过保留时长后，同一 request_id 会被当作新的请求（done 与 pending
 *   同样按创建时间计），旧的过期记录随之被替换。因此保留时长必须远大于上游超时（默认 24 小时对 10 秒），
 *   否则在途请求的记录可能在结局返回之前就过期。
 * - 账本有界：每个账号与全局各有记录数上限，清理过期记录后仍满则拒绝发送（不登记，可原样重试），
 *   绝不挤掉仍可能被重放的记录。
 * - 全进程同时在途的上游请求有上限，超过即拒绝（不登记）。限流计数与账本都是持久化的，重启不清零。
 * - 所有读写都是“读取、修改、原子写入”的同步代码，中间没有等待，单进程内不会互相覆盖。
 * - 收件人是请求级的，服务端没有任何固定收件人：界面测试由登录者填写，MCP 不传时由入口取密钥所属账号的
 *   本人用户名（defaultRecipient）后再传入。核心与上游只校验收件人的形态，不提供缺省值；收件人参与请求摘要，
 *   同一 request_id 换收件人会被拒绝而不是再次发送（换收件人需换 request_id）。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import {
  XIAOLUBAN_KEYS_PER_ACCOUNT, XIAOLUBAN_MCP_TOKEN_MAX, XIAOLUBAN_MCP_TOKEN_PREFIX, XIAOLUBAN_TEST_MESSAGE,
  integrationError, isIntegrationOutcome, normalizeIntegrationKeyName, normalizeIntegrationRequestId, normalizeXiaolubanRecipient,
  validateIntegrationText,
  type IntegrationAccount, type IntegrationKey, type IntegrationOutcome, type IntegrationSendResult, type XiaolubanStatus,
} from "./contracts.js"
import { XiaolubanSecretStore, validateXiaolubanToken, type XiaolubanSecretDocument, type XiaolubanSecretOptions, type XiaolubanSecretRecord } from "./secrets.js"
import {
  XIAOLUBAN_KEY_ROWS_MAX, loadXiaolubanKeys, loadXiaolubanLedger, saveXiaolubanKeys, saveXiaolubanLedger,
  type XiaolubanKeyDocument, type XiaolubanKeyRow, type XiaolubanLedgerDocument, type XiaolubanRequestRow,
} from "./store.js"
import type { XiaolubanUpstream } from "./upstream.js"

export interface XiaolubanLimits {
  /** 账号级限流：窗口内最多登记的发送次数（界面测试与该账号的全部 MCP 密钥共用一份额度）。 */
  rateMax: number
  rateWindowMs: number
  /** 全进程同时在途的上游请求上限；超过即拒绝且不登记，调用方可原样重试。 */
  maxInFlight: number
  /** 请求记录保留时长，也是同一 request_id 幂等保证的时长；超过后记录才会被清理。 */
  requestRetentionMs: number
  /** 每个账号最多保留的请求记录数；清理过期记录后仍满则拒绝新的发送。 */
  requestsPerAccount: number
  /** 全部账号的请求记录总数上限，规则同上。 */
  requestsTotal: number
}

export const XIAOLUBAN_LIMITS: Readonly<XiaolubanLimits> = {
  rateMax: 20,
  rateWindowMs: 60_000,
  maxInFlight: 4,
  requestRetentionMs: 24 * 60 * 60 * 1000,
  requestsPerAccount: 500,
  requestsTotal: 4000,
}

export interface XiaolubanServiceOptions {
  /** 配置目录（eabot_config）：xiaoluban- 开头的四个文件都放在这里。 */
  dir: string
  /**
   * 按账号 ID 实时查询当前凭据版本。账号已删除、已停用或不得使用集成时返回 null；
   * 账号存储读不出来时可以抛错，核心会转成固定错误。
   */
  getAccount(id: number): IntegrationAccount | null
  /**
   * 按账号 ID 取本人用户名（工号），只用作 MCP 发送缺省的收件人；账号不存在时返回 null，
   * 账号存储读不出来时可以抛错（核心转成固定错误）。不提供时 MCP 不传 recipient 的发送无法确定收件人。
   */
  getAccountUsername?(id: number): string | null
  /** 部署方配置并核验过的上游；未配置时为 null（可以保存与签发，不能发送）。 */
  upstream: XiaolubanUpstream | null
  now?: () => number
  /** 测试注入：主密钥与保护器。 */
  secrets?: XiaolubanSecretOptions
  /** 测试注入：限流与账本容量。 */
  limits?: Partial<XiaolubanLimits>
}

const UNCERTAIN: IntegrationSendResult = { outcome: "unknown", replayed: false }

function keyView(row: XiaolubanKeyRow): IntegrationKey {
  return { id: row.id, name: row.name, createdAt: row.createdAt }
}

export class XiaolubanService {
  private readonly secrets: XiaolubanSecretStore
  private readonly limits: XiaolubanLimits
  /** 正在等待上游返回的请求数（进程内）。 */
  private inFlight = 0

  constructor(private readonly opts: XiaolubanServiceOptions) {
    this.limits = { ...XIAOLUBAN_LIMITS, ...opts.limits }
    this.secrets = new XiaolubanSecretStore(opts.dir, { ...opts.secrets, now: () => this.now() })
  }

  /** 当前的连接与密钥状态。三份存储任何一份损坏都会抛固定错误，不把“读不出来”显示成“未连接”。 */
  status(account: IntegrationAccount): XiaolubanStatus {
    const live = this.liveAccount(account)
    return this.project(live, this.secrets.load(), loadXiaolubanKeys(this.opts.dir), loadXiaolubanLedger(this.opts.dir))
  }

  /**
   * 保存（更换）发送 Token：整条替换密文记录并换新代次，旧代次的 MCP 密钥与最近结果随之失效。
   * 每次保存都按更换处理，即使前后 Token 相同。
   */
  save(account: IntegrationAccount, token: string): XiaolubanStatus {
    const live = this.liveAccount(account)
    const value = validateXiaolubanToken(token)
    // 三份存储都可读才动手：任何一份损坏都不写密文，也不覆盖损坏的文件。
    const doc = this.secrets.load()
    loadXiaolubanKeys(this.opts.dir)
    loadXiaolubanLedger(this.opts.dir)
    this.secrets.save(this.secrets.put(doc, live.id, value))
    this.forgetDerived(live.id)
    return this.status(live)
  }

  /** 断开：删除密文记录。没有保存过时也照常返回状态。 */
  disconnect(account: IntegrationAccount): XiaolubanStatus {
    const live = this.liveAccount(account)
    const doc = this.secrets.load()
    loadXiaolubanKeys(this.opts.dir)
    loadXiaolubanLedger(this.opts.dir)
    this.secrets.save(this.secrets.remove(doc, live.id))
    this.forgetDerived(live.id)
    return this.status(live)
  }

  /** 签发 MCP 密钥：明文只在这次返回值里出现，之后服务端只留哈希。必须先保存 Token。 */
  issueKey(account: IntegrationAccount, name: string): { key: IntegrationKey; token: string } {
    const live = this.liveAccount(account)
    const label = normalizeIntegrationKeyName(name)
    const doc = this.secrets.load()
    const record = this.recordOf(doc, live.id)
    if (!record) throw integrationError("integration_not_configured")
    const keys = loadXiaolubanKeys(this.opts.dir)
    // 其它账号是否仍有效，每个账号只实时查一次。
    const others = new Map<number, IntegrationAccount | null>()
    const kept = keys.keys.filter((row) => {
      if (row.accountId === live.id) return this.keyIsLive(row, doc, live)
      if (!others.has(row.accountId)) others.set(row.accountId, this.currentAccount(row.accountId))
      return this.keyIsLive(row, doc, others.get(row.accountId) ?? null)
    })
    if (kept.filter(row => row.accountId === live.id).length >= XIAOLUBAN_KEYS_PER_ACCOUNT) throw integrationError("integration_key_limit")
    // 顺手清掉已失效的行（本账号的与其它账号的）之后仍然到顶：拒绝签发，不挤掉仍然有效的密钥。
    if (kept.length >= XIAOLUBAN_KEY_ROWS_MAX) throw integrationError("integration_capacity")
    const token = `${XIAOLUBAN_MCP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`
    const row: XiaolubanKeyRow = {
      id: randomUUID(), accountId: live.id, name: label, tokenHash: createHash("sha256").update(token, "utf8").digest("hex"),
      generation: record.generation, credentialsVersion: live.credentialsVersion, createdAt: new Date(this.now()).toISOString(),
    }
    saveXiaolubanKeys(this.opts.dir, { version: 1, keys: [...kept, row] })
    return { key: keyView(row), token }
  }

  /** 撤销本人名下的密钥。坏 ID、不存在的 ID 与他人的密钥回同一个 404，不透露别人有哪些密钥。 */
  revokeKey(account: IntegrationAccount, id: string): void {
    const live = this.liveAccount(account)
    const keys = loadXiaolubanKeys(this.opts.dir)
    const target = keys.keys.find(row => row.id === id && row.accountId === live.id)
    if (!target) throw integrationError("integration_key_not_found")
    saveXiaolubanKeys(this.opts.dir, { version: 1, keys: keys.keys.filter(row => row !== target) })
  }

  /**
   * MCP 鉴权：密钥明文 → 账号。密钥不存在、已撤销、所在连接已被更换或断开、账号已改密或停用，都返回 null。
   * 密钥表或密文文件损坏时抛固定错误（fail closed），不把“读不出来”当成“没有密钥”。
   */
  authenticate(token: string): IntegrationAccount | null {
    if (typeof token !== "string" || token.length > XIAOLUBAN_MCP_TOKEN_MAX || !token.startsWith(XIAOLUBAN_MCP_TOKEN_PREFIX)) return null
    const digest = createHash("sha256").update(token, "utf8").digest()
    const row = loadXiaolubanKeys(this.opts.dir).keys.find((item) => {
      const stored = Buffer.from(item.tokenHash, "hex")
      return stored.length === digest.length && timingSafeEqual(stored, digest)
    })
    if (!row) return null
    const account = this.currentAccount(row.accountId)
    if (!account || account.credentialsVersion !== row.credentialsVersion) return null
    const record = this.recordOf(this.secrets.load(), row.accountId)
    if (!record || record.generation !== row.generation) return null
    return account
  }

  /**
   * MCP 发送缺省的收件人：密钥所属账号的本人用户名（工号）。账号不存在、没有注入查询或用户名不符合收件人
   * 形态时返回 null，由入口拒绝；账号存储读不出来时抛固定错误。任何情况下都不退回到固定收件人。
   */
  defaultRecipient(accountId: number): string | null {
    const lookup = this.opts.getAccountUsername
    if (!lookup) return null
    let username: string | null
    try {
      username = lookup(accountId)
    } catch {
      throw integrationError("integration_account_unavailable")
    }
    return normalizeXiaolubanRecipient(username)
  }

  /** 界面上的“发送测试”：正文固定，收件人由本次请求指定；request_id 由界面在一次测试周期内持有并复用。 */
  sendTest(account: IntegrationAccount, requestId: string, recipient: string): Promise<IntegrationSendResult> {
    const live = this.liveAccount(account)
    return this.dispatch(live, normalizeIntegrationRequestId(requestId), XIAOLUBAN_TEST_MESSAGE, recipient)
  }

  /**
   * MCP 发送：收件人由调用方指定；不传 recipient 时由 MCP 入口用 defaultRecipient 解析出密钥所属账号的本人用户名后传入。
   * 每次调用都从密钥明文重新鉴权，不信任调用方此前拿到的账号。
   */
  sendWithKey(token: string, text: string, requestId: string, recipient: string): Promise<IntegrationSendResult> {
    const value = validateIntegrationText(text)
    const id = normalizeIntegrationRequestId(requestId)
    const account = this.authenticate(token)
    if (!account) throw integrationError("integration_unauthorized")
    return this.dispatch(account, id, value, recipient)
  }

  assistantConnection(account: IntegrationAccount) {
    const live = this.liveAccount(account)
    return { generation: this.currentGeneration(live.id), ready: !!this.opts.upstream }
  }

  sendConfirmed(account: IntegrationAccount, generation: string, requestId: string, text: string, recipient: string) {
    if (this.assistantConnection(account).generation !== generation) throw integrationError("integration_not_configured")
    return this.dispatch(account, normalizeIntegrationRequestId(requestId), validateIntegrationText(text), recipient)
  }

  private async dispatch(account: IntegrationAccount, requestId: string, text: string, recipient: string): Promise<IntegrationSendResult> {
    const live = this.liveAccount(account)
    // 收件人是请求级的，这里是所有发送的唯一入口：登记之前先拒绝不合规的收件人（不留痕迹，同一 request_id 改正后可以重试）。
    const to = normalizeXiaolubanRecipient(recipient)
    if (to === null) throw integrationError("integration_recipient_invalid")
    const doc = this.secrets.load()
    const record = this.recordOf(doc, live.id)
    if (!record) throw integrationError("integration_not_configured")
    const upstream = this.opts.upstream
    if (!upstream) throw integrationError("integration_not_ready")
    // 登记之前把可能失败的步骤做完：这些失败都不留痕迹，同一 request_id 可以重试。
    // 摘要覆盖正文与收件人：同一 request_id 只有两者都相同才算重放；换收件人需换 request_id。
    const digest = this.secrets.requestDigest(live.id, requestId, text, to)
    const token = this.secrets.reveal(doc, live.id)
    const replay = this.register(live.id, requestId, digest, record.generation)
    if (replay) {
      // 同一 request_id 只能对应同一份内容（正文与收件人）：内容不同却沿用旧编号，多半是调用方弄错了，不能冒充重放。
      if (replay.digest !== digest) throw integrationError("integration_request_conflict")
      return { outcome: replay.state === "done" && replay.outcome ? replay.outcome : "unknown", replayed: true }
    }
    this.inFlight += 1
    let outcome: IntegrationOutcome = "unknown"
    try {
      outcome = await upstream(token, text, to)
    } catch {
      outcome = "unknown"
    } finally {
      this.inFlight -= 1
    }
    return this.finish(live.id, requestId, record.generation, isIntegrationOutcome(outcome) ? outcome : "unknown")
  }

  /**
   * 发送前登记幂等请求，同时记一次限流。保留期内已有同一 request_id 的记录时返回那条记录（不写盘）。
   * 限流或在途上限已满时抛固定错误，什么都不写。
   */
  private register(accountId: number, requestId: string, digest: string, generation: string): XiaolubanRequestRow | null {
    const id = String(accountId)
    const now = this.now()
    const ledger = loadXiaolubanLedger(this.opts.dir)
    // 先按保留时长过滤，再判断同一编号：只有保留期内的记录才算重放。过期的记录（不论 done 还是 pending）
    // 在下一次使用同一编号时被新记录替换，不会因为“只被重放”而一直留在账本里。
    const kept = this.requestsOf(ledger, id).filter(row => now - row.createdAt < this.limits.requestRetentionMs)
    const existing = kept.find(row => row.requestId === requestId)
    if (existing) return existing
    const sends = (this.sendsOf(ledger, id)).filter(stamp => now - stamp < this.limits.rateWindowMs)
    if (this.inFlight >= this.limits.maxInFlight) throw integrationError("integration_busy")
    if (sends.length >= this.limits.rateMax) throw integrationError("integration_rate_limited")
    // 容量按过滤后的剩余数量判断。
    if (kept.length >= this.limits.requestsPerAccount) throw integrationError("integration_capacity")
    let total = this.countRequests(ledger) - (this.requestsOf(ledger, id).length - kept.length)
    if (total >= this.limits.requestsTotal) {
      total = this.pruneExpired(ledger, now)
      if (total >= this.limits.requestsTotal) throw integrationError("integration_capacity")
    }
    kept.push({ requestId, generation, digest, state: "pending", outcome: null, createdAt: now, updatedAt: now })
    ledger.requests[id] = kept
    ledger.sends[id] = [...sends, now]
    saveXiaolubanLedger(this.opts.dir, ledger)
    return null
  }

  /** 结局入账并返回结果。写不进账本时按“结果未确认”回报：没有留档的结局不能当作已确认的结局。 */
  private finish(accountId: number, requestId: string, generation: string, outcome: IntegrationOutcome): IntegrationSendResult {
    const id = String(accountId)
    const now = this.now()
    try {
      const ledger = loadXiaolubanLedger(this.opts.dir)
      const row = this.requestsOf(ledger, id).find(item => item.requestId === requestId)
      // 登记记录不见了（账本被替换或回滚）：无法入账，按未确认处理。
      if (!row) return UNCERTAIN
      row.state = "done"
      row.outcome = outcome
      row.updatedAt = now
      // 结局只回写到同一连接代次：发送期间断开或更换过 Token 时，不改动新连接的“最近结果”。
      if (this.currentGeneration(accountId) === generation) {
        ledger.lastResult[id] = { generation, outcome, at: new Date(now).toISOString() }
      }
      saveXiaolubanLedger(this.opts.dir, ledger)
      return { outcome, replayed: false }
    } catch {
      return UNCERTAIN
    }
  }

  private project(live: IntegrationAccount, doc: XiaolubanSecretDocument, keys: XiaolubanKeyDocument, ledger: XiaolubanLedgerDocument): XiaolubanStatus {
    const id = String(live.id)
    const record = this.recordOf(doc, live.id)
    const last = Object.hasOwn(ledger.lastResult, id) ? ledger.lastResult[id] : undefined
    return {
      connection: {
        configured: record !== undefined,
        savedAt: record?.updatedAt ?? null,
        lastResult: record && last && last.generation === record.generation ? { outcome: last.outcome, at: last.at } : null,
      },
      keys: keys.keys
        .filter(row => row.accountId === live.id && this.keyIsLive(row, doc, live))
        .map(keyView)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
      upstreamReady: this.opts.upstream !== null,
    }
  }

  /** 断开或更换后清掉这个账号的密钥行与最近结果。清理失败不影响失效本身：读取时按代次与版本过滤，下次成功写入时再清。 */
  private forgetDerived(accountId: number): void {
    const id = String(accountId)
    try {
      const keys = loadXiaolubanKeys(this.opts.dir)
      const kept = keys.keys.filter(row => row.accountId !== accountId)
      if (kept.length !== keys.keys.length) saveXiaolubanKeys(this.opts.dir, { version: 1, keys: kept })
    } catch {
      // 见上。
    }
    try {
      const ledger = loadXiaolubanLedger(this.opts.dir)
      if (Object.hasOwn(ledger.lastResult, id)) {
        delete ledger.lastResult[id]
        saveXiaolubanLedger(this.opts.dir, ledger)
      }
    } catch {
      // 见上。
    }
  }

  /** 密钥是否仍然有效：签发它的连接代次仍是当前代次，且账号的凭据版本没有变过。 */
  private keyIsLive(row: XiaolubanKeyRow, doc: XiaolubanSecretDocument, account: IntegrationAccount | null): boolean {
    const record = this.recordOf(doc, row.accountId)
    return account !== null && record !== undefined && record.generation === row.generation && account.credentialsVersion === row.credentialsVersion
  }

  /** 当前连接代次；没有连接或密文文件读不出来时为 null。 */
  private currentGeneration(accountId: number): string | null {
    try {
      return this.recordOf(this.secrets.load(), accountId)?.generation ?? null
    } catch {
      return null
    }
  }

  private recordOf(doc: XiaolubanSecretDocument, accountId: number): XiaolubanSecretRecord | undefined {
    const key = String(accountId)
    return Object.hasOwn(doc.records, key) ? doc.records[key] : undefined
  }

  private requestsOf(ledger: XiaolubanLedgerDocument, accountId: string): XiaolubanRequestRow[] {
    return Object.hasOwn(ledger.requests, accountId) ? ledger.requests[accountId] ?? [] : []
  }

  private sendsOf(ledger: XiaolubanLedgerDocument, accountId: string): number[] {
    return Object.hasOwn(ledger.sends, accountId) ? ledger.sends[accountId] ?? [] : []
  }

  private countRequests(ledger: XiaolubanLedgerDocument): number {
    return Object.values(ledger.requests).reduce((total, rows) => total + rows.length, 0)
  }

  /** 清掉全部账号已过期的请求记录，返回清理后的总数。 */
  private pruneExpired(ledger: XiaolubanLedgerDocument, now: number): number {
    let total = 0
    for (const [account, rows] of Object.entries(ledger.requests)) {
      const kept = rows.filter(row => now - row.createdAt < this.limits.requestRetentionMs)
      if (kept.length === 0) delete ledger.requests[account]
      else ledger.requests[account] = kept
      total += kept.length
    }
    return total
  }

  /** 按账号 ID 实时查询。账号不存在、已停用或不得使用集成时为 null；账号存储读不出来时抛固定错误。 */
  private currentAccount(id: number): IntegrationAccount | null {
    let account: IntegrationAccount | null
    try {
      account = this.opts.getAccount(id)
    } catch {
      throw integrationError("integration_account_unavailable")
    }
    if (!account || account.id !== id || !Number.isSafeInteger(account.credentialsVersion) || account.credentialsVersion < 0) return null
    return { id, credentialsVersion: account.credentialsVersion }
  }

  /** 调用方给出的账号必须仍是当前的：账号还在，且凭据版本没有变过（改密、停用、启用都会推进版本）。 */
  private liveAccount(account: IntegrationAccount): IntegrationAccount {
    const current = account && Number.isSafeInteger(account.id) && account.id >= 1 ? this.currentAccount(account.id) : null
    if (!current || current.credentialsVersion !== account.credentialsVersion) throw integrationError("integration_account_invalid")
    return current
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }
}
