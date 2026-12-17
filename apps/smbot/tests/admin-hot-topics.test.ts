/** AI Hot 官方开放接口：真实样本裁剪夹具 + 合成页面，所有外部请求均使用假 fetch，绝不触网。 */
import Fastify, { type FastifyInstance } from "fastify"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHotTopics, type HotTopicsOptions, type HotTopicsService } from "../src/admin/hot-topics.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

const ROUTE = "/api/admin/community/hot-topics"
const TOKEN = "test-token-value"
const AUTH = { authorization: `Bearer ${TOKEN}` }
const NOW = Date.UTC(2026, 11, 17, 4, 0, 0)
const HOUR_MS = 60 * 60_000
const LIST_TIMEOUT_MS = 15_000
const FIXTURE = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/aihot-items.sample.json", import.meta.url)), "utf8")) as {
  _comment: string
  schemaVersion: number
  query: Record<string, unknown>
  items: Array<Record<string, any>>
  page: Record<string, unknown>
}
const QUERY = {
  mode: "all", category: null, window: "7d", q: null, by: "timeline", ordering: "timelineDesc",
}

function itemId(index: number, prefix = "n"): string {
  return `${prefix}${String(index).padStart(4, "0")}`
}

function syntheticItem(index: number, overrides: Record<string, unknown> = {}, prefix = "n"): Record<string, any> {
  const id = itemId(index, prefix)
  return {
    id,
    title: `合成标题 ${id}`,
    originalTitle: null,
    summary: `合成摘要 ${id}`,
    source: { name: "合成来源" },
    links: { aihot: `https://aihot.news/items/${id}`, original: `https://example.com/items/${id}` },
    publishedAt: new Date(NOW - index * 1000).toISOString(),
    discoveredAt: new Date(NOW - index * 1000 + 500).toISOString(),
    category: "ai-models",
    score: index % 101,
    selected: index % 2 === 0,
    reason: null,
    attribution: { name: "AIHOT", url: `https://aihot.news/items/${id}` },
    ...overrides,
  }
}

function syntheticItems(start: number, count: number, prefix = "n"): Array<Record<string, any>> {
  return Array.from({ length: count }, (_, offset) => syntheticItem(start + offset, {}, prefix))
}

function payload(items: unknown[], hasMore = true, nextCursor: string | null = hasMore ? "next-cursor" : null): Record<string, unknown> {
  return {
    schemaVersion: 1,
    query: QUERY,
    items,
    page: { count: items.length, hasMore, nextCursor },
  }
}

function syntheticPage(start: number, count: number, hasMore: boolean, prefix = "n", nextCursor?: string): Record<string, unknown> {
  return payload(syntheticItems(start, count, prefix), hasMore, hasMore ? nextCursor ?? `cursor-${start + count}` : null)
}

function expectedIds(start: number, count: number, prefix = "n"): string[] {
  return Array.from({ length: count }, (_, offset) => itemId(start + offset, prefix))
}

function jsonResponse(body: unknown, opts: { status?: number, etag?: string, sMaxAge?: number, headers?: Record<string, string> } = {}): Response {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", ...(opts.headers ?? {}) }
  if (opts.etag) headers.etag = opts.etag
  if (opts.sMaxAge !== undefined) headers["cache-control"] = `public, must-revalidate, max-age=${opts.sMaxAge}, s-maxage=${opts.sMaxAge}`
  return new Response(JSON.stringify(body), { status: opts.status ?? 200, headers })
}

function notModified(opts: { etag?: string, sMaxAge?: number } = {}): Response {
  const headers: Record<string, string> = {}
  if (opts.etag) headers.etag = opts.etag
  if (opts.sMaxAge !== undefined) headers["cache-control"] = `public, must-revalidate, s-maxage=${opts.sMaxAge}`
  return new Response(null, { status: 304, headers })
}

function problemResponse(status: number, code: string, retryAfter?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/problem+json" }
  if (retryAfter !== undefined) headers["retry-after"] = retryAfter
  return new Response(JSON.stringify({
    type: "about:blank", title: "Problem", status, detail: "上游私密错误正文", code, requestId: "private-request-id",
  }), { status, headers })
}

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>

function fetchMock(handler: FetchHandler): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(input, init))
}

function service(fetchImpl: ReturnType<typeof vi.fn>, opts: Omit<HotTopicsOptions, "fetch"> = {}): HotTopicsService {
  return createHotTopics({ ...opts, fetch: fetchImpl as unknown as typeof globalThis.fetch })
}

function cursorOf(input: string | URL | Request): string | null {
  return new URL(String(input)).searchParams.get("cursor")
}

const cleanups: Array<() => Promise<void> | void> = []
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

async function setup(hotTopics: HotTopicsService): Promise<{ app: FastifyInstance }> {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-hot-topics-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({ bot_display_name: "服务经理Bot" }))
  const loader = new ConfigLoader(base)
  loader.load()
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: TOKEN,
    hostDiagnostics: false,
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
    hotTopics,
  })
  cleanups.push(async () => {
    await app.close()
    rmSync(base, { recursive: true, force: true })
  })
  return { app }
}

describe("AI Hot 条目映射", () => {
  it("真实样本的每个对外字段均正确映射，分类名与网站一致", async () => {
    expect(Buffer.byteLength(JSON.stringify(FIXTURE), "utf8")).toBeLessThan(20 * 1024)
    expect(FIXTURE._comment).toContain("真实第一页响应")
    expect(FIXTURE.items).toHaveLength(5)
    // 夹具是从真实第一页裁出的 5 条，这里把末尾标记改成「没有下一页」，映射才不会沿游标继续取。
    const lastPage = { ...FIXTURE, page: { ...FIXTURE.page, hasMore: false, nextCursor: null } }
    const fetchImpl = fetchMock(async () => jsonResponse(lastPage))
    const result = await service(fetchImpl, { now: () => NOW }).list(1, 20)
    expect(result).toMatchObject({ total: 5, totalExact: true, pageCount: 1 })
    const categories = ["模型", "产品", "模型", "行业", "模型"]
    expect(result.items).toEqual(FIXTURE.items.map((raw, index) => ({
      id: raw.id,
      url: raw.links.aihot,
      originalUrl: raw.links.original,
      sourceName: raw.source.name,
      publishedAt: raw.publishedAt,
      discoveredAt: raw.discoveredAt,
      score: raw.score,
      title: raw.title,
      summary: raw.summary,
      selected: raw.selected,
      category: categories[index],
      attribution: raw.attribution,
    })))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("收录时间与发布时间各自独立保留，缺失记为 null；无效 id、标题或两个时间的条目被丢弃", async () => {
    const noDiscovered = syntheticItem(1, { discoveredAt: null })
    const invalidDiscovered = syntheticItem(5, { discoveredAt: "not-a-date" })
    const invalidPublished = syntheticItem(6, { publishedAt: "not-a-date" })
    const items = [
      noDiscovered,
      syntheticItem(2, { id: "bad-id" }),
      syntheticItem(3, { title: "  \n " }),
      syntheticItem(4, { publishedAt: null, discoveredAt: "invalid" }),
      invalidDiscovered,
      invalidPublished,
    ]
    const result = await service(fetchMock(async () => jsonResponse(payload(items, false)))).list(1, 20)
    expect(result.items.map((item) => item.id)).toEqual([itemId(1), itemId(5), itemId(6)])
    expect(result.items.map((item) => [item.publishedAt, item.discoveredAt])).toEqual([
      [noDiscovered.publishedAt, null],
      [invalidDiscovered.publishedAt, null],
      [null, invalidPublished.discoveredAt],
    ])
    expect(result.total).toBe(3)
    expect(result.totalExact).toBe(true)
  })

  it("非法 AI Hot 主机回退到本站详情地址，原文只保留合法 http(s)，其他可空字段按规格处理", async () => {
    const raw = syntheticItem(8, {
      links: { aihot: "https://aihot.news.evil.example/items/n0008", original: "javascript:alert(1)" },
      source: { name: "  来源名称  " },
      score: 101,
      category: "future-category",
      summary: "   ",
      selected: "true",
      attribution: { name: 123, url: "https://aihot.news" },
    })
    const missingAttribution = syntheticItem(9)
    delete missingAttribution.attribution
    const result = await service(fetchMock(async () => jsonResponse(payload([raw, missingAttribution], false)))).list(1, 20)
    expect(result.items[0]).toMatchObject({
      url: "https://aihot.news/items/n0008",
      originalUrl: null,
      sourceName: "来源名称",
      score: null,
      category: "future-category",
      summary: null,
      selected: false,
      attribution: null,
    })
    expect(result.items[1]?.attribution).toBeNull()
  })

  it("标题、摘要、来源和未知分类按各自上限截断；attribution 名称去空白限长，地址只保留 http(s)", async () => {
    const raw = syntheticItem(9, {
      title: `  ${"题".repeat(301)}  `,
      summary: `  ${"摘".repeat(501)}  `,
      source: { name: ` ${"源".repeat(101)} ` },
      category: "未".repeat(41),
      attribution: { name: ` ${"名".repeat(101)} `, url: "javascript:alert(1)" },
      originalUrl: undefined,
    })
    raw.links.original = "ftp://example.com/file"
    const result = await service(fetchMock(async () => jsonResponse(payload([raw], false)))).list(1, 20)
    expect(result.items[0]).toMatchObject({
      title: `${"题".repeat(300)}…`,
      summary: `${"摘".repeat(500)}…`,
      sourceName: "源".repeat(100),
      category: "未".repeat(40),
      originalUrl: null,
      attribution: { name: `${"名".repeat(100)}…`, url: null },
    })
  })

  it("attribution 名称保留时地址照常规范化为合法 http(s)", async () => {
    const raw = syntheticItem(9, { attribution: { name: " 原始作者 ", url: "HTTPS://Example.com/a" } })
    const result = await service(fetchMock(async () => jsonResponse(payload([raw], false)))).list(1, 20)
    expect(result.items[0]?.attribution).toEqual({ name: "原始作者", url: "https://example.com/a" })
  })

  it("详情地址带用户信息时回退官方地址；id 超过 64 位的条目被丢弃", async () => {
    const withUserInfo = syntheticItem(1, { links: { aihot: "https://someone@aihot.news/items/n0001", original: null } })
    const items = [withUserInfo, syntheticItem(2, { id: "a".repeat(65) }), syntheticItem(3, { id: "b".repeat(64), links: { aihot: null, original: null } })]
    const result = await service(fetchMock(async () => jsonResponse(payload(items, false)))).list(1, 20)
    expect(result.items.map((item) => item.id)).toEqual([itemId(1), "b".repeat(64)])
    expect(result.items[0]?.url).toBe("https://aihot.news/items/n0001")
    expect(result.items[1]?.url).toBe("https://aihot.news/items/" + "b".repeat(64))
  })

  it("分类取值恰为原型键时不查表，按未知分类原样保留", async () => {
    const items = ["constructor", "__proto__", "toString"].map((category, index) => syntheticItem(index, { category }))
    const result = await service(fetchMock(async () => jsonResponse(payload(items, false)))).list(1, 20)
    expect(result.items.map((item) => item.category)).toEqual(["constructor", "__proto__", "toString"])
  })

  it("六种已知分类全部转成显示名，未知分类保留，缺失分类为 null", async () => {
    const values = ["ai-models", "ai-products", "industry", "paper", "tip", "opinion", "new-kind", null]
    const items = values.map((category, index) => syntheticItem(index, { category }))
    const result = await service(fetchMock(async () => jsonResponse(payload(items, false)))).list(1, 20)
    expect(result.items.map((item) => item.category)).toEqual(["模型", "产品", "行业", "论文", "教程", "观点", "new-kind", null])
  })
})

describe("快照链分页与缓存", () => {
  it("pageSize=20 的第 1–5 页只取上游第一页，第 6 页沿游标取第二页；10/40 条切片也正确", async () => {
    const fetchImpl = fetchMock(async (input) => {
      const cursor = cursorOf(input)
      if (cursor === null) return jsonResponse(syntheticPage(0, 100, true, "n", "cursor-2"))
      if (cursor === "cursor-2") return jsonResponse(syntheticPage(100, 100, true, "n", "cursor-3"))
      throw new Error("unexpected cursor")
    })
    const hotTopics = service(fetchImpl, { now: () => NOW })
    for (let page = 1; page <= 5; page++) {
      const result = await hotTopics.list(page, 20)
      expect(result.items.map((item) => item.id)).toEqual(expectedIds((page - 1) * 20, 20))
      expect(result).toMatchObject({ page, pageSize: 20, total: 2000, totalExact: false, pageCount: 100, stale: false })
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const sixth = await hotTopics.list(6, 20)
    expect(sixth.items.map((item) => item.id)).toEqual(expectedIds(100, 20))
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect((await hotTopics.list(4, 10)).items.map((item) => item.id)).toEqual(expectedIds(30, 10))
    expect((await hotTopics.list(2, 40)).items.map((item) => item.id)).toEqual(expectedIds(40, 40))
    expect((await hotTopics.list(3, 40)).items.map((item) => item.id)).toEqual(expectedIds(80, 40))
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const firstUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]))
    expect(firstUrl.origin + firstUrl.pathname).toBe("https://aihot.news/api/v1/items")
    expect(Object.fromEntries(firstUrl.searchParams)).toEqual({ mode: "all", window: "7d", by: "timeline", limit: "100" })
    expect(new URL(String(fetchImpl.mock.calls[1]?.[0])).searchParams.get("cursor")).toBe("cursor-2")
    for (const call of fetchImpl.mock.calls) {
      expect(call[1]?.headers).toEqual({ accept: "application/json" })
      expect(call[1]?.headers).not.toHaveProperty("user-agent")
      expect(call[1]?.headers).not.toHaveProperty("accept-encoding")
      expect(call[1]?.redirect).toBe("manual")
    }
  })

  it("有条目被丢弃或某页不足 100 条时按有效条目数加深，中间页不会变短", async () => {
    const fetchImpl = fetchMock(async (input) => {
      if (cursorOf(input) !== null) return jsonResponse(syntheticPage(100, 100, true, "n", "three"))
      const items = syntheticItems(0, 100)
      for (let index = 0; index < 30; index += 1) items[index * 3] = { ...items[index * 3], title: "  " }
      return jsonResponse(payload(items, true, "two"))
    })
    const hotTopics = service(fetchImpl, { now: () => NOW })
    const fifth = await hotTopics.list(5, 20)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    // 有效序列：0–99 中去掉 90 以内 3 的倍数（剩 70 条），再接第二页的 100–199。
    const valid = [...Array.from({ length: 100 }, (_, index) => index).filter((index) => index >= 90 || index % 3 !== 0), ...Array.from({ length: 100 }, (_, index) => 100 + index)]
    expect(valid).toHaveLength(170)
    expect(fifth.items.map((item) => item.id)).toEqual(valid.slice(80, 100).map((index) => itemId(index)))
    expect(fifth).toMatchObject({ total: 2000, totalExact: false, pageCount: 100 })
    expect((await hotTopics.list(1, 20)).items.map((item) => item.id)).toEqual(valid.slice(0, 20).map((index) => itemId(index)))
  })

  it("往深处取数中途失败时保留已取到的页，冷却结束后接着取而不是从头再来", async () => {
    let now = NOW
    let failSecond = true
    const fetchImpl = fetchMock(async (input) => cursorOf(input) === null
      ? jsonResponse(syntheticPage(0, 100, true, "n", "two"))
      : failSecond
        ? new Response("上游私密正文", { status: 500 })
        : jsonResponse(syntheticPage(100, 100, true, "n", "three")))
    const hotTopics = service(fetchImpl, { now: () => now })
    await expect(hotTopics.list(6, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await expect(hotTopics.list(6, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    failSecond = false
    now += 10_001
    const sixth = await hotTopics.list(6, 20)
    expect(sixth.items.map((item) => item.id)).toEqual(expectedIds(100, 20))
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(cursorOf(fetchImpl.mock.calls[2]![0])).toBe("two")
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs).toContain("上游获取失败（状态码 500）")
    expect(logs).toContain("上游获取失败（冷却中）")
    expect(logs).not.toContain("上游私密正文")
  })

  it("浅页刷新换上新链后，深页取不到数时仍由更深的旧链兜底", async () => {
    let now = NOW
    let refreshing = false
    let failDeep = false
    const fetchImpl = fetchMock(async (input) => {
      const cursor = cursorOf(input)
      if (!refreshing) {
        if (cursor === null) return jsonResponse(syntheticPage(0, 100, true, "old", "old-2"), { etag: "old-etag" })
        if (cursor === "old-2") return jsonResponse(syntheticPage(100, 100, true, "old", "old-3"))
      } else {
        if (cursor === null) return jsonResponse(syntheticPage(0, 100, true, "new", "new-2"), { etag: "new-etag" })
        if (failDeep) return new Response(null, { status: 500 })
        return jsonResponse(syntheticPage(100, 100, true, "new", "new-3"))
      }
      throw new Error("unexpected cursor")
    })
    const hotTopics = service(fetchImpl, { now: () => now })
    const old = await hotTopics.list(3, 40)
    expect(old.items.map((item) => item.id)).toEqual(expectedIds(80, 40, "old"))

    now += 300_001
    refreshing = true
    expect((await hotTopics.list(1, 20)).items.map((item) => item.id)).toEqual(expectedIds(0, 20, "new"))
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    failDeep = true
    const stale = await hotTopics.list(3, 40)
    expect(stale).toMatchObject({ stale: true, fetchedAt: old.fetchedAt })
    expect(stale.items.map((item) => item.id)).toEqual(expectedIds(80, 40, "old"))
    expect(fetchImpl).toHaveBeenCalledTimes(4)

    failDeep = false
    now += 10_001
    const fresh = await hotTopics.list(3, 40)
    expect(fresh.stale).toBe(false)
    expect(fresh.items.map((item) => item.id)).toEqual(expectedIds(80, 40, "new"))
    expect(fetchImpl).toHaveBeenCalledTimes(5)
  })

  it.each([
    { name: "no-cache", cacheControl: "no-cache" },
    { name: "s-maxage=0", cacheControl: "public, max-age=58, s-maxage=0" },
  ])("上游要求每次重新确认（$name）：不留新鲜期，每次都带 ETag 确认", async ({ cacheControl }) => {
    let now = NOW
    const fetchImpl = fetchMock(async (_input, init) => init?.headers && "if-none-match" in init.headers
      ? new Response(null, { status: 304, headers: { etag: 'W/"page-one"', "cache-control": cacheControl } })
      : jsonResponse(syntheticPage(0, 100, true), { etag: 'W/"page-one"', headers: { "cache-control": cacheControl } }))
    const hotTopics = service(fetchImpl, { now: () => now })
    const first = await hotTopics.list(1, 20)
    const second = await hotTopics.list(1, 20)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[1]?.[1]?.headers).toEqual({ accept: "application/json", "if-none-match": 'W/"page-one"' })
    expect(second).toMatchObject({ stale: false, fetchedAt: first.fetchedAt })
    now += 1
    expect((await hotTopics.list(1, 20)).fetchedAt).toBe(new Date(now).toISOString())
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it.each([
    { name: "s-maxage 高于注入值", cacheTtlMs: 1000, sMaxAge: 120, freshAt: 60_001, expiresAt: 120_000 },
    { name: "注入值高于 s-maxage", cacheTtlMs: 180_000, sMaxAge: 30, freshAt: 120_000, expiresAt: 180_000 },
    { name: "有效期不低于 60 秒", cacheTtlMs: 1, sMaxAge: 1, freshAt: 59_999, expiresAt: 60_000 },
  ])("缓存有效期：$name；过期 304 只确认并更新 fetchedAt", async ({ cacheTtlMs, sMaxAge, freshAt, expiresAt }) => {
    let now = NOW
    const fetchImpl = fetchMock(async () => fetchImpl.mock.calls.length === 1
      ? jsonResponse(syntheticPage(0, 100, true), { etag: 'W/"page-one"', sMaxAge })
      : notModified({ etag: 'W/"page-one"', sMaxAge }))
    const hotTopics = service(fetchImpl, { now: () => now, cacheTtlMs })
    const first = await hotTopics.list(1, 20)
    now = NOW + freshAt
    expect((await hotTopics.list(1, 20)).fetchedAt).toBe(first.fetchedAt)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now = NOW + expiresAt
    const revalidated = await hotTopics.list(1, 20)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[1]?.[1]?.headers).toEqual({ accept: "application/json", "if-none-match": 'W/"page-one"' })
    expect(revalidated.stale).toBe(false)
    expect(revalidated.fetchedAt).toBe(new Date(now).toISOString())
    expect(revalidated.items).toEqual(first.items)
  })

  it("新鲜链按需加深不延长较早取回页面的新鲜期，到期后仍带 ETag 重新确认", async () => {
    let now = NOW
    const fetchImpl = fetchMock(async (input, init) => {
      if (init?.headers && "if-none-match" in init.headers) return notModified({ etag: 'W/"page-one"' })
      return cursorOf(input) === null
        ? jsonResponse(syntheticPage(0, 100, true, "n", "two"), { etag: 'W/"page-one"' })
        : jsonResponse(syntheticPage(100, 100, true, "n", "three"))
    })
    const hotTopics = service(fetchImpl, { now: () => now })
    const first = await hotTopics.list(1, 20)
    now = NOW + 290_000
    const sixth = await hotTopics.list(6, 20)
    expect(sixth.items.map((item) => item.id)).toEqual(expectedIds(100, 20))
    expect(sixth.fetchedAt).toBe(first.fetchedAt)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    now = NOW + 300_001
    const revalidated = await hotTopics.list(6, 20)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(fetchImpl.mock.calls[2]?.[1]?.headers).toEqual({ accept: "application/json", "if-none-match": 'W/"page-one"' })
    expect(revalidated).toMatchObject({ stale: false, fetchedAt: new Date(now).toISOString() })
    expect(revalidated.items.map((item) => item.id)).toEqual(expectedIds(100, 20))
  })

  it("过期第一页回 200 但新链后续页失败时，保留并返回深度足够的旧链", async () => {
    let now = NOW
    let refreshing = false
    const fetchImpl = fetchMock(async (input) => {
      const cursor = cursorOf(input)
      if (!refreshing) {
        if (cursor === null) return jsonResponse(syntheticPage(0, 100, true, "old", "old-2"), { etag: "old-etag" })
        if (cursor === "old-2") return jsonResponse(syntheticPage(100, 100, true, "old", "old-3"))
      } else {
        if (cursor === null) return jsonResponse(syntheticPage(0, 100, true, "new", "new-2"), { etag: "new-etag" })
        if (cursor === "new-2") return problemResponse(500, "internal")
      }
      throw new Error("unexpected cursor")
    })
    const hotTopics = service(fetchImpl, { now: () => now })
    const old = await hotTopics.list(3, 40)
    expect(old.items.map((item) => item.id)).toEqual(expectedIds(80, 40, "old"))
    now += 300_001
    refreshing = true
    const stale = await hotTopics.list(3, 40)
    expect(stale.stale).toBe(true)
    expect(stale.fetchedAt).toBe(old.fetchedAt)
    expect(stale.items.map((item) => item.id)).toEqual(expectedIds(80, 40, "old"))
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it("过期第一页回 200 且新链取够后整体替换，跨页拼接无重复、无缺口", async () => {
    let now = NOW
    let refreshing = false
    const fetchImpl = fetchMock(async (input) => {
      const cursor = cursorOf(input)
      const prefix = refreshing ? "new" : "old"
      if (cursor === null) return jsonResponse(syntheticPage(0, 100, true, prefix, `${prefix}-2`), { etag: `${prefix}-etag` })
      if (cursor === `${prefix}-2`) return jsonResponse(syntheticPage(100, 100, true, prefix, `${prefix}-3`))
      throw new Error("unexpected cursor")
    })
    const hotTopics = service(fetchImpl, { now: () => now })
    await hotTopics.list(3, 40)
    now += 300_001
    refreshing = true
    const replaced = await hotTopics.list(3, 40)
    expect(replaced.stale).toBe(false)
    expect(replaced.items.map((item) => item.id)).toEqual(expectedIds(80, 40, "new"))
    expect(fetchImpl).toHaveBeenCalledTimes(4)

    const fifth = await hotTopics.list(5, 20)
    const sixth = await hotTopics.list(6, 20)
    expect([...fifth.items, ...sixth.items].map((item) => item.id)).toEqual(expectedIds(80, 40, "new"))
    expect(new Set([...fifth.items, ...sixth.items].map((item) => item.id)).size).toBe(40)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it("翻到 hasMore=false 后 totalExact=true 且 total 准确，未翻到时使用 2000 上限", async () => {
    const fetchImpl = fetchMock(async (input) => cursorOf(input) === null
      ? jsonResponse(syntheticPage(0, 100, true, "n", "last-page"))
      : jsonResponse(syntheticPage(100, 30, false)))
    const hotTopics = service(fetchImpl, { now: () => NOW })
    const first = await hotTopics.list(1, 20)
    expect(first).toMatchObject({ total: 2000, totalExact: false, pageCount: 100 })
    const sixth = await hotTopics.list(6, 20)
    expect(sixth).toMatchObject({ total: 130, totalExact: true, pageCount: 7 })
    expect(sixth.items.map((item) => item.id)).toEqual(expectedIds(100, 20))
    expect((await hotTopics.list(7, 20)).items.map((item) => item.id)).toEqual(expectedIds(120, 10))
    const beyond = await hotTopics.list(8, 20)
    expect(beyond).toMatchObject({ total: 130, totalExact: true, pageCount: 7, items: [] })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("同一页并发调用串行合并，只发一次上游请求", async () => {
    let release!: (response: Response) => void
    const fetchImpl = fetchMock(() => new Promise<Response>((resolve) => { release = resolve }))
    const hotTopics = service(fetchImpl, { now: () => NOW })
    const one = hotTopics.list(1, 20)
    const two = hotTopics.list(1, 20)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    release(jsonResponse(syntheticPage(0, 100, true)))
    const [first, second] = await Promise.all([one, two])
    expect(second).toEqual(first)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("失败、预算与游标状态", () => {
  it("没有缓存时网络失败回固定 503，不回显底层异常；有过期缓存时回 stale:true", async () => {
    const network = fetchMock(async () => { throw new Error("private socket detail") })
    const { app } = await setup(service(network))
    const failed = await app.inject({ method: "GET", url: ROUTE, headers: AUTH })
    expect(failed.statusCode).toBe(503)
    expect(failed.json()).toEqual({ ok: false, error: "热点话题暂时取不到，请稍后重试", code: "hot_topics_unavailable" })
    expect(failed.body).not.toContain("private socket detail")
    expect(String(vi.mocked(console.log).mock.calls[0]?.[0])).toContain("上游获取失败（网络）")
    await app.close()

    let now = NOW
    let fail = false
    const fetchImpl = fetchMock(async () => fail
      ? new Response("上游私密正文", { status: 500 })
      : jsonResponse(syntheticPage(0, 100, true)))
    const hotTopics = service(fetchImpl, { now: () => now })
    const first = await hotTopics.list(1, 20)
    now += 300_001
    fail = true
    const stale = await hotTopics.list(1, 20)
    expect(stale.stale).toBe(true)
    expect(stale.items).toEqual(first.items)
    expect(stale.fetchedAt).toBe(first.fetchedAt)
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs).toContain("上游获取失败（状态码 500）")
    expect(logs).not.toContain("上游私密正文")
  })

  it("上游持续快速报错时进入短冷却，排队的并发请求不会逐个触网耗尽预算", async () => {
    let now = NOW
    let failing = true
    const fetchImpl = fetchMock(async () => {
      if (failing) throw new Error("private socket detail")
      return jsonResponse(syntheticPage(0, 100, true))
    })
    const hotTopics = service(fetchImpl, { now: () => now })
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => hotTopics.list(1, 20)))
    expect(results.every((result) => result.status === "rejected")).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    failing = false
    now += 10_000
    expect((await hotTopics.list(1, 20)).stale).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("第一页声明还有下一页却没有游标按解析失败处理；429 未带 Retry-After 时冷却 60 秒", async () => {
    const broken = fetchMock(async () => jsonResponse({ ...payload(syntheticItems(0, 100)), page: { count: 100, hasMore: true, nextCursor: null } }))
    await expect(service(broken).list(6, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(broken).toHaveBeenCalledTimes(1)
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("上游获取失败（解析）")

    let now = NOW
    let limited = true
    const fetchImpl = fetchMock(async () => limited ? problemResponse(429, "rate_limited") : jsonResponse(syntheticPage(0, 100, false)))
    const hotTopics = service(fetchImpl, { now: () => now })
    await expect(hotTopics.list(1, 20)).rejects.toThrow("hot_topics_unavailable")
    now += 59_000
    await expect(hotTopics.list(1, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    now += 1_000
    limited = false
    expect((await hotTopics.list(1, 20)).stale).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("滚动小时预算用尽后不再请求，有旧链回 stale、无旧链失败，一小时后恢复", async () => {
    let now = NOW
    let recovering = false
    const fetchImpl = fetchMock(async (input) => {
      if (recovering) return notModified()
      return cursorOf(input) === null
        ? jsonResponse(syntheticPage(0, 100, true, "n", "two"), { etag: "one" })
        : jsonResponse(syntheticPage(100, 100, true, "n", "three"))
    })
    const hotTopics = service(fetchImpl, { now: () => now, cacheTtlMs: 1000, hourlyBudget: 2 })
    await hotTopics.list(6, 20)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    now += 60_001
    const stale = await hotTopics.list(1, 20)
    expect(stale.stale).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const noCacheFetch = fetchMock(async () => jsonResponse(syntheticPage(0, 100, false)))
    await expect(service(noCacheFetch, { hourlyBudget: 0 }).list(1, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(noCacheFetch).not.toHaveBeenCalled()

    now += HOUR_MS
    recovering = true
    const recovered = await hotTopics.list(1, 20)
    expect(recovered.stale).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs).toContain("上游获取失败（预算用尽）")
  })

  it.each([429, 503])("上游 %i 后按 Retry-After 冷却，冷却期不请求，结束后恢复", async (status) => {
    let now = NOW
    let phase: "fill" | "fail" | "recover" = "fill"
    const fetchImpl = fetchMock(async () => {
      if (phase === "fill") return jsonResponse(syntheticPage(0, 100, true), { etag: "one" })
      if (phase === "fail") return problemResponse(status, status === 429 ? "rate_limited" : "overloaded", "120")
      return notModified()
    })
    const hotTopics = service(fetchImpl, { now: () => now, cacheTtlMs: 1000 })
    await hotTopics.list(1, 20)
    now += 60_001
    phase = "fail"
    expect((await hotTopics.list(1, 20)).stale).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    now += 60_000
    expect((await hotTopics.list(1, 20)).stale).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    now += 60_000
    phase = "recover"
    expect((await hotTopics.list(1, 20)).stale).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs).toContain("上游获取失败（限流）")
    expect(logs).toContain("上游获取失败（冷却中）")
  })

  it("invalid_cursor 丢弃旧链并从第一页重来一次，新链按新游标取够后成功", async () => {
    let restarted = false
    const fetchImpl = fetchMock(async (input) => {
      const cursor = cursorOf(input)
      if (cursor === null) {
        return jsonResponse(syntheticPage(0, 100, true, restarted ? "new" : "old", restarted ? "new-2" : "old-2"))
      }
      if (cursor === "old-2") {
        restarted = true
        return problemResponse(400, "invalid_cursor")
      }
      if (cursor === "new-2") return jsonResponse(syntheticPage(100, 100, true, "new", "new-3"))
      throw new Error("unexpected cursor")
    })
    const hotTopics = service(fetchImpl, { now: () => NOW })
    await hotTopics.list(1, 20)
    const result = await hotTopics.list(6, 20)
    expect(result.stale).toBe(false)
    expect(result.items.map((item) => item.id)).toEqual(expectedIds(100, 20, "new"))
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    expect(fetchImpl.mock.calls.map((call) => cursorOf(call[0]))).toEqual([null, "old-2", null, "new-2"])
  })

  it("同次调用连续两次 invalid_cursor 后失败，不再发第三次重试", async () => {
    const fetchImpl = fetchMock(async (input) => cursorOf(input) === null
      ? jsonResponse(syntheticPage(0, 100, true, "n", "bad-cursor"))
      : problemResponse(400, "invalid_cursor"))
    await expect(service(fetchImpl, { now: () => NOW }).list(6, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs.match(/游标失效/g)).toHaveLength(2)
  })
})

describe("响应边界与管理路由", () => {
  it("非 JSON、schemaVersion 错误、声明或实际正文超 2 MiB 均按解析失败处理且不读超限声明正文", async () => {
    const declared = jsonResponse(payload([], false), { headers: { "content-length": String(2 * 1024 * 1024 + 1) } })
    const readBody = vi.spyOn(declared, "text")
    const oversized = JSON.stringify({ ...payload([], false), privateBody: "x".repeat(2 * 1024 * 1024 + 1) })
    const cases: Array<{ response: () => Response, reason: string }> = [
      { response: () => new Response("上游私密正文", { status: 200, headers: { "content-type": "text/plain" } }), reason: "解析" },
      { response: () => jsonResponse({ ...payload([], false), schemaVersion: 2 }), reason: "解析" },
      { response: () => declared, reason: "解析" },
      { response: () => new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }), reason: "解析" },
    ]
    for (const testCase of cases) {
      const hotTopics = service(fetchMock(testCase.response))
      await expect(hotTopics.list(1, 20)).rejects.toThrow("hot_topics_unavailable")
    }
    expect(readBody).not.toHaveBeenCalled()
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs.match(/上游获取失败（解析）/g)).toHaveLength(4)
    expect(logs).not.toContain("上游私密正文")
    expect(logs).not.toContain("privateBody")
  })

  it("单请求超时只记录超时类别；总时限用完后不再发下一个请求", async () => {
    const timeoutFetch = fetchMock((_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (!signal) throw new Error("missing abort signal")
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    }))
    await expect(service(timeoutFetch, { timeoutMs: 5 }).list(1, 20)).rejects.toThrow("hot_topics_unavailable")

    let now = NOW
    const slowFetch = fetchMock(async () => {
      now += LIST_TIMEOUT_MS
      return jsonResponse(syntheticPage(0, 100, true, "n", "two"))
    })
    await expect(service(slowFetch, { now: () => now }).list(6, 20)).rejects.toThrow("hot_topics_unavailable")
    expect(slowFetch).toHaveBeenCalledTimes(1)
    const logs = vi.mocked(console.log).mock.calls.flat().join("\n")
    expect(logs.match(/上游获取失败（超时）/g)).toHaveLength(2)
    expect(logs).not.toContain("missing abort signal")
  })

  it("最后一页迟到但成功时照常返回，不因为超过总时限而丢弃", async () => {
    let now = NOW
    const lateFetch = fetchMock(async (input) => {
      const first = cursorOf(input) === null
      now += first ? 9_000 : 7_000
      return jsonResponse(first ? syntheticPage(0, 100, true, "n", "two") : syntheticPage(100, 100, true, "n", "three"))
    })
    const result = await service(lateFetch, { now: () => now }).list(6, 20)
    expect(result.items.map((item) => item.id)).toEqual(expectedIds(100, 20))
    expect(result.stale).toBe(false)
    expect(lateFetch).toHaveBeenCalledTimes(2)
  })

  it("路由成功响应含完整分页字段，默认 pageSize=20 且禁止缓存", async () => {
    const fetchImpl = fetchMock(async () => jsonResponse(syntheticPage(0, 100, true)))
    const { app } = await setup(service(fetchImpl, { now: () => NOW }))
    const response = await app.inject({ method: "GET", url: ROUTE, headers: AUTH })
    expect(response.statusCode).toBe(200)
    expect(response.headers["cache-control"]).toBe("no-store")
    expect(response.json()).toMatchObject({
      ok: true, page: 1, pageSize: 20, total: 2000, totalExact: false, pageCount: 100,
      stale: false, fetchedAt: new Date(NOW).toISOString(),
    })
    expect(response.json().items).toHaveLength(20)
  })

  it("非法 page 或 pageSize 一律 400，且不请求上游", async () => {
    const fetchImpl = fetchMock(async () => jsonResponse(syntheticPage(0, 100, true)))
    const { app } = await setup(service(fetchImpl))
    for (const query of ["page=0", "page=-1", "page=1.5", "page=abc", "page=", "pageSize=0", "pageSize=30", "pageSize=10.0", "pageSize="]) {
      const response = await app.inject({ method: "GET", url: `${ROUTE}?${query}`, headers: AUTH })
      expect(response.statusCode, query).toBe(400)
      expect(response.json()).toEqual({ ok: false, error: "分页参数无效", code: "invalid_pagination" })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    { query: "page=201&pageSize=10", page: 201, pageSize: 10, pageCount: 200 },
    { query: "page=101&pageSize=20", page: 101, pageSize: 20, pageCount: 100 },
    { query: "page=51&pageSize=40", page: 51, pageSize: 40, pageCount: 50 },
  ])("超出 2000 条上限页直接返回空数组：$query", async ({ query, page, pageSize, pageCount }) => {
    const fetchImpl = fetchMock(async () => jsonResponse(syntheticPage(0, 100, true)))
    const { app } = await setup(service(fetchImpl, { now: () => NOW }))
    const response = await app.inject({ method: "GET", url: `${ROUTE}?${query}`, headers: AUTH })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      ok: true, page, pageSize, total: 2000, totalExact: false, pageCount, stale: false, items: [],
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("未登录由全局钩子返回 401，且不请求上游", async () => {
    const fetchImpl = fetchMock(async () => jsonResponse(syntheticPage(0, 100, true)))
    const { app } = await setup(service(fetchImpl))
    const response = await app.inject({ method: "GET", url: ROUTE })
    expect(response.statusCode).toBe(401)
    expect(response.json()).toMatchObject({ ok: false, code: "login_required" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
