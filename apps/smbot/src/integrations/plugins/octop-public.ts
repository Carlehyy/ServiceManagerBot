import { SaxesParser } from "saxes"
import { z } from "zod"
import { TurnError, type Scope } from "../../personal-assistant/registry.js"
import type { QueryById } from "./octop.js"

// Each endpoint is fixed by the host. Neither model nor archive can set the
// origin, redirects, headers, credentials or a follow-up URL.
const sources = {
  weibo: "https://api.weibo.cn/2/guest/search/hot/word",
  zhihu: "https://api.zhihu.com/topstory/hot-list",
  hn: "https://hacker-news.firebaseio.com/v0/topstories.json",
  github: "https://api.github.com/search/repositories",
  arxiv: "https://export.arxiv.org/api/query",
  short: "https://is.gd/create.php",
}
const active = new Map<number, number>()
let total = 0,
  arxivReady = 0
export type PublicRead = (url: string, format?: "xml" | "sina") => Promise<string>
export async function bounded<T>(scope: Scope, work: (read: PublicRead) => Promise<T>) {
  scope.check()
  const id = scope.memberId,
    n = active.get(id) ?? 0
  if (total >= 16 || n >= 2) throw new TurnError("公开查询繁忙，请稍后再试。")
  const stop = new AbortController()
  const signal = AbortSignal.any([scope.signal, stop.signal, AbortSignal.timeout(15000)])
  total++
  active.set(id, n + 1)
  try {
    return await work(async (url, format) => {
      scope.check()
      const response = await fetch(url, {
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal,
        headers: {
          ...(format === "sina" ? { Referer: "https://finance.sina.com.cn" } : {}),
          Accept: format === "xml" ? "application/atom+xml,application/xml" : "application/json",
          "User-Agent": "ServiceManagerBot/1.0",
        },
      })
      if (!response.ok || !response.body) {
        if (
          response.status === 429 ||
          (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")
        )
          throw new TurnError("公开数据源限流，请稍后重试。")
        throw Error()
      }
      const chunks: Buffer[] = []
      let size = 0
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > 524288) throw Error()
        chunks.push(Buffer.from(value))
      }
      scope.check()
      return new TextDecoder(format === "sina" ? "gb18030" : "utf-8").decode(Buffer.concat(chunks))
    })
  } finally {
    stop.abort()
    total--
    const left = active.get(id)! - 1
    if (left) active.set(id, left)
    else active.delete(id)
  }
}
export const clean = (value: string, n = 160) =>
  value
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, n)
const id = z.int().positive()
function papers(xml: string, limit: number) {
  const rows: Record<string, string>[] = []
  let entry: Record<string, string> | undefined
  const path: string[] = []
  let feed = false
  const parser = new SaxesParser({ xmlns: true })
  parser.on("doctype", () => {
    throw Error()
  })
  parser.on("opentag", (node) => {
    path.push(node.local)
    if (path.length === 1) feed = node.local === "feed"
    if (path.length > 16) throw Error()
    if (path.length === 2 && node.local === "entry") entry = {}
  })
  const add = (s: string) => {
    if (!entry) return
    const k = path.at(-1)!
    if (path.length === 3 && ["id", "title", "published", "summary"].includes(k)) entry[k] = (entry[k] ?? "") + s
    if (path.length === 4 && path[2] === "author" && k === "name") entry.authors = (entry.authors ?? "") + s
  }
  parser.on("text", add)
  parser.on("cdata", add)
  parser.on("closetag", (node) => {
    if (path.length === 3 && node.local === "author" && entry?.authors) entry.authors += ", "
    if (path.length === 2 && node.local === "entry" && entry) {
      const key = entry.id
        ?.trim()
        .match(/^https?:\/\/arxiv\.org\/abs\/((?:\d{4}\.\d{4,5}|[\w.-]+\/\d{7})(?:v\d+)?)$/)?.[1]
      if (!key || !entry.title) throw Error()
      rows.push({
        title: clean(entry.title, 230),
        authors: clean(entry.authors ?? "").replace(/,$/, ""),
        date: clean(entry.published ?? "", 10),
        summary: clean(entry.summary ?? "", 420),
        url: "https://arxiv.org/abs/" + key,
      })
      entry = undefined
    }
    path.pop()
  })
  parser.write(xml).close()
  if (!feed) throw Error()
  return { items: rows.slice(0, limit) }
}
type ReadId = "hot-topics" | "arxiv-search" | "github-trending"
export function lookupPublic(kind: ReadId, input: QueryById[ReadId], scope: Scope) {
  return bounded(scope, async (read) => {
    const limit = input.limit ?? 5
    const json = async (url: string) => JSON.parse(await read(url)) as unknown
    if (kind === "arxiv-search" && "query" in input) {
      if (Date.now() < arxivReady) throw new TurnError("arXiv 请求间隔为 3 秒，请稍后重试。")
      arxivReady = Date.now() + 3000
      const q = input.query
      const params = new URLSearchParams({
        start: String(input.start ?? 0),
        max_results: String(limit),
        sortBy: input.sort_by ?? "relevance",
        sortOrder: input.sort_order ?? "descending",
      })
      if (/^(?:\d{4}\.\d{4,5}|[\w.-]+\/\d{7})(v\d+)?$/.test(q)) params.set("id_list", q)
      else params.set("search_query", /^(all|ti|au|abs|cat|id):/.test(q) ? q : "all:" + q)
      return papers(await read(sources.arxiv + "?" + params, "xml"), limit)
    }
    if (kind === "github-trending") {
      const args = input as QueryById["github-trending"]
      const days = { daily: 1, weekly: 7, monthly: 30 }[args.since ?? "daily"]
      const after = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
      const params = new URLSearchParams({
        q: "is:public created:>" + after + (args.language ? " language:" + args.language : ""),
        sort: "stars",
        order: "desc",
        per_page: String(limit),
      })
      const { items } = z
        .object({
          items: z.array(
            z.object({
              full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
              private: z.literal(false),
              description: z.string().nullable(),
              stargazers_count: z.int().nonnegative(),
              language: z.string().nullable(),
            }),
          ),
        })
        .parse(await json(sources.github + "?" + params))
      return {
        after,
        items: items.slice(0, limit).map((r) => ({
          name: r.full_name,
          stars: r.stargazers_count,
          language: r.language && clean(r.language, 48),
          description: clean(r.description ?? ""),
          url: "https://github.com/" + r.full_name,
        })),
      }
    }
    if (kind !== "hot-topics") throw Error()
    const source = (input as QueryById["hot-topics"]).source ?? "weibo"
    if (source === "hn") {
      const ids = z
        .array(id)
        .parse(await json(sources.hn))
        .slice(0, limit)
      const items = []
      for (let j = 0; j < ids.length; j += 3) {
        const block = await Promise.all(
          ids.slice(j, j + 3).map(async (key) => {
            const r = z
              .object({ id: z.literal(key), title: z.string(), score: z.int().optional() })
              .parse(await json("https://hacker-news.firebaseio.com/v0/item/" + key + ".json"))
            return { title: clean(r.title), score: r.score, url: "https://news.ycombinator.com/item?id=" + r.id }
          }),
        )
        items.push(...block)
      }
      return { source, items }
    }
    if (source === "zhihu") {
      const { data } = z
        .object({
          data: z.array(
            z.object({
              target: z.object({
                title: z.string(),
                url: z.string().regex(/^https:\/\/api\.zhihu\.com\/questions\/\d+$/),
              }),
            }),
          ),
        })
        .parse(await json(sources.zhihu + "?limit=" + limit))
      return {
        source,
        items: data.slice(0, limit).map(({ target: t }) => ({
          title: clean(t.title),
          url: "https://www.zhihu.com/question/" + t.url.split("/").at(-1),
        })),
      }
    }
    const { data } = z
      .object({
        data: z.array(z.object({ word: z.string().min(1) })),
      })
      .parse(await json(sources.weibo))
    return {
      source,
      items: data.slice(0, limit).map((r) => ({
        title: clean(r.word),
        url: "https://s.weibo.com/weibo?q=" + encodeURIComponent(clean(r.word, 72)),
      })),
    }
  })
}
export function shorten(url: string, scope: Scope) {
  return bounded(scope, async (read) => {
    const result = JSON.parse(await read(sources.short + "?" + new URLSearchParams({ format: "json", url })))
    return z.object({ shorturl: z.string().regex(/^https:\/\/is\.gd\/[a-zA-Z0-9_-]{1,64}$/) }).parse(result).shorturl
  })
}
