/**
 * 人员名单姓名批量解析的内核（usePeopleDirectory 只负责接上 React）：不依赖 React / DOM / fetch，单测在 node 环境直接覆盖。
 *
 * - 只对「缓存里没有、且不在限时负缓存里」的工号发请求（每批最多 500 个）；已查到的人留在缓存，名单增删不丢。
 * - 查无此人进入限时负缓存（默认 5 分钟，与服务端口径一致）：期间改名单不再为同一批人反复打接口。
 *   到期只在下一次 resolve（名单变化 / 人工刷新后）时补查；请求收尾时不重查，时长为 0 或多批耗时超过时长都不会循环。
 * - 同一时刻最多一个在途请求：名单在途中变化时等它完成，再只补查在途期间新出现的工号，不并发。
 * - 每批成功即入缓存并立即展示：后续批次失败、或请求被人工刷新取代时，已查到的姓名照常显示。
 * - 目录不可用后不再自动请求，等人工刷新；刷新清掉失败锁与负缓存，保留已查到的人。旧实例没有该接口（404）记为不支持。
 * - remember（添加弹窗的检索结果）直接写缓存：名单里已有的人立即显示新姓名，在途请求迟到的结果不覆盖它；它只刷新展示，不发请求。
 * - 缓存只属于当前实例（挂在 hook 的 ref 上）：卸载或退出登录即丢弃，不做跨登录的持久缓存。
 */
import { ApiError } from '@/lib/api'
import type { PushEmployee, PushLookupResult } from '../push/pushApi'
import { normalizePersonId } from './peopleDirectory'

export type PeopleDirectoryStatus = 'idle' | 'loading' | 'ready' | 'unavailable' | 'unsupported'

export interface PeopleDirectoryState {
  status: PeopleDirectoryStatus
  /** 工号（小写）→ 目录信息；只含当前名单里已解析的人。 */
  people: ReadonlyMap<string, PushEmployee>
  error: string
  errorCode: string
}

export interface PeopleDirectoryResolverOptions {
  /** 目录批量解析请求（每批最多 LOOKUP_BATCH 个账号）。 */
  lookup: (accounts: string[], signal?: AbortSignal) => Promise<PushLookupResult>
  /** 状态变化时回调；状态没有变化时不回调（避免无谓的重渲染）。 */
  onChange?: (state: PeopleDirectoryState) => void
  /** 「查无此人」的负缓存时长，默认 5 分钟：与服务端缓存一致，更早重查只会拿到同样的结果。 */
  negativeTtlMs?: number
  now?: () => number
}

/** 服务端单次批量解析的账号数上限。 */
const LOOKUP_BATCH = 500
const NEGATIVE_TTL_MS = 5 * 60_000

interface Failure { error: string; errorCode: string }
interface Run { controller: AbortController; remembered: Set<string> }

export const idlePeopleDirectory = (): PeopleDirectoryState => ({ status: 'idle', people: new Map(), error: '', errorCode: '' })

function samePeople(a: ReadonlyMap<string, PushEmployee>, b: ReadonlyMap<string, PushEmployee>): boolean {
  if (a.size !== b.size) return false
  for (const [id, employee] of a) if (b.get(id) !== employee) return false
  return true
}

function sameState(a: PeopleDirectoryState, b: PeopleDirectoryState): boolean {
  return a === b || (a.status === b.status && a.error === b.error && a.errorCode === b.errorCode && samePeople(a.people, b.people))
}

export class PeopleDirectoryResolver {
  state: PeopleDirectoryState = idlePeopleDirectory()
  private readonly cache = new Map<string, PushEmployee>()
  /** 限时负缓存：工号 → 到期时间；到期前不再为它发请求。 */
  private readonly misses = new Map<string, number>()
  private readonly now: () => number
  private readonly negativeTtlMs: number
  private key = ''
  private inflight: Run | null = null
  private unsupported = false
  private failure: Failure | null = null

  constructor(private readonly opts: PeopleDirectoryResolverOptions) {
    this.now = opts.now ?? Date.now
    this.negativeTtlMs = opts.negativeTtlMs ?? NEGATIVE_TTL_MS
  }

  /** 评估名单（以换行拼接的工号串为键）：先清掉到期的负缓存，再按需发起请求；同一份名单重复评估不产生新请求。 */
  resolve(key: string): void {
    this.key = key
    // 到期的负缓存只在这里清理。请求收尾时不清理：否则时长为 0、或多批耗时超过时长时，会立刻再查一轮没查到的人。
    const now = this.now()
    for (const [id, until] of this.misses) if (until <= now) this.misses.delete(id)
    this.evaluate()
  }

  /** 人工刷新（目录恢复或登录成功后）：清掉失败锁与负缓存并取消在途请求；下一次 resolve 只补查未解析的工号。 */
  refresh(): void {
    this.failure = null
    this.misses.clear()
    this.cancel()
  }

  /** 登记已在别处查到的人（如添加弹窗的检索结果）：名单里已有的人立即显示新姓名；只刷新展示，不清理负缓存、不发请求。 */
  remember(employees: readonly PushEmployee[]): void {
    const listed = new Set(this.ids())
    const run = this.inflight
    let shown = false
    for (const employee of employees) {
      const id = normalizePersonId(employee.account)
      if (!id || this.cache.get(id) === employee) continue
      this.cache.set(id, employee)
      this.misses.delete(id)
      // 请求在途时登记的人：这一批迟到的结果不再覆盖它。
      run?.remembered.add(id)
      shown ||= listed.has(id)
    }
    if (shown) this.evaluate(false)
  }

  /** 取消在途请求（卸载时调用）：不再回调状态，迟到的结果也不写入；之后仍可重新 resolve。 */
  cancel(): void {
    const run = this.inflight
    if (!run) return
    this.inflight = null
    run.controller.abort()
  }

  /**
   * 按最新名单刷新展示，并只为「从没查过」的工号（既不在缓存、也不在负缓存）发起请求。
   * 不清理到期的负缓存：那只在 resolve() 里做，所以请求收尾时不会重查这一轮没查到的人。
   */
  private evaluate(allowRequest = true): void {
    const ids = this.ids()
    const people = this.pick(ids)
    if (ids.length === 0) {
      this.set({ status: 'idle', people, error: '', errorCode: '' })
      return
    }
    if (this.inflight) {
      // 在途请求完成时会按最新名单重算；这里只刷新当前展示，不另起并发请求。
      this.set({ status: 'loading', people, error: '', errorCode: '' })
      return
    }
    const missing = ids.filter(id => !people.has(id) && !this.misses.has(id))
    if (this.unsupported || missing.length === 0) {
      this.set({ status: this.unsupported ? 'unsupported' : 'ready', people, error: '', errorCode: '' })
      return
    }
    // 上次失败后不再自动请求（名单再变也不打注定失败的请求），等人工刷新。
    if (this.failure) {
      this.set({ status: 'unavailable', people, ...this.failure })
      return
    }
    // 只刷新展示（remember）：从没查过的工号留给紧接着的 resolve。
    if (!allowRequest) {
      this.set({ status: 'loading', people, error: '', errorCode: '' })
      return
    }
    void this.run(missing, people)
  }

  private async run(missing: readonly string[], people: ReadonlyMap<string, PushEmployee>): Promise<void> {
    const run: Run = { controller: new AbortController(), remembered: new Set() }
    this.inflight = run
    this.set({ status: 'loading', people, error: '', errorCode: '' })
    for (let i = 0; i < missing.length; i += LOOKUP_BATCH) {
      const batch = missing.slice(i, i + LOOKUP_BATCH)
      let result: PushLookupResult
      try {
        result = await this.opts.lookup(batch, run.controller.signal)
      } catch (error) {
        // 被取消（卸载 / 人工刷新）不算故障；已完成的批次已在缓存里。
        if (!run.controller.signal.aborted) this.fail(error)
        break
      }
      if (run.controller.signal.aborted) break
      // 每批成功即入缓存并展示：后续批次失败时，这一批查到的姓名照常显示。
      this.commit(batch, result, run.remembered)
      this.set({ status: 'loading', people: this.pick(this.ids()), error: '', errorCode: '' })
    }
    if (this.inflight !== run) return
    this.inflight = null
    // 收尾只补查在途期间新出现、从没查过的工号；这一轮查过但没查到的人在负缓存里，等下一次 resolve。
    this.evaluate()
  }

  /** 成功的批次：查到的入缓存，没查到的进入限时负缓存。 */
  private commit(batch: readonly string[], result: PushLookupResult, remembered: ReadonlySet<string>): void {
    const found = new Set(remembered)
    for (const employee of result.employees) {
      const id = normalizePersonId(employee.account)
      if (!id || found.has(id)) continue
      found.add(id)
      this.cache.set(id, employee)
      this.misses.delete(id)
    }
    const expiresAt = this.now() + this.negativeTtlMs
    for (const id of batch) if (!found.has(id)) this.misses.set(id, expiresAt)
  }

  private fail(error: unknown): void {
    if (error instanceof ApiError && error.status === 404) {
      this.unsupported = true
      return
    }
    this.failure = {
      error: error instanceof Error ? error.message : '员工目录解析失败',
      errorCode: error instanceof ApiError ? error.code ?? '' : '',
    }
  }

  private ids(): string[] {
    return this.key ? [...new Set(this.key.split('\n'))] : []
  }

  private pick(ids: readonly string[]): Map<string, PushEmployee> {
    const people = new Map<string, PushEmployee>()
    for (const id of ids) {
      const hit = this.cache.get(id)
      if (hit) people.set(id, hit)
    }
    return people
  }

  private set(next: PeopleDirectoryState): void {
    if (sameState(this.state, next)) return
    this.state = next
    this.opts.onChange?.(next)
  }
}
