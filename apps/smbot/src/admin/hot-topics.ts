/**
 * 社区热点话题：通过 AI Hot 官方开放接口读取最近 7 天的全部条目。
 * 上游按游标分页；内存快照链支持本后台分页、条件请求刷新与失败时回退，不持久化游标。
 */
import type { FastifyInstance } from "fastify"
import { log } from "../logger.js"

const AIHOT_ITEMS_URL = "https://aihot.news/api/v1/items?mode=all&window=7d&by=timeline&limit=100"
const AIHOT_ITEM_URL = "https://aihot.news/items"
const UPSTREAM_PAGE_SIZE = 100
const MAX_CHAIN_DEPTH = 20
const MAX_TOTAL = UPSTREAM_PAGE_SIZE * MAX_CHAIN_DEPTH
const DEFAULT_TIMEOUT_MS = 8_000
const LIST_TIMEOUT_MS = 15_000
const DEFAULT_CACHE_TTL_MS = 5 * 60_000
const MIN_CACHE_TTL_MS = 60_000
const FAILURE_COOLDOWN_MS = 10_000
const DEFAULT_HOURLY_BUDGET = 60
const HOUR_MS = 60 * 60_000
const BODY_MAX_BYTES = 2 * 1024 * 1024
const PAGE_SIZES = [10, 20, 40] as const
const CATEGORY_NAMES: Record<string, string> = {
  "ai-models": "模型",
  "ai-products": "产品",
  industry: "行业",
  paper: "论文",
  tip: "教程",
  opinion: "观点",
}

export type HotTopicPageSize = typeof PAGE_SIZES[number]

export interface HotTopicItem {
  id: string
  url: string
  originalUrl: string | null
  sourceName: string
  /** 原文发布时间，上游可能缺失；收录时间缺失或无效时页面回退展示它。 */
  publishedAt: string | null
  /** 收录时间：上游时间线的排序依据，与 AI Hot 网页上显示的时间一致。 */
  discoveredAt: string | null
  score: number | null
  title: string
  summary: string | null
  selected: boolean
  category: string | null
  attribution: { name: string, url: string | null } | null
}

export interface HotTopicsResponse {
  ok: true
  page: number
  pageSize: HotTopicPageSize
  total: number
  totalExact: boolean
  pageCount: number
  stale: boolean
  fetchedAt: string
  items: HotTopicItem[]
}

export interface HotTopicsOptions {
  timeoutMs?: number
  cacheTtlMs?: number
  hourlyBudget?: number
  fetch?: typeof globalThis.fetch
  now?: () => number
}

export interface HotTopicsService {
  list(page: number, pageSize: HotTopicPageSize): Promise<HotTopicsResponse>
}

interface ChainPage {
  items: HotTopicItem[]
  nextCursor: string | null
  hasMore: boolean
  etag: string | null
}

interface SnapshotChain {
  pages: ChainPage[]
  snapshotAt: number
  sMaxAgeMs: number
  /** 上游要求每次使用前重新确认（no-cache 或 s-maxage=0），这样的链不留新鲜期。 */
  revalidate: boolean
}

type FailureReason = "超时" | "网络" | "状态码" | "限流" | "游标失效" | "解析" | "预算用尽" | "冷却中"

class HotTopicsFailure extends Error {
  constructor(readonly reason: FailureReason, readonly invalidCursor = false) {
    super("hot_topics_unavailable")
  }
}

interface CachePolicy {
  sMaxAgeMs: number | null
  revalidate: boolean
}

type RequestResult =
  | { kind: "page", page: ChainPage, cache: CachePolicy }
  | { kind: "not-modified", cache: CachePolicy }

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value))
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null
  } catch {
    return null
  }
}

/** 详情地址只认不带用户信息的 AI Hot 官方地址，其余一律按条目 id 回到官方地址。 */
function aiHotItemUrl(value: unknown, id: string): string {
  const candidate = httpUrl(value)
  if (candidate) {
    const url = new URL(candidate)
    if (url.origin === "https://aihot.news" && !url.username && !url.password) return candidate
  }
  return `${AIHOT_ITEM_URL}/${id}`
}

/** 单条数据独立映射；id、标题无效或两个时间都无效时只丢弃当前条目。 */
function mapItem(value: unknown): HotTopicItem | null {
  const raw = record(value)
  if (!raw || typeof raw.id !== "string" || !/^[a-z0-9]{1,64}$/i.test(raw.id)) return null
  if (typeof raw.title !== "string" || !raw.title.trim()) return null
  const discoveredAt = validDate(raw.discoveredAt) ? raw.discoveredAt : null
  const publishedAt = validDate(raw.publishedAt) ? raw.publishedAt : null
  // 两个时间都无效的条目在时间线上无法定位，只丢弃这一条。
  if (!discoveredAt && !publishedAt) return null

  const links = record(raw.links)
  const source = record(raw.source)
  const attribution = record(raw.attribution)
  // 分类名查表只认自有键，避免 constructor、__proto__ 这类上游取值命中原型。
  const category = typeof raw.category === "string" && raw.category
    ? (Object.hasOwn(CATEGORY_NAMES, raw.category) ? CATEGORY_NAMES[raw.category]! : raw.category.slice(0, 40))
    : null

  return {
    id: raw.id,
    url: aiHotItemUrl(links?.aihot, raw.id),
    originalUrl: httpUrl(links?.original),
    sourceName: typeof source?.name === "string" ? source.name.trim().slice(0, 100) : "",
    publishedAt,
    discoveredAt,
    score: typeof raw.score === "number" && Number.isFinite(raw.score) && raw.score >= 0 && raw.score <= 100 ? raw.score : null,
    title: truncate(raw.title.trim(), 300),
    summary: typeof raw.summary === "string" && raw.summary.trim() ? truncate(raw.summary.trim(), 500) : null,
    selected: raw.selected === true,
    category,
    // 来源信息照留，但地址只保留 http(s)，名称限长，接口对外才是安全的。
    attribution: attribution && typeof attribution.name === "string" && attribution.name.trim()
      ? { name: truncate(attribution.name.trim(), 100), url: httpUrl(attribution.url) }
      : null,
  }
}

/** 读取上游的缓存指令：no-cache 或 s-maxage=0 表示每次使用前都要重新确认。 */
function cachePolicy(cacheControl: string | null): CachePolicy {
  const directives = (cacheControl ?? "").split(",").map((directive) => directive.trim().toLowerCase())
  const sMaxAge = directives.find((directive) => directive.startsWith("s-maxage="))
    ?.slice("s-maxage=".length)
    .replace(/^"+|"+$/g, "")
  const seconds = sMaxAge === undefined ? Number.NaN : Number(sMaxAge)
  return {
    sMaxAgeMs: Number.isSafeInteger(seconds) && seconds >= 0 ? seconds * 1000 : null,
    revalidate: seconds === 0 || directives.includes("no-cache"),
  }
}

function positiveInteger(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

function itemCount(chain: SnapshotChain): number {
  return chain.pages.reduce((total, entry) => total + entry.items.length, 0)
}

class AiHotTopics implements HotTopicsService {
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly hourlyBudget: number
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  /** 当前链：最近取到的连续条目，可能只取到一半；取数进度直接写在这里，中途失败不丢。 */
  private chain: SnapshotChain | null = null
  /** 被替换下来的上一条链：通常更深，取不到新数据时给深页兜底。 */
  private previous: SnapshotChain | null = null
  private requestTimes: number[] = []
  private cooldownUntil = 0
  private queue: Promise<void> = Promise.resolve()

  constructor(opts: HotTopicsOptions) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.hourlyBudget = opts.hourlyBudget ?? DEFAULT_HOURLY_BUDGET
    this.fetchImpl = opts.fetch ?? globalThis.fetch
    this.now = opts.now ?? Date.now
  }

  async list(page: number, pageSize: HotTopicPageSize): Promise<HotTopicsResponse> {
    const maxPageCount = Math.ceil(MAX_TOTAL / pageSize)
    if (page > maxPageCount) {
      return {
        ok: true, page, pageSize, total: MAX_TOTAL, totalExact: false, pageCount: maxPageCount,
        stale: false, fetchedAt: new Date(this.chain?.snapshotAt ?? this.now()).toISOString(), items: [],
      }
    }
    // 所有可能需要上游的调用共用一条队列；轮到调用时重新判断缓存，合并并发取数。
    const result = this.queue.then(() => this.listQueued(page, pageSize))
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private async listQueued(page: number, pageSize: HotTopicPageSize): Promise<HotTopicsResponse> {
    const needed = page * pageSize
    const deadline = this.now() + LIST_TIMEOUT_MS
    let restarted = false
    for (;;) {
      try {
        const chain = await this.obtain(needed, deadline)
        this.dropSurpassedPrevious()
        return this.respond(chain, page, pageSize, false)
      } catch (error) {
        const failure = error instanceof HotTopicsFailure ? error : this.failed("网络")
        if (failure.invalidCursor && !restarted) {
          // 游标与整串查询绑定；失效后旧链不可继续使用，同次调用只从头重试一次。
          restarted = true
          this.chain = null
          continue
        }
        const fallback = this.fallbackChain(needed)
        if (fallback) return this.respond(fallback, page, pageSize, true)
        throw failure
      }
    }
  }

  /** 取不到新数据时，用深度足够的链顶上：先看当前链（较新），再看被替换的旧链（较深）。 */
  private fallbackChain(needed: number): SnapshotChain | null {
    if (this.chain && this.satisfies(this.chain, needed)) return this.chain
    if (this.previous && this.satisfies(this.previous, needed)) return this.previous
    return null
  }

  private respond(chain: SnapshotChain, page: number, pageSize: HotTopicPageSize, stale: boolean): HotTopicsResponse {
    const items = chain.pages.flatMap((entry) => entry.items)
    const totalExact = chain.pages.length > 0 && !chain.pages[chain.pages.length - 1]!.hasMore
    const total = totalExact ? items.length : MAX_TOTAL
    return {
      ok: true,
      page,
      pageSize,
      total,
      totalExact,
      pageCount: Math.ceil(total / pageSize),
      stale,
      fetchedAt: new Date(chain.snapshotAt).toISOString(),
      items: items.slice((page - 1) * pageSize, page * pageSize),
    }
  }

  /** 按累计的有效条目数判断，不按上游页数：有条目被丢弃或某页不足 100 条时中间页也不会变短。 */
  private satisfies(chain: SnapshotChain, needed: number): boolean {
    if (itemCount(chain) >= needed || chain.pages.length >= MAX_CHAIN_DEPTH) return true
    const last = chain.pages[chain.pages.length - 1]
    return Boolean(last && !last.hasMore)
  }

  private fresh(chain: SnapshotChain): boolean {
    if (chain.pages.length === 0 || chain.revalidate) return false
    const ttl = Math.max(this.cacheTtlMs, chain.sMaxAgeMs, MIN_CACHE_TTL_MS)
    return this.now() - chain.snapshotAt < ttl
  }

  /** 让当前链取够 needed 条。新鲜够深直接用；不够深就沿游标续取；过期先确认第一页。 */
  private async obtain(needed: number, deadline: number): Promise<SnapshotChain> {
    const cached = this.chain
    if (cached && this.fresh(cached)) {
      await this.extend(cached, needed, deadline)
      return cached
    }
    if (cached) {
      const first = await this.requestPage(null, cached.pages[0]!.etag, deadline)
      if (first.kind === "not-modified") {
        cached.snapshotAt = this.now()
        this.applyPolicy(cached, first.cache)
        await this.extend(cached, needed, deadline)
        return cached
      }
      // 第一页已变化：另起新链，避免新旧游标页混排；旧链留作取数失败时的兜底。
      this.previous = cached
      this.chain = this.fromPage(first)
      await this.extend(this.chain, needed, deadline)
      return this.chain
    }
    const initial: SnapshotChain = { pages: [], snapshotAt: this.now(), sMaxAgeMs: 0, revalidate: false }
    this.chain = initial
    try {
      await this.extend(initial, needed, deadline)
    } finally {
      if (initial.pages.length === 0) this.chain = null
    }
    return initial
  }

  /** 沿游标续取到够数为止；每取到一页就写回链上，之后失败也不丢已取到的进度。 */
  private async extend(chain: SnapshotChain, needed: number, deadline: number): Promise<void> {
    while (!this.satisfies(chain, needed)) {
      if (chain.pages.length >= MAX_CHAIN_DEPTH) return
      const last = chain.pages[chain.pages.length - 1]
      if (last?.hasMore && !last.nextCursor) throw this.upstreamFailed("解析")
      const result = await this.requestPage(last?.nextCursor ?? null, null, deadline)
      if (result.kind !== "page") throw this.upstreamFailed("状态码")
      chain.pages.push(result.page)
      // 重新确认的对象始终是第一页，所以缓存指令以第一页为准；后续页只同步有效期。
      if (chain.pages.length === 1) this.applyPolicy(chain, result.cache)
      else if (result.cache.sMaxAgeMs !== null) chain.sMaxAgeMs = result.cache.sMaxAgeMs
    }
  }

  private fromPage(result: Extract<RequestResult, { kind: "page" }>): SnapshotChain {
    return {
      pages: [result.page], snapshotAt: this.now(),
      sMaxAgeMs: result.cache.sMaxAgeMs ?? 0, revalidate: result.cache.revalidate,
    }
  }

  private applyPolicy(chain: SnapshotChain, cache: CachePolicy): void {
    if (cache.sMaxAgeMs !== null) chain.sMaxAgeMs = cache.sMaxAgeMs
    chain.revalidate = cache.revalidate
  }

  private dropSurpassedPrevious(): void {
    if (this.chain && this.previous && itemCount(this.chain) >= itemCount(this.previous)) this.previous = null
  }

  private ensureRequestAllowed(deadline: number): void {
    const now = this.now()
    if (now >= deadline) throw this.failed("超时")
    if (now < this.cooldownUntil) throw this.failed("冷却中")
    const cutoff = now - HOUR_MS
    this.requestTimes = this.requestTimes.filter((time) => time > cutoff)
    if (this.requestTimes.length >= this.hourlyBudget) throw this.failed("预算用尽")
    // 只有真正即将调用 fetch 的请求才占用滚动小时预算。
    this.requestTimes.push(now)
  }

  private retryAfterSeconds(response: Response): number {
    const raw = response.headers.get("retry-after")?.trim() ?? ""
    if (!/^[1-9]\d*$/.test(raw)) return 60
    const value = Number(raw)
    return Number.isSafeInteger(value) ? value : 60
  }

  private async requestPage(cursor: string | null, etag: string | null, deadline: number): Promise<RequestResult> {
    this.ensureRequestAllowed(deadline)
    const url = new URL(AIHOT_ITEMS_URL)
    if (cursor !== null) url.searchParams.set("cursor", cursor)
    const headers: Record<string, string> = { accept: "application/json" }
    if (etag) headers["if-none-match"] = etag

    let response: Response
    try {
      // 不跟随重定向：请求只发给官方接口主机；单次超时取 8 秒与本次剩余时限的较小者。
      response = await this.fetchImpl(url.href, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.min(this.timeoutMs, deadline - this.now()))),
      })
    } catch (error) {
      throw this.upstreamFailed(this.isTimeout(error) ? "超时" : "网络")
    }

    if (response.status === 429 || response.status === 503) {
      this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + this.retryAfterSeconds(response) * 1000)
      throw this.failed("限流")
    }
    if (response.status === 400 && await this.hasInvalidCursor(response)) throw this.failed("游标失效", { invalidCursor: true })
    if (response.status === 304 && etag) return { kind: "not-modified", cache: cachePolicy(response.headers.get("cache-control")) }
    if (response.status !== 200) throw this.upstreamFailed("状态码", response.status)
    if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) throw this.upstreamFailed("解析")

    const text = await this.readBody(response)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw this.upstreamFailed("解析")
    }
    const root = record(body)
    const page = record(root?.page)
    if (root?.schemaVersion !== 1 || !Array.isArray(root.items) || !page || typeof page.hasMore !== "boolean") {
      throw this.upstreamFailed("解析")
    }
    const items = root.items.map(mapItem).filter((item): item is HotTopicItem => item !== null)
    return {
      kind: "page",
      page: {
        items,
        nextCursor: typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null,
        hasMore: page.hasMore,
        etag: response.headers.get("etag"),
      },
      cache: cachePolicy(response.headers.get("cache-control")),
    }
  }

  private async readBody(response: Response): Promise<string> {
    const rawLength = response.headers.get("content-length")
    const declaredLength = rawLength === null ? null : Number(rawLength)
    if (declaredLength !== null && Number.isFinite(declaredLength) && declaredLength > BODY_MAX_BYTES) throw this.upstreamFailed("解析")
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw this.upstreamFailed(this.isTimeout(error) ? "超时" : "解析")
    }
    if (Buffer.byteLength(text, "utf8") > BODY_MAX_BYTES) throw this.upstreamFailed("解析")
    return text
  }

  /** 仅读取有界 Problem 正文来识别游标错误，正文与底层异常均不进入日志。 */
  private async hasInvalidCursor(response: Response): Promise<boolean> {
    try {
      const rawLength = response.headers.get("content-length")
      if (rawLength !== null && Number(rawLength) > BODY_MAX_BYTES) return false
      const text = await response.text()
      if (Buffer.byteLength(text, "utf8") > BODY_MAX_BYTES) return false
      return record(JSON.parse(text))?.code === "invalid_cursor"
    } catch {
      return false
    }
  }

  private failed(reason: FailureReason, { invalidCursor = false, status }: { invalidCursor?: boolean, status?: number } = {}): HotTopicsFailure {
    log("热点话题", `上游获取失败（${reason}${status === undefined ? "" : ` ${status}`}）`)
    return new HotTopicsFailure(reason, invalidCursor)
  }

  /** 上游真的报错（超时、断连、异常状态、坏正文）后短暂停手：排队的请求不再逐个触网，避免瞬间耗尽小时预算。 */
  private upstreamFailed(reason: FailureReason, status?: number): HotTopicsFailure {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + FAILURE_COOLDOWN_MS)
    return this.failed(reason, { status })
  }

  private isTimeout(error: unknown): boolean {
    return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
  }
}

/** 可独立测试的模块工厂：外部请求、超时、缓存有效期、小时预算和时钟均可替换。 */
export function createHotTopics(opts: HotTopicsOptions = {}): HotTopicsService {
  return new AiHotTopics(opts)
}

export function registerHotTopicRoutes(app: FastifyInstance, hotTopics: HotTopicsService = createHotTopics()): void {
  app.get("/api/admin/community/hot-topics", async (req, reply) => {
    const query = req.query as { page?: unknown, pageSize?: unknown }
    const page = positiveInteger(query.page, 1)
    const rawPageSize = positiveInteger(query.pageSize, 20)
    const pageSize = PAGE_SIZES.find((size) => size === rawPageSize)
    if (page === null || rawPageSize === null || !pageSize) {
      return reply.code(400).send({ ok: false, error: "分页参数无效", code: "invalid_pagination" })
    }
    try {
      return await hotTopics.list(page, pageSize)
    } catch {
      return reply.code(503).send({ ok: false, error: "热点话题暂时取不到，请稍后重试", code: "hot_topics_unavailable" })
    }
  })
}
