import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import type { IncomingMessage } from "node:http"
import Fastify from "fastify"
import { NewsService } from "../src/topics/service.js"
import { registerNews } from "../src/topics/routes.js"
import { parseFeed } from "../src/topics/feed.js"
import { permitted, OriginWait, InvalidOutput, TopicError, type Transport } from "../src/topics/transport.js"
import type { Source } from "../src/topics/types.js"

const t = Date.UTC(2026, 10, 12, 12)
const s: Source = {
  id: randomUUID(),
  format: "json",
  owner: "内部公告",
  name: "内部公告",
  url: "https://news.example/feed",
  mode: "report",
  internal: true,
  enabled: true,
  limit: 10,
  interval: 15,
  mapping: "",
  key: "synthetic-feed",
}
const article = {
  id: "x",
  title: "工具迁移安排",
  publishedAt: t,
  url: "/post/x",
  content:
    '<h2>团队公告</h2><p><strong>工具迁移安排</strong>请按期切换</p><img src="/image"><audio controls src="/audio"></audio><video><source src="/clip"></video>',
}
const a = {
  relevant: true,
  title: "工具迁移安排",
  topic: "工具",
  summary: "请按期切换",
  score: 83,
  reason: "影响团队交付",
  relation: "new",
  related: "",
}
let dir: string, news: NewsService, io: Transport, now: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "team-news-"))
  now = t
  io = {
    feed: vi.fn(async () => JSON.stringify([article])),
    chat: vi.fn(async () => ({ result: JSON.stringify(a), tokens: 42 })),
    media: vi.fn(
      async () =>
        Object.assign(Readable.from([Buffer.from("xy")]), {
          headers: { "content-type": "video/mp4", "content-range": "bytes 1-2/3" },
          statusCode: 206,
        }) as unknown as IncomingMessage,
    ),
  }
  news = new NewsService(join(dir, "topics"), io, () => now)
})
afterEach(() => {
  news.close()
  rmSync(dir, { recursive: true, force: true })
})
function configure(sources = [s], daily = 10) {
  news.save({ ...news.dashboard().settings, key: "synthetic-glm", daily, sources, enabled: true })
}
describe("采集解析和边界", () => {
  it("解析带附件的 Atom 和 RSS，忽略脚本、事件、畸形链接及缺失时间", () => {
    const source = { ...s, format: "rss" as const }
    const { items, skipped } = parseFeed(
      source,
      '<feed><entry><link href="/story"/><title>A</title><published>2026-11-11</published><content><![CDATA[<p onclick="bad()">反馈<a href="javascript:bad()">文字</a><script>bad()</script></p>]]></content><link rel="enclosure" type="audio/mpeg" href="/a.mp3"/></entry><entry><title>B</title></entry></feed>',
      t,
    )
    expect(items[0]?.media).toEqual([{ kind: "audio", url: "https://news.example/a.mp3" }])
    expect(skipped).toBe(1)
    expect(JSON.stringify(items)).not.toContain("bad")
    expect(
      parseFeed(
        source,
        "<rss><channel><item><guid>a</guid><title>更新</title><pubDate>2026-11-10</pubDate><description>通知</description></item></channel></rss>",
        t,
      ).items[0]?.text,
    ).toBe("通知")
    expect(() => parseFeed(source, "<!DOCTYPE a><feed/>", t)).toThrow()
    expect(
      parseFeed(
        { ...s, mapping: '{"items":"aa.rows","content":"rich.html"}' },
        JSON.stringify({ aa: { rows: [{ ...article, rich: { html: "<p>更新</p>" } }] } }),
        t,
      ).items[0]?.text,
    ).toBe("更新")
  })
  it("内网需显式启用，回环、链路本地和保留地址始终拒绝", () => {
    expect(permitted("10.1.2.3", false)).toBe(false)
    expect(permitted("10.1.2.3", true)).toBe(true)
    for (const addr of ["127.0.0.1", "169.254.169.254", "0.0.0.0", "100.100.100.200"])
      expect(permitted(addr, true)).toBe(false)
  })
  it("配置不回显凭据，旧版本和跨地址继承均失败", () => {
    const old = news.dashboard().settings
    configure()
    const settings = news.dashboard().settings
    expect(settings.hasKey).toBe(true)
    expect(JSON.stringify(settings)).not.toContain("synthetic")
    expect(() => news.save(old)).toThrow(/刷新/)
    expect(() =>
      news.save({ ...settings, sources: [{ ...settings.sources[0], url: "https://other.example/" }] }),
    ).toThrow(/凭据/)
    expect(() => news.save({ ...settings, endpoint: "https://other.example" })).toThrow()
  })
})
describe("平台任务", () => {
  it("试跑不发布，结果复用，重启后幂等，撤回后成员不可见", async () => {
    configure()
    await news.preview(s.id, 1, false)
    expect(io.chat).not.toHaveBeenCalled()
    await news.preview(s.id, 1, true)
    expect(news.dashboard().total).toBe(0)
    await news.run()
    const event = news.list("selected", "", "", 1).items[0]!
    expect(news.detail(event.id)?.reports[0]?.nodes).toHaveLength(5)
    expect(news.list("hot", "", "", 1).items).toMatchObject([{ participants: 1, heat: 0, rising: false }])
    news.close()
    news = new NewsService(join(dir, "topics"), io, () => now)
    await news.run()
    expect(io.feed).toHaveBeenCalledTimes(3)
    await news.run(s.id)
    expect(io.chat).toHaveBeenCalledTimes(1)
    io.feed = async () => JSON.stringify([{ id: "x", withdrawn: true }])
    await news.run(s.id)
    expect(news.detail(event.id)).toBeUndefined()
    expect(news.list("latest", "", "", 1).items).toHaveLength(0)
  })
  it("独立事件可用 false 表示无关联，归并事件必须给出有效候选 ID", async () => {
    configure()
    let relation = "new"
    io.chat = async (_cfg, model) => ({
      result: JSON.stringify(
        model === "glm-5.4" ? { score: 86, related: relation !== "new", relation } : { ...a, score: 80 },
      ),
      tokens: 1,
    })
    await news.run()
    expect(news.dashboard().articles[0]).toMatchObject({ score: 83, status: "已发布" })
    relation = "follow"
    io.feed = async () => JSON.stringify([{ ...article, id: "y", url: "/y", content: "工具迁移安排变更" }])
    await news.run(s.id)
    expect(news.dashboard().articles[0]?.status).toBe("待处理")
    expect(news.list("latest", "", "", 1).items[0]?.count).toBe(1)
  })
  it("两票临界复核，多方归组和衰减，重复主体不计，手动拆分与并入", async () => {
    const other = { ...s, id: randomUUID(), owner: "媒体", name: "媒体" }
    const mirror = { ...other, id: randomUUID(), name: "媒体副刊" }
    configure([s, other, mirror])
    io.feed = async (source) =>
      JSON.stringify([
        {
          ...article,
          url: "/" + source.id,
          content: article.content + source.name,
          publishedAt: source.id === s.id ? t - 24 * 3600000 : t,
        },
      ])
    const models: string[] = []
    io.chat = async (_cfg, model) => {
      models.push(model)
      const target = news.dashboard().articles.find((r) => r.status === "已发布")
      return {
        result: JSON.stringify({
          ...a,
          score: model === "glm-5.4" ? 75 : 65,
          related: target?.id ?? "",
          relation: target ? "follow" : "new",
        }),
        tokens: 1,
      }
    }
    await news.run()
    expect(models).toHaveLength(6)
    expect(news.list("hot", "", "", 1).items[0]).toMatchObject({ heat: 1.5, participants: 2, count: 3, selected: true })
    const [one, two] = news.dashboard().articles
    await news.moderate({ ...one!, action: "split" })
    expect(news.list("latest", "", "", 1).total).toBe(2)
    await news.moderate({ ...one!, revision: one!.revision + 1, action: "merge", target: two!.id })
    expect(news.list("latest", "", "", 1).total).toBe(1)
    now += 48 * 3600000
    expect(news.list("hot", "", "", 1).total).toBe(0)
  })
  it("变更信源用途实时影响读取，显式回退保留本地数据，迟到的同批记录不能恢复撤回项", async () => {
    configure()
    await news.run()
    const old = news.list("latest", "", "", 1).items[0]!
    const saved = news.dashboard().settings
    news.save({ ...saved, legacy: true })
    expect(news.list("latest", "", "", 1).legacy).toBe(true)
    expect(news.detail(old.id)).toBeUndefined()
    news.save({ ...news.dashboard().settings, legacy: false, sources: [{ ...s, mode: "signal" }] })
    expect(news.detail(old.id)).toBeUndefined()
    news.save({ ...news.dashboard().settings, sources: [s] })
    expect(news.detail(old.id)?.item.title).toBe(a.title)
    io.feed = async () => JSON.stringify([article, { id: "x", withdrawn: true }])
    await news.run(s.id)
    expect(news.detail(old.id)).toBeUndefined()
  })
  it("管理员可修正团队价值，手工发布不向成员泄露待处理原因", async () => {
    configure()
    io.chat = async () => ({ result: "bad", tokens: 1 })
    await news.run()
    const failed = news.dashboard().articles[0]!
    expect(failed.reason).toContain("模型结果格式错误")
    const publish = { id: failed.id, revision: failed.revision, action: "publish", title: "发布", summary: "测试摘要" }
    await news.moderate(publish)
    expect(news.detail(failed.event)?.item.reason).toBe("")
    await news.moderate({ ...publish, revision: publish.revision + 1, teamValue: "交付前检查迁移参数" })
    expect(news.list("latest", "", "", 1).items[0]?.reason).toBe("交付前检查迁移参数")
    expect(news.detail(failed.event)?.item.reason).toBe("交付前检查迁移参数")
    await expect(news.moderate({ ...publish, teamValue: "过期修改" })).rejects.toThrow(/刷新/)
  })
  it("仅团队价值没有数字依据时忽略该字段，保留已验证的报道", async () => {
    configure()
    io.chat = async () => ({ result: JSON.stringify({ ...a, reason: "可节省90%时间" }), tokens: 1 })
    await news.run()
    expect(news.list("latest", "", "", 1).items[0]).toMatchObject({ reason: "", summary: a.summary })
  })
  it("预算用完的待处理稿次日继续，不重新付费给相同的首票", async () => {
    configure([s], 1)
    io.chat = vi.fn(async () => ({ result: JSON.stringify({ ...a, score: 72 }), tokens: 1 }))
    await news.run()
    expect(news.list("selected", "", "", 1).total).toBe(0)
    now += 86400000
    await news.run()
    expect(news.list("selected", "", "", 1).total).toBe(1)
    expect(io.chat).toHaveBeenCalledTimes(2)
  })
  it("预算不足和坏输出不发布，重复启动不重复计费", async () => {
    configure([s], 1)
    io.chat = vi.fn(async () => ({ result: "oops", tokens: 1 }))
    const pending = news.run()
    await expect(news.run(s.id)).rejects.toThrow()
    await pending
    expect(news.dashboard().articles[0]?.status).toBe("待处理")
    await expect(news.probe(1)).rejects.toThrow(/上限/)
    expect(news.list("latest", "", "", 1).total).toBe(0)
    expect(io.chat).toHaveBeenCalledTimes(1)
  })
})
it("管理路由隔离、成员只读、视频 Range、撤回失效", async () => {
  const app = Fastify()
  app.addHook("preHandler", async (req) => {
    const role = req.headers.role === "admin" ? "admin" : "user"
    req.authUser = { id: 1, role, mustChangePassword: false, username: "example", displayName: "合成用户" }
  })
  await app.register(async (scope) => registerNews(scope, news))
  const admin = "/api/admin/team/hot-topics",
    path = "/api/community/hot-topics"
  configure()
  await news.run()
  for (const method of ["GET", "PUT", "POST"] as const)
    expect((await app.inject({ method, url: admin })).statusCode).toBe(403)
  expect(
    (await app.inject({ url: admin, headers: { role: "admin", authorization: "Bearer example" } })).statusCode,
  ).toBe(403)
  expect((await app.inject({ url: admin, headers: { role: "admin" } })).statusCode).toBe(200)
  const response = await app.inject({ url: path })
  expect(response.statusCode).toBe(200)
  expect(response.body).not.toContain("synthetic")
  const item = response.json().items[0]
  expect((await app.inject({ url: path, query: { q: "请按期切换" } })).json().items[0]?.id).toBe(item.id)
  expect((await app.inject({ url: path, query: { q: "查无此条" } })).json().total).toBe(0)
  expect((await app.inject({ url: path, query: { q: "x".repeat(121) } })).statusCode).toBe(400)
  const detail = await app.inject({ url: path + "/" + item.id })
  const report = detail.json().reports[0]
  const url = path + "/media/" + report.id + "/" + report.version + "/2"
  const video = await app.inject({ url, headers: { range: "bytes=1-2" } })
  expect(video.statusCode).toBe(206)
  expect(video.headers["content-range"]).toBe("bytes 1-2/3")
  expect(video.body).toBe("xy")
  const action = { action: "withdraw", id: report.id, revision: 1 }
  const update = () => app.inject({ method: "POST", url: admin, payload: action, headers: { role: "admin" } })
  expect((await update()).statusCode).toBe(200)
  expect((await update()).statusCode).toBe(409)
  expect((await app.inject({ url })).statusCode).toBe(404)
  expect((await app.inject({ url: path + "/" + item.id })).statusCode).toBe(404)
  expect(io.media).toHaveBeenCalledTimes(1)
  expect(io.chat).toHaveBeenCalledTimes(1)
  await app.close()
})

describe("公开原文补采", () => {
  const pub = { ...s, internal: false, key: undefined, fetchArticle: true }
  const text = "原文中的迁移工具支持分批切换，先检查本地依赖和剩余空间，再按照以下步骤执行迁移并验证结果。"
  it("摘要补成有序正文，剔除推荐和跟踪图，封面优先，手动更新不重评", async () => {
    configure([pub])
    io.feed = async () => JSON.stringify([{ ...article, content: "只有摘要" }])
    let image = "/diagram.png"
    io.article = vi.fn(async (url: string) => ({
      url,
      html: `<meta property="og:image" content="/cover.png"><main>无关内容<article><div class="article-viewer"><h2>迁移说明</h2><p>${text}</p>
  <script>bad()</script><img width="1" src="/t"><img src="/logo.jpg"><img src="/placeholder.gif" data-src="${image}"><pre><code>help</code></pre><a href="/dest"><b><img src="/cover.png"></b></a>
  <table><tr><td>对照表</td></tr></table><video><source src="/v.mp4"></video><audio src="/a.mp3"></audio>
  <iframe src="https://player.bilibili.com/player.html?bvid=BV1234567890"></iframe><h2>相关推荐</h2><img src="/other"><p>无关信息</p></div></article></main>`,
    }))
    expect((await news.preview(s.id, 1, false)).items[0]).toMatchObject({ enriched: true, media: 4 })
    await news.run()
    const item = news.list("latest", "", "", 1).items[0]!
    const media = item.media!
    expect(media).toMatchObject({ images: [1, 0], video: 2, audio: 3 })
    const body = JSON.stringify(news.detail(item.id)!.reports[0]!.nodes)
    expect(body).toContain(text)
    expect(body).toMatch(/image.*code.*image.*table.*video.*audio.*bilibili/)
    expect(body).not.toMatch(/无关|bad|diagram|cover.png|\/dest|iframe/)
    expect(JSON.stringify(item)).not.toContain("news.example")
    const row = news.dashboard().articles[0]!
    expect(row.canEnrich).toBe(true)
    image = "/updated.png"
    await news.moderate({ ...row, action: "enrich" })
    await expect(news.moderate({ ...row, action: "enrich" })).rejects.toThrow(/变更/)
    expect(await news.media(media.id, media.version, 0)).toBeUndefined()
    await news.run(s.id)
    expect(io.chat).toHaveBeenCalledTimes(1)
    expect(io.article).toHaveBeenCalledTimes(3)
    expect(news.dashboard().articles[0]).toMatchObject({ summary: a.summary, score: a.score })
  })
  it.each([
    s,
    { ...pub, key: "fixture" },
    { ...pub, fetchArticle: false },
    { ...pub, internal: true },
    { ...pub, mediaAuth: true },
  ])("禁止非公开或关闭的来源跟随原文 %#", async (src) => {
    configure([src])
    io.article = vi.fn()
    await news.run()
    const row = news.dashboard().articles[0]!
    expect(row.canEnrich).toBe(false)
    await expect(news.moderate({ ...row, action: "enrich" })).rejects.toThrow(/仅支持/)
    expect(io.article).not.toHaveBeenCalled()
  })
  it("默认公开 RSS 超时保留摘要，站点空壳不覆盖，后续可单独补采", async () => {
    configure([{ ...pub, format: "rss", fetchArticle: undefined }])
    io.feed = async () =>
      "<rss><channel><item><link>https://example.org/post</link><title>迁移安排</title><pubDate>2026-11-10</pubDate><description>原摘要</description></item></channel></rss>"
    io.article = vi.fn(async () => {
      throw Error("超时")
    })
    await news.run()
    expect(io.article).toHaveBeenCalledTimes(1)
    const row = news.dashboard().articles[0]!
    io.article = async (url) => ({ url, html: "<main>请先登录</main>" })
    await expect(news.moderate({ ...row, action: "enrich" })).rejects.toThrow(/保留/)
    expect(news.detail(row.event)?.reports[0]?.nodes).toEqual(["原摘要"])
    io.article = async (url) => ({
      url,
      html: `<meta property="og:image" content="/article.png"><article>${text}</article>`,
    })
    await news.moderate({ ...row, action: "enrich" })
    expect(news.list("latest", "", "", 1).items[0]?.media?.images).toEqual([0])
  })
  it("掘金临时链接到期只更新相同资产，并发请求共用一次补采", async () => {
    configure([pub])
    io.feed = async () => JSON.stringify([{ ...article, content: "摘要", url: "https://juejin.cn/post/1" }])
    let expires = 1
    io.article = vi.fn(async (url: string) => ({
      url,
      html: `<article>${text}<img src="https://p.byteimg.com/assets/a?x-expires=${expires}"></article>`,
    }))
    await news.run()
    const m = news.list("latest", "", "", 1).items[0]!.media!
    io.checkImage = vi.fn(async () => 82)
    expires = now / 1000 + 3600
    await Promise.all([news.media(m.id, m.version, 0), news.media(m.id, m.version, 0)])
    expect(io.article).toHaveBeenCalledTimes(2)
    expect(io.checkImage).not.toHaveBeenCalled()
    expect(io.media).toHaveBeenCalledWith(
      expect.objectContaining({ internal: false, key: undefined }),
      "https://p.byteimg.com/assets/a?x-expires=" + expires,
      "image",
      undefined,
    )
  })
})

it("公网旧版媒体链接只用 HTTPS，向原站保留进度请求", async () => {
  configure([{ ...s, internal: false, key: undefined }])
  io.feed = async () =>
    JSON.stringify([{ ...article, content: '正文<video src="http://old.example/demo.mp4"></video>' }])
  await news.run()
  const m = news.list("latest", "", "", 1).items[0]!.media!
  await news.media(m.id, m.version, 0, "bytes=1-2")
  expect(io.media).toHaveBeenCalledWith(
    expect.objectContaining({ internal: false }),
    "https://old.example/demo.mp4",
    "video",
    "bytes=1-2",
  )
})
it("只有标题、时间和链接的公开 RSS 在连接中断后只重试一次，保留原文内的媒体", async () => {
  configure([{ ...s, internal: false, key: undefined, format: "rss" }])
  io.feed = async () =>
    "<rss><channel><item><link>https://example.org/post</link><title>迁移安排</title><pubDate>2026-11-10</pubDate></item></channel></rss>"
  io.article = vi
    .fn(async (url: string) => ({
      url,
      html: '<article>工具迁移安排<b>请按期切换</b><audio src="/recording.mp3"></audio></article>',
    }))
    .mockRejectedValueOnce(Object.assign(Error(), { code: "ECONNRESET" }))
  await news.run()
  expect(io.article).toHaveBeenCalledTimes(2)
  expect(news.list("latest", "", "", 1).items[0]?.media?.audio).toBe(0)
})

describe("自动校验和恢复", () => {
  it.each([
    ["通过率95.6%", true],
    ["通过率95.7%", false],
    ["通过95.6项", false],
    ["通过率2%", false],
  ] as const)("识别英文百分比，保留单位和数值边界：%s", async (summary, valid) => {
    configure()
    io.feed = async () => JSON.stringify([{ ...article, content: "95.6 percent passed, up 2 percentage points." }])
    io.chat = vi.fn(async () => ({ result: JSON.stringify({ ...a, summary }), tokens: 1 }))
    await news.run()
    expect(io.chat).toHaveBeenCalledTimes(valid ? 1 : 3)
    const text = news.list("latest", "", "", 1).items[0]?.summary
    expect(text).toEqual(valid ? summary : expect.stringContaining("原文摘录"))
  })
  it("数字只接受等值排版，版本号、百分比和并列数字不能拆借", async () => {
    configure()
    io.feed = async () =>
      JSON.stringify([{ ...article, content: "版本 １.２.３ 有 1,234 项，完成率 ９０ ％，另有 2,3 项。" }])
    io.chat = vi.fn(async () => ({
      result: JSON.stringify({ ...a, summary: "版本1.2.3 共1234项，完成率90%" }),
      tokens: 1,
    }))
    await news.run()
    expect(io.chat).toHaveBeenCalledTimes(1)
    expect(news.list("latest", "", "", 1).items[0]?.summary).toContain("90%")
    io.chat = vi.fn(async () => ({
      result: JSON.stringify({ ...a, summary: "版本1.2 收益90倍，有23项", topic: "错误88" }),
      tokens: 1,
    }))
    const row = news.dashboard().articles[0]!
    await news.moderate({ ...row, action: "retry" })
    const x = news.list("latest", "", "", 1).items[0]!
    expect(io.chat).toHaveBeenCalledTimes(2)
    expect(x.summary).toContain("原文摘录")
    expect(x.topic).not.toContain("88")
  })
  it("只重写无依据的字段，不接受改写时附带的分数与标题，重复采集不再收费", async () => {
    configure()
    io.chat = vi.fn(async (_c, model) => ({
      result: JSON.stringify(
        model === "glm-5.4" ? { summary: "按期切换工具", score: 0, title: "伪造" } : { ...a, summary: "节省97%" },
      ),
      tokens: 1,
    }))
    await news.run()
    expect(news.dashboard().activity[s.id]?.message).toContain("自动修复 1")
    await news.run(s.id)
    expect(io.chat).toHaveBeenCalledTimes(2)
    expect(news.dashboard().articles[0]).toMatchObject({
      summary: "按期切换工具",
      score: 83,
      title: a.title,
      status: "已发布",
    })
  })
  it("截断时交给复核模型精简重试，临界分由另一个模型独立复核", async () => {
    configure()
    const models: string[] = []
    io.chat = vi.fn(async (_c, model) => {
      models.push(model)
      if (models.length === 1) throw new InvalidOutput("模型未返回完整结果")
      return { result: JSON.stringify({ ...a, score: models.length === 2 ? 72 : 68 }), tokens: 2 }
    })
    await news.run()
    expect(models).toEqual(["glm-5.3-flash", "glm-5.4", "glm-5.3-flash"])
    expect(news.dashboard().articles[0]).toMatchObject({ score: 70, status: "已发布" })
  })
  it("历史数字待处理项随订阅自动恢复一次，后续轮次保持幂等", async () => {
    configure()
    await news.run()
    const db = new DatabaseSync(join(dir, "topics"))
    db.exec(
      `UPDATE articles SET metadata=json_remove(json_set(metadata,'$.status','待处理','$.reason','摘要包含待核对的数字，请人工检查'),'$.validationVersion')`,
    )
    db.close()
    await news.run(s.id)
    await news.run(s.id)
    expect(news.dashboard().articles[0]).toMatchObject({ revision: 2, status: "已发布" })
  })
  it("初评和修复都缺少结构时不自动发布，认证失败不额外重试", async () => {
    configure()
    io.chat = vi.fn(async () => ({ result: "{}", tokens: 2 }))
    await news.run()
    expect(news.dashboard().calls).toBe(2)
    expect(news.list("latest", "", "", 1).total).toBe(0)
    io.chat = vi.fn(async () => {
      throw new TopicError("认证失败，请检查凭据")
    })
    const row = news.dashboard().articles[0]!
    await expect(news.moderate({ ...row, action: "retry" })).rejects.toThrow("认证")
    expect(io.chat).toHaveBeenCalledTimes(1)
  })
  it("超出预算不跳过分类，但有效分类可凭原文摘录纠正错误数字", async () => {
    configure([s], 1)
    io.chat = vi.fn(async () => ({ result: JSON.stringify({ ...a, summary: "节省97%", title: "迁移2.0" }), tokens: 2 }))
    await news.run()
    expect(news.dashboard().calls).toBe(1)
    const item = news.list("latest", "", "", 1).items[0]!
    expect(item.title).toBe(article.title)
    expect(item.summary).toContain("请按期切换")
    expect(item.summary).not.toContain("97%")
  })
})

describe("公开媒体优选", () => {
  const pub = { ...s, internal: false, key: undefined, fetchArticle: true }
  it("原图失效时采用同篇备用封面，去掉坏图且不改变音频顺序", async () => {
    configure([pub])
    io.feed = async () => JSON.stringify([{ ...article, content: "摘要" }])
    io.article = async (url) => ({
      url,
      html: '<meta property="og:image" content="/logo.png"><meta name="twitter:image" content="/valid.png"><article><p>原文迁移事项</p><img src="/missing.png"><audio src="/demo.mp3"></audio></article>',
    })
    io.checkImage = async (url) => url.endsWith("valid.png")
    await news.run()
    const item = news.list("latest", "", "", 1).items[0]!
    expect(item.media?.images).toHaveLength(1)
    const m = item.media!
    await news.media(m.id, m.version, m.images[0]!)
    expect(io.media).toHaveBeenCalledWith(expect.anything(), "https://news.example/valid.png", "image", undefined)
    await news.media(m.id, m.version, m.audio!)
    expect(io.media).toHaveBeenCalledWith(expect.anything(), "https://news.example/demo.mp3", "audio", undefined)
  })
  it("公开图片全部超时仍保留正文和多行代码，内网来源不探测", async () => {
    configure([pub, s].map((x, i) => (i ? { ...x, id: randomUUID() } : x)))
    io.feed = async (src) =>
      JSON.stringify([
        {
          ...article,
          url: "/" + src.id,
          content: src.name + '<img src="/broken.png"><pre><code>npm ci\nnpm run build</code></pre>',
        },
      ])
    io.checkImage = vi.fn(async () => {
      throw Error("timeout")
    })
    await news.run()
    const item = news.list("latest", "", "", 1).items[0]!
    expect(item.media).toMatchObject({ images: [], code: "npm ci\nnpm run build" })
    expect(JSON.stringify(news.detail(item.id))).not.toContain('"tag":"image"')
    expect(io.checkImage).toHaveBeenCalledTimes(1)
  })
})

describe("跨站转载与推广清理", () => {
  const mirror = { ...s, id: randomUUID(), name: "社区乙", owner: "社区乙" }
  const body = Array.from({ length: 45 }, (_, i) => "第" + i + "步：核对服务" + i + "的关联记录与部署结果。").join("")
  it("正文高度重合的跨站转载只评分一次，保留两份后台记录，不增加热度", async () => {
    configure([s, mirror].map((src) => ({ ...src, internal: false, key: "" })))
    io.feed = async (src) =>
      JSON.stringify([
        {
          ...article,
          url: "/" + src.id,
          title: src.id === s.id ? "上线复核指南" : "【转载】上线复核指南 - 某作者",
          content: src.id === s.id ? body : "<p>目录 上线复核指南</p>" + body.replaceAll("：", " : ") + "转载自社区甲",
        },
      ])
    await news.run(s.id)
    expect((await news.preview(mirror.id, 1, false)).items[0]?.duplicate).toBe(true)
    await news.run(mirror.id)
    await news.run()
    expect(
      news
        .dashboard()
        .articles.map((x) => x.status)
        .sort(),
    ).toEqual(["已发布", "重复"].sort())
    expect(io.chat).toHaveBeenCalledTimes(1)
    const list = news.list("latest", "", "", 1)
    expect(list.total).toBe(1)
    expect(list.items[0]?.participants).toBe(1)
    expect(list.items[0]?.sources).toEqual([s.name, mirror.name])
    expect(news.list("latest", mirror.name, "", 1).items[0]?.id).toBe(list.items[0]?.id)
    expect(news.detail(list.items[0]!.id)?.item.sources).toEqual([s.name, mirror.name])
    expect(news.detail(list.items[0]!.id)?.reports).toHaveLength(1)
    expect(news.list("hot", "", "", 1).items).toMatchObject([{ participants: 1, heat: 0, rising: false }])
    io.feed = async () => JSON.stringify([{ id: "x", withdrawn: true }])
    await news.run(mirror.id)
    expect(news.list("latest", mirror.name, "", 1).total).toBe(0)
    expect(news.detail(list.items[0]!.id)?.item.sources).toEqual([s.name])
  })
  it("同题不同正文、同模板不同版本和短摘要不合并", async () => {
    configure([s, mirror])
    io.feed = async (src) =>
      JSON.stringify([
        {
          ...article,
          id: "a",
          url: "/a" + src.id,
          title: src.id === s.id ? "升级 1.1" : "升级 1.2",
          content: body + src.name,
        },
        {
          ...article,
          id: "b",
          url: "/b" + src.id,
          content: src.id === s.id ? body.repeat(2) : body + body.replaceAll("部署结果", "缺陷记录"),
        },
        { ...article, id: "c", url: "/c" + src.id, content: "短消息" + src.name },
      ])
    await news.run()
    expect(news.list("latest", "", "", 1).total).toBe(6)
  })
  it("仅去掉链接的跟踪参数，保留业务查询与路由", async () => {
    configure()
    io.feed = async () =>
      JSON.stringify(
        ["/a?id=1&utm_medium=rss", "/a?utm_source=community&id=1", "/a?id=2", "/a?id=2#/other"].map((url, i) => ({
          ...article,
          url,
          id: String(i),
          content: "稿件" + i,
        })),
      )
    await news.run()
    expect(news.list("latest", "", "", 1).total).toBe(3)
  })
  it("补采的推广块、订阅和推荐不进入模型、正文或媒体，保留公开预览、出处和视频", async () => {
    configure([{ ...s, internal: false, key: "", fetchArticle: true }])
    io.article = async (url) => ({
      url,
      html: `<article>
      <h1>工具迁移安排</h1><h1>迁移步骤详解</h1>
      <div class="paywall-preview">使用订阅模式管理消息，分析广告服务的投递延迟。保留公开预览和关键数据，不包含付费内容。</div>
      <a href="/contact">Contact sales</a><a href="#start"><span>Scroll to continue</span><svg aria-hidden="true"></svg></a>
      <ul><li><a href="/form">Get in touch</a></li></ul>
      <p>Example <a href="/help">Contact sales</a> in a tutorial.</p>
      <pre><span>agentSession.subscribe()</span></pre>
      <div class="pw-offer"><p>Choose annual plan</p><img src="/price.jpg"></div>
      <section class="newsletter-signup">Subscribe to our newsletter</section>
      <p><a href="/join">扫码关注公众号，获取更多干货</a></p>
      <p><a href="/source">研究出处</a></p><video src="/demo.mp4"></video>
      <div class="feed-thread">Earlier coverage</div></article>`,
    })
    io.feed = async () => JSON.stringify([{ ...article, content: "正文摘要" }])
    await news.run()
    const r = news.dashboard().articles[0]!
    const nodes = JSON.stringify(news.detail(r.event)?.reports[0]?.nodes)
    const prompt = vi.mocked(io.chat).mock.calls[0]![2]
    for (const text of [nodes, prompt]) {
      expect(text).not.toMatch(/annual plan|price.jpg|newsletter|扫码关注|Earlier coverage/)
      expect(text.match(/Contact sales/g)).toHaveLength(1)
      expect(text).not.toMatch(/Scroll to continue|Get in touch/)
      expect(text).toContain("agentSession.subscribe()")
      expect(text).toContain("订阅模式")
      expect(text).toContain("研究出处")
    }
    expect(nodes).not.toContain(article.title)
    expect(nodes).toContain("迁移步骤详解")
    expect(nodes).toContain('"tag":"video","index":0')
  })
  it("清理公开订阅中的独立推广段落，保留示例代码和有关订阅的正常讨论", () => {
    const source = { ...s, internal: false, key: "" }
    const content =
      '<p>订阅功能说明</p><p>Subscribe to our newsletter</p><pre>Subscribe to our newsletter</pre><div class="promo-banner"><img src="/offer.png">广告位</div><p>原文结尾</p>'
    const item = parseFeed(source, JSON.stringify([{ ...article, content }]), t).items[0]!
    expect(item.text).toBe("订阅功能说明 Subscribe to our newsletter 原文结尾")
    expect(item.media).toEqual([])
  })
})

describe("已有报道更新", () => {
  const other = { ...s, id: randomUUID(), name: "社区乙", owner: "社区乙" }
  it("旧内容再次进入采集时自动识别转载，不额外评分，人工拆分受保护", async () => {
    const body = Array.from({ length: 45 }, (_, i) => "第" + i + "步：核对服务" + i + "的关联记录与部署结果。").join("")
    configure([s, other])
    io.feed = async (src) => JSON.stringify([{ ...article, url: "/" + src.id, content: body + src.name }])
    await news.run()
    const db = new DatabaseSync(join(dir, "topics"))
    db.exec("UPDATE articles SET metadata=json_remove(json_set(metadata,'$.status','已发布','$.event',id),'$.sketch')")
    db.close()
    expect(news.list("latest", "", "", 1).total).toBe(2)
    const count = vi.mocked(io.chat).mock.calls.length
    now += 16 * 60 * 1000
    await news.run()
    now += 16 * 60 * 1000
    await news.run()
    expect(news.list("latest", "", "", 1).total).toBe(1)
    expect(io.chat).toHaveBeenCalledTimes(count)
    expect(news.list("latest", "", "", 1).items[0]?.sources).toHaveLength(1)
    const copy = news.dashboard().articles.find((r) => r.status === "重复")!
    await news.moderate({ ...copy, action: "split" })
    const split = news.dashboard().articles.find((r) => r.id === copy.id)!
    await news.moderate({ ...split, action: "publish", title: "独立说明", summary: "人工核实的内容" })
    await news.run(other.id)
    expect(news.list("latest", "", "", 1).total).toBe(2)
  })
  it("旧版已补采正文自动清理一次，保持评分和已有摘要", async () => {
    configure([{ ...s, internal: false, key: "", fetchArticle: true }])
    io.feed = async () => JSON.stringify([{ ...article, content: "摘要" }])
    let label = "old"
    io.article = vi.fn(async (url: string) => ({
      url,
      html:
        '<article><p>欢迎阅读，这是本期技术周报正文。请使用以下方法检查版本更新，注意核对相关配置和生效时间。</p><div class="' +
        label +
        '">每月订阅价格</div></article>',
    }))
    await news.run()
    const row = news.dashboard().articles[0]!
    const read = () => JSON.stringify(news.detail(row.event)?.reports[0]?.nodes)
    expect(read()).toContain("每月订阅价格")
    const db = new DatabaseSync(join(dir, "topics"))
    db.exec("UPDATE articles SET metadata=json_remove(metadata,'$.sketch')")
    db.close()
    label = "pw-offer"
    now += 16 * 60 * 1000
    await news.run()
    now += 16 * 60 * 1000
    await news.run()
    expect(io.article).toHaveBeenCalledTimes(2)
    expect(io.chat).toHaveBeenCalledTimes(1)
    expect(read()).not.toContain("每月订阅价格")
    expect(read()).toContain("技术周报正文")
    expect(news.dashboard().articles[0]).toMatchObject({ title: row.title, summary: row.summary, score: row.score })
  })
})

it("只去掉与原题相同的首个二级标题和全是空跳转的掘金目录，不丢失正文链接", async () => {
  configure()
  const links = Array.from(
    { length: 6 },
    (_, i) => '<li><p><a href="https://link.juejin.cn/?target=">空目录' + i + "</a></p></li>",
  ).join("\n")
  io.feed = async () =>
    JSON.stringify([
      {
        ...article,
        url: "https://juejin.cn/post/123",
        content:
          "<h2>" +
          article.title +
          "</h2><ul>" +
          links +
          "</ul><h2>部署步骤</h2><ul>" +
          links +
          '<li><a href="/real">参考资料</a></li></ul>',
      },
    ])
  await news.run()
  const detail = news.detail(news.dashboard().articles[0]!.event)!
  const nodes = JSON.stringify(detail.reports[0]?.nodes)
  expect(nodes).not.toContain(article.title)
  expect(nodes.match(/空目录/g)).toHaveLength(6)
  expect(nodes).toContain("部署步骤")
  expect(nodes).toContain("参考资料")
})

describe("热榜单篇补位", () => {
  it("多源事件优先，单篇按分数随时间衰减，筛选后重排并排除过期稿", async () => {
    const second = { ...s, id: randomUUID(), name: "另一媒体", owner: "另一媒体" }
    configure([s, second])
    const make = (id: string, hours: number) => ({
      ...article,
      id,
      url: "/" + id,
      title: id,
      content: "单独的稿件" + id,
      publishedAt: t - hours * 3600000,
    })
    io.feed = async (src) =>
      JSON.stringify(
        src.id === s.id
          ? [make("热点原稿", 40), make("昨天高分", 24), make("今日投稿", 0), make("今天高分", 0), make("过期", 48)]
          : [make("热点原稿独立报道", 40)],
      )
    io.chat = async (_cfg, _model, prompt) => {
      const title = JSON.parse(prompt.split("材料：")[1]!.split("\n")[0]!).title
      const related =
        title === "热点原稿独立报道" ? news.dashboard().articles.find((r) => r.title === "热点原稿")!.id : ""
      const score = title === "今天高分" ? 96 : title === "今日投稿" ? 84 : 98
      return { result: JSON.stringify({ ...a, title, score, related, relation: related ? "same" : "new" }), tokens: 1 }
    }
    await news.run()
    const list = news.list("hot", "", "", 1)
    expect(list.items.map((r) => r.title)).toEqual(["热点原稿", "今天高分", "今日投稿", "昨天高分"])
    expect(list.items[0]?.participants).toBe(2)
    expect(list.items[1]).toMatchObject({ participants: 1, rising: false })
    expect(news.list("hot", second.name, "", 1).total).toBe(1)
    expect(news.list("latest", "", "", 1).total).toBe(5)
  })
})

describe("封面和订阅尾注", () => {
  it("排除数字文件名的推广图和独立公众号尾注，保留讨论公众号的段落", async () => {
    const pub = { ...s, internal: false, key: undefined, fetchArticle: true }
    configure([pub])
    io.feed = async () =>
      JSON.stringify([
        {
          ...article,
          content: '<p>测试公众号：接口正常。</p><p>公众号：<img src="/123.png"></p><img src="/chart.png">',
        },
      ])
    await news.run()
    const item = news.list("latest", "", "", 1).items[0]!
    expect(item.media?.images).toHaveLength(1)
    expect(JSON.stringify(news.detail(item.id))).toContain("测试公众号：接口正常。")
    await news.media(item.media!.id, item.media!.version, item.media!.images[0]!)
    expect(io.media).toHaveBeenCalledWith(expect.anything(), "https://news.example/chart.png", "image", undefined)
  })
  it("根据图像内容识别无文件名线索的二维码，保留清晰插图", async () => {
    const { coverScore } = await import("../src/topics/cover.js")
    const { default: sharp } = await import("sharp")
    const { createElement } = await import("react")
    const { renderToStaticMarkup } = await import("react-dom/server")
    const { QRCodeSVG } = await import("qrcode.react")
    const svg = renderToStaticMarkup(createElement(QRCodeSVG, { value: "preview-only", size: 400, marginSize: 4 }))
    expect(await coverScore(await sharp(Buffer.from(svg)).png().toBuffer())).toBe(0)
    const diagram = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="480"><rect width="800" height="480" fill="white"/><circle cx="290" cy="210" r="180" fill="blue"/></svg>',
    )
    expect(await coverScore(await sharp(diagram).jpeg().toBuffer())).toBeGreaterThan(0)
    expect(await coverScore(await sharp(diagram).resize(48).png().toBuffer())).toBe(0)
  })
  it("优先正文高质量图，二维码单独存在时也不能回流到列表", async () => {
    configure([{ ...s, internal: false, key: undefined, fetchArticle: true }])
    io.feed = async () =>
      JSON.stringify([
        { ...article, content: '说明<img src="/qr.png"><img src="/small.png"><img src="/big.png">' },
        { ...article, id: "one", title: "另文", url: "/one", content: '第二篇<img src="/qr.png">' },
      ])
    io.checkImage = async (url) => (url.includes("big") ? 95 : url.includes("small") ? 30 : 0)
    await news.run()
    const items = news.list("latest", "", "", 1).items
    const m = items.find((r) => r.media)?.media!
    expect(items.filter((r) => r.media)).toHaveLength(1)
    expect(m.images).toEqual([2, 1])
    await news.media(m.id, m.version, m.images[0]!)
    expect(io.media).toHaveBeenCalledWith(expect.anything(), "https://news.example/big.png", "image", undefined)
  })
})
describe("受约束中文翻译", () => {
  it("英文数字修订仍不可信时只翻译所需字段，不能动评分和归组", async () => {
    configure()
    io.feed = async () =>
      JSON.stringify([
        { ...article, title: "Deployment report", content: "Deployment failed during rollout at 95 percent." },
      ])
    io.chat = vi.fn(async (_c, _m, prompt) => ({
      result: JSON.stringify(
        prompt.includes("仅翻译")
          ? { summary: "部署在发布过程中失败。", score: 1, title: "不应覆盖" }
          : { ...a, summary: "失败率98%" },
      ),
      tokens: 1,
    }))
    await news.run()
    expect(news.dashboard().articles[0]).toMatchObject({ summary: "部署在发布过程中失败。", title: a.title, score: 83 })
    expect(io.chat).toHaveBeenCalledTimes(3)
  })
  it("直接返回英文也尝试翻译，译文杜撰数字时保留准确原句", async () => {
    configure()
    io.feed = async () =>
      JSON.stringify([{ ...article, title: "Deployment report", content: "Deployment failed during rollout." }])
    io.chat = vi.fn(async (_c, _m, prompt) => ({
      result: JSON.stringify(
        prompt.includes("仅翻译") ? { summary: "失败率90%" } : { ...a, summary: "Deployment failed." },
      ),
      tokens: 1,
    }))
    await news.run()
    expect(news.dashboard().articles[0]?.summary).toBe("原文摘录 · Deployment failed during rollout.")
    expect(io.chat).toHaveBeenCalledTimes(2)
  })
})

it("旧稿再次采集时只重选一次封面，不改变已发布内容和模型费用", async () => {
  const pub = { ...s, internal: false, key: "", fetchArticle: true }
  configure([pub])
  io.feed = async () =>
    JSON.stringify([{ ...article, content: '升级说明<img src="/123.png"><img src="/diagram.png">' }])
  io.checkImage = vi.fn(async () => true)
  await news.run()
  const before = news.dashboard().articles[0]!
  const db = new DatabaseSync(join(dir, "topics"))
  db.exec("UPDATE articles SET metadata=json_remove(metadata,'$.coverChecked')")
  db.close()
  io.checkImage = vi.fn(async (url: string) => (url.endsWith("123.png") ? 0 : 96))
  await news.run(pub.id)
  await news.run(pub.id)
  expect(io.checkImage).toHaveBeenCalledTimes(2)
  expect(news.list("latest", "", "", 1).items[0]?.media?.images).toEqual([1])
  expect(news.dashboard().articles[0]).toMatchObject({ ...before, revision: before.revision + 1 })
  expect(io.chat).toHaveBeenCalledTimes(1)
})

it("热榜先按条件过滤再取十条，不把信号、旧报道或已撤回报道补回榜单", async () => {
  const signal = { ...s, id: randomUUID(), name: "信号", owner: "信号", mode: "signal" as const }
  configure([{ ...s, limit: 20 }, signal], 30)
  io.feed = async (src) =>
    JSON.stringify(
      Array.from({ length: src.id === signal.id ? 1 : 11 }, (_, i) => ({
        ...article,
        id: String(i),
        url: "/" + src.id + "/" + i,
        content: src.name + String(i),
        title: i === 10 ? "低频分类" : src.name + "更新",
        publishedAt: t - i * 3600000,
      })),
    )
  io.chat = async (_c, _m, prompt) => ({
    result: JSON.stringify({ ...a, topic: prompt.includes('"title":"低频分类","text"') ? "低频分类" : "默认" }),
    tokens: 1,
  })
  await news.run()
  expect(news.list("hot", "", "", 1).total).toBe(10)
  expect(news.list("hot", signal.name, "", 1).total).toBe(0)
  expect(news.list("hot", "", "低频分类", 1).total).toBe(1)
  expect(news.list("hot", "", "", 1, " 低频分类 ").items.map((item) => item.topic)).toEqual(["低频分类"])
  expect(news.list("hot", signal.name, "", 1, "低频分类").total).toBe(0)
  expect(news.list("hot", "", "", 1, "请按期切换").total).toBe(10)
  expect(news.list("hot", "", "", 1, "没有对应的关键词").total).toBe(0)
  const old = news.dashboard().articles.find((r) => r.topic === "低频分类")!
  await news.moderate({ ...old, action: "withdraw" })
  expect(news.list("latest", "", "", 1, "低频分类").total).toBe(0)
  expect(news.list("hot", "", "低频分类", 1).total).toBe(0)
  now += 48 * 3600000
  expect(news.list("hot", "", "", 1).total).toBe(0)
})

it("翻译预算不足保留原始英文摘要且不额外调用", async () => {
  configure([s], 1)
  io.feed = async () =>
    JSON.stringify([{ ...article, title: "Deployment report", content: "Deployment stopped during rollout." }])
  io.chat = vi.fn(async () => ({
    result: JSON.stringify({ ...a, title: "Release report", summary: "English summary." }),
    tokens: 1,
  }))
  await news.run()
  expect(news.dashboard().articles[0]).toMatchObject({
    title: "Deployment report",
    summary: "原文摘录 · Deployment stopped during rollout.",
    status: "已发布",
  })
  expect(io.chat).toHaveBeenCalledTimes(1)
})

it("候选封面连续失败时不让未经检查的图片自动成为封面，详情保留其余图", async () => {
  configure([{ ...s, internal: false, key: undefined, fetchArticle: true }])
  const content = "技术图集" + Array.from({ length: 6 }, (_, i) => '<img src="/' + i + '.png">').join("")
  io.feed = async () => JSON.stringify([{ ...article, content }])
  io.checkImage = vi.fn(async () => false)
  await news.run()
  const item = news.list("latest", "", "", 1).items[0]!
  expect(item.media).toBeUndefined()
  expect(io.checkImage).toHaveBeenCalledTimes(4)
  expect(news.detail(item.id)?.reports[0]?.nodes).toEqual([
    "技术图集",
    expect.objectContaining({ index: 0 }),
    expect.objectContaining({ index: 1 }),
  ])
})

it.each([
  ["一项发表于期刊的研究分析了项目上线后出现的异常。", true],
  ["一项研究记录了分批上线时出现的问题。" + "研究还对照了其他项目的记录。".repeat(8), true],
  ["一项研究分析了三款软件，发现百分之九十有风险。", false],
  ["一项研究分析了三款工具的上线过程。", false],
] as const)("翻译区分研究引语和数量断言，保留完整句子：%s", async (summary, ok) => {
  configure()
  io.feed = async () =>
    JSON.stringify([{ ...article, title: "Research report", content: "Research into deployment challenges." }])
  io.chat = async (_c, _m, prompt) => ({
    result: JSON.stringify(prompt.includes("仅翻译") ? { summary } : { ...a, summary: "English summary." }),
    tokens: 1,
  })
  await news.run()
  expect(news.dashboard().articles[0]?.summary).toBe(ok ? summary : "原文摘录 · Research into deployment challenges.")
})

it("候选图传输中断时允许重试一次，持续中断不丢正文图", async () => {
  configure([{ ...s, internal: false, key: undefined, fetchArticle: true }])
  io.feed = async () =>
    JSON.stringify([{ ...article, content: '图集<img src="/ok.jpg"><img src="/slow.jpg"><img src="/down.jpg">' }])
  const counts = new Map<string, number>()
  io.checkImage = vi.fn(async (url: string) => {
    const n = counts.get(url) ?? 0
    counts.set(url, n + 1)
    if (url.endsWith("down.jpg") || (url.endsWith("slow.jpg") && n === 0))
      throw Object.assign(new Error("aborted"), { code: "ECONNRESET" })
    return 92
  })
  await news.run()
  expect(io.checkImage).toHaveBeenCalledTimes(5)
  const item = news.list("latest", "", "", 1).items[0]!
  expect(item.media?.images).toEqual([0, 1])
  expect(news.detail(item.id)?.reports[0]?.nodes).toHaveLength(4)
})

describe("流程图摘录", () => {
  const chart = "graph TD\n" + Array.from({ length: 12 }, (_, i) => "N" + i + " --> N" + (i + 1)).join("\n")
  async function collect(content: string) {
    configure()
    io.feed = async () => JSON.stringify([{ ...article, content }])
    await news.run()
    return news.list("latest", "", "", 1).items[0]!
  }
  it("高亮标签和换行保留完整图，普通代码在前、配图并存时仍能翻到流程图", async () => {
    const item = await collect(
      '<pre>first\nsecond</pre><img src="/a.png"><pre><code>' +
        chart.replace("graph", "<span>graph</span>").replace(/\n/g, "<br>") +
        "</code></pre>",
    )
    expect(item.media).toMatchObject({ images: [0], diagram: chart })
    expect(item.media?.code).toBeUndefined()
    expect(JSON.stringify(news.detail(item.id)?.reports)).toContain("N11 --")
  })
  it("提取独立 mermaid 容器并保留多行文本", async () => {
    const item = await collect('<div class="mermaid">' + chart + "</div>")
    expect(item.media?.diagram).toEqual(chart)
    expect(news.detail(item.id)?.reports[0]?.nodes).toEqual([{ tag: "pre", nodes: [chart] }])
  })
  it("JSON 正文里的 Markdown 流程图与普通代码示例分开处理", async () => {
    const fence = "```"
    const body = "示意图\n" + fence + "mermaid\n" + chart + "\n" + fence + "\n结束"
    const item = await collect("<pre>" + body + "</pre>" + body)
    expect(item.media?.diagram).toBe(chart)
    expect(news.detail(item.id)?.reports[0]?.nodes).toEqual([
      { tag: "pre", nodes: [body] },
      "示意图\n",
      { tag: "pre", nodes: [chart] },
      "\n结束",
    ])
  })
  it.each(["secret", "https://example.org", "字".repeat(13000)])("不能将敏感或超限图拆成代码预览 %#", async (value) => {
    const item = await collect("<pre>" + chart + "\nN12 --> Z[" + value + "]</pre>")
    expect(item.media).toBeUndefined()
  })
})

it("公网订阅临时不可用时保留发布内容，自动退避补采，成功后恢复正常间隔", async () => {
  configure([{ ...s, key: undefined, internal: false, interval: 120 }])
  await news.run()
  const calls = news.dashboard().calls
  const normal = io.feed
  io.feed = vi.fn(async () => {
    throw Object.assign(new Error(), { code: "ECONNRESET" })
  })
  now += 120 * 60000
  await news.run()
  expect(news.list("latest", "", "", 1).total).toBe(1)
  now += 4 * 60000
  await news.run()
  expect(io.feed).toHaveBeenCalledTimes(1)
  now += 60000
  await news.run()
  expect(io.feed).toHaveBeenCalledTimes(2)
  io.feed = normal
  now += 15 * 60000
  await news.run()
  expect(news.dashboard().activity[s.id]?.ok).toBe(true)
  now += 15 * 60000
  await news.run()
  expect(normal).toHaveBeenCalledTimes(2)
  expect(news.dashboard().calls).toBe(calls)
})

it("临时断网时保留正文，后续采集恢复封面，无需重做模型判断", async () => {
  configure([{ ...s, internal: false, key: undefined, fetchArticle: true }])
  io.feed = async () => JSON.stringify([{ ...article, content: '<p>迁移安排</p><img src="/recover.jpg">' }])
  io.checkImage = vi.fn(async () => {
    throw Object.assign(new Error(), { code: "ETIMEDOUT" })
  })
  await news.run()
  const old = news.list("latest", "", "", 1).items[0]!
  expect(old.media).toBeUndefined()
  expect(news.detail(old.id)?.reports[0]?.nodes).toHaveLength(2)
  const calls = news.dashboard().calls
  io.checkImage = vi.fn(async () => 97)
  await news.run(s.id)
  await news.run(s.id)
  expect(io.checkImage).toHaveBeenCalledTimes(1)
  expect(news.list("latest", "", "", 1).items[0]?.media?.images).toEqual([0])
  expect(news.dashboard().calls).toBe(calls)
})

it("内部来源失败不加速重试，停用来源也不参与重试", async () => {
  configure([{ ...s, interval: 120 }])
  io.feed = vi.fn(async () => {
    throw Object.assign(new Error(), { code: "ETIMEDOUT" })
  })
  await news.run()
  now += 15 * 60000
  await news.run()
  expect(io.feed).toHaveBeenCalledTimes(1)
  expect(news.dashboard().activity[s.id]?.retryMinutes).toBeUndefined()
})

it("公开原文连续超时后先发摘要，下轮自动补回正文与配图且不重复计费", async () => {
  configure([{ ...s, internal: false, key: undefined, fetchArticle: true }])
  io.feed = async () => JSON.stringify([{ ...article, content: "公开摘要" }])
  io.article = vi.fn(async () => {
    throw Object.assign(new Error(), { code: "ETIMEDOUT" })
  })
  await news.run()
  const initial = news.dashboard().articles[0]!
  const calls = news.dashboard().calls
  expect(io.article).toHaveBeenCalledTimes(2)
  expect(news.detail(initial.event)?.reports[0]?.nodes).toEqual(["公开摘要"])
  io.article = vi.fn(async (url: string) => ({
    url,
    html: "<article><p>" + "部署过程与操作步骤".repeat(12) + '</p><img src="/plan.webp"></article>',
  }))
  await news.run(s.id)
  await news.run(s.id)
  expect(io.article).toHaveBeenCalledTimes(1)
  expect(news.detail(initial.event)?.reports[0]?.enriched).toBe(true)
  expect(news.list("latest", "", "", 1).items[0]?.media?.images).toEqual([0])
  expect(news.dashboard().calls).toBe(calls)
  expect(news.dashboard().articles[0]?.title).toBe(initial.title)
})

it("正文内的相关推荐卡片不会替代整篇原文", async () => {
  configure([{ ...s, internal: false, key: undefined, fetchArticle: true }])
  io.feed = async () => JSON.stringify([{ ...article, content: "原始摘要" }])
  io.article = async (url) => ({
    url,
    html: `<main><h1>迁移安排</h1><section><p>${"发布时先验证主流程，再确认迁移后的数据。".repeat(8)}</p></section><h2>Related posts</h2><div class="news-group-section"><article class="card card-blog card--is-link">${"旧报道只介绍测试环境。".repeat(8)}</article></div></main>`,
  })
  await news.run()
  const item = news.list("latest", "", "", 1).items[0]!
  const report = JSON.stringify(news.detail(item.id)?.reports[0]?.nodes)
  expect(report).toContain("发布时先验证")
  expect(report).not.toMatch(/旧报道|Related posts/)
})

describe("公网信源健康调度", () => {
  const pub = { ...s, key: undefined, internal: false, interval: 60 }
  const offline = () => Promise.reject(Object.assign(new Error(), { code: "ETIMEDOUT" }))
  async function advance(minutes: number) {
    now += minutes * 60000
    await news.run()
  }
  it("连续故障后降频，重启不丢计时，探测成功同轮发布并恢复原周期", async () => {
    configure([pub])
    const normal = io.feed
    io.feed = vi.fn(offline)
    await news.run()
    for (const minutes of [5, 15, 60]) await advance(minutes)
    expect(io.feed).toHaveBeenCalledTimes(4)
    expect(news.dashboard().activity[s.id]?.message).toContain("120 分钟")
    expect(news.dashboard().activity[s.id]?.message).not.toContain("请检查")
    news.close()
    news = new NewsService(join(dir, "topics"), io, () => now)
    await advance(119)
    expect(io.feed).toHaveBeenCalledTimes(4)
    await advance(1)
    expect(io.feed).toHaveBeenCalledTimes(5)
    io.feed = normal
    await advance(239)
    expect(normal).not.toHaveBeenCalled()
    await advance(1)
    expect(news.list("latest", "", "", 1).total).toBe(1)
    expect(news.dashboard().activity[s.id]?.message).toContain("恢复")
    await advance(59)
    expect(normal).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(normal).toHaveBeenCalledTimes(2)
    expect(io.chat).toHaveBeenCalledTimes(1)
  })
  it("波动来源按最近八次成功率降频，手动采集不受阻，解析正常时模型失败也解除降频", async () => {
    configure([pub])
    for (let i = 0; i < 8; i++) {
      io.feed = i % 2 ? offline : async () => "[]"
      await news.run(pub.id)
    }
    expect(news.dashboard().activity[s.id]?.retryMinutes).toBe(120)
    io.feed = vi.fn(async () => JSON.stringify([article]))
    io.chat = vi.fn(async () => {
      throw new TopicError("模型未配置")
    })
    await news.run(pub.id)
    expect(news.dashboard().activity[s.id]).toMatchObject({ ok: false, message: expect.stringContaining("模型未配置") })
    expect(news.dashboard().activity[s.id]?.retryMinutes).toBeUndefined()
    await advance(60)
    expect(io.feed).toHaveBeenCalledTimes(2)
  })
  it("同等条件下国内来源优先，故障来源排后，内网保持位置，改地址后不继承降频", async () => {
    const cn = { ...pub, id: randomUUID(), url: "https://juejin.cn/rss" }
    const inside = { ...s, id: randomUUID() }
    configure([pub, inside, cn])
    const order: string[] = []
    io.feed = async (source) => {
      order.push(source.id)
      return source.url === cn.url ? "invalid" : "[]"
    }
    await news.run()
    expect(order).toEqual([cn.id, inside.id, pub.id])
    order.length = 0
    await advance(60)
    expect(order).toEqual([pub.id, inside.id, cn.id])
    await advance(60)
    await advance(60)
    expect(news.dashboard().activity[cn.id]?.retryMinutes).toBe(120)
    configure([pub, inside, { ...cn, url: "https://other.example/rss" }])
    order.length = 0
    await news.run()
    expect(order).toEqual([cn.id])
    expect(news.dashboard().activity[cn.id]?.ok).toBe(true)
  })
  it("按原站要求推迟采集，异常等待值不会触发密集请求或永久停用", async () => {
    configure([pub])
    expect(new OriginWait(503, new Date(t + 91 * 60000).toUTCString(), t).minutes).toBe(91)
    expect(new OriginWait(503, "invalid").minutes).toBe(0)
    expect(new OriginWait(429, "999999999").minutes).toBe(1440)
    io.feed = vi.fn(async () => {
      throw new OriginWait(429, "7201")
    })
    await news.run()
    await advance(120)
    expect(io.feed).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(io.feed).toHaveBeenCalledTimes(2)
  })
  it("长期不可用时最多每天探测一次，暂停后不探测，带凭据的来源不改变频率", async () => {
    const keyed = { ...pub, id: randomUUID(), key: "fixture" }
    configure([{ ...pub, interval: 360 }, keyed])
    io.feed = vi.fn(offline)
    for (let i = 0; i < 10; i++) await news.run(pub.id)
    expect(news.dashboard().activity[s.id]?.retryMinutes).toBe(1440)
    configure([{ ...pub, enabled: false }, keyed])
    await news.run()
    await advance(5)
    expect(io.feed).toHaveBeenCalledTimes(11)
    await advance(1440)
    expect(io.feed).toHaveBeenCalledTimes(12)
    expect(news.dashboard().activity[keyed.id]?.retryMinutes).toBeUndefined()
  })
})

it("暂停的故障来源不再让健康来源的成员列表持续显示未更新", async () => {
  const bad = { ...s, id: randomUUID(), internal: false, key: undefined }
  configure([s, bad])
  io.feed = async (source) => (source.id === bad.id ? "bad" : JSON.stringify([article]))
  await news.run()
  expect(news.list("latest", "", "", 1).stale).toBe(true)
  configure([s, { ...bad, enabled: false }])
  expect(news.list("latest", "", "", 1)).toMatchObject({ stale: false, total: 1, updated: t })
  expect(news.dashboard().activity[bad.id]?.ok).toBe(false)
})

it("故障图站只影响当前展示，封面切换到可用站，正文保留上下文且不改媒体下标，恢复免重算", async () => {
  configure([{ ...s, key: undefined, internal: false }])
  let online = false
  io.imageAvailable = (url) => online || !url.includes("slow.example")
  io.feed = async () =>
    JSON.stringify([
      {
        ...article,
        content:
          '<p>迁移步骤<img src="https://slow.example/1" alt="部署图"></p><img src="https://slow.example/2"><img src="/ok"><video src="/clip"></video>',
      },
    ])
  await news.run()
  const read = () => news.list("latest", "", "", 1).items[0]!
  const before = read()
  expect(before.media).toMatchObject({ images: [2], video: 3 })
  const nodes = () => news.detail(before.id)?.reports[0]?.nodes
  expect(JSON.stringify(nodes())).toContain("部署图")
  expect(JSON.stringify(nodes())).not.toContain('"index":0')
  expect(nodes()).toContainEqual(expect.objectContaining({ tag: "image", index: 2 }))
  online = true
  expect(read().media).toMatchObject({ version: before.media?.version, images: [0, 1, 2] })
  expect(JSON.stringify(nodes())).toContain('"index":0')
  expect(io.chat).toHaveBeenCalledTimes(1)
})

it("后台自动探测已到期的图站，无需等待下次订阅或成员点击，暂停来源后停止", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  try {
    const pub = { ...s, internal: false, key: undefined, interval: 360 }
    configure([pub, { ...s, id: randomUUID() }])
    io.feed = vi.fn(async (source) => (source.id === pub.id ? JSON.stringify([article]) : "[]"))
    await news.run()
    const current = news.dashboard().settings
    const id = news.list("latest", "", "", 1).items[0]!.id
    let offline = true
    io.imageProbeDue = () => offline
    io.imageAvailable = () => !offline
    io.checkImage = vi.fn(async () => {
      offline = false
      return 90
    })
    expect(news.list("latest", "", "", 1).items[0]?.media?.images).toEqual([])
    news.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(io.checkImage).toHaveBeenCalledExactlyOnceWith("https://news.example/image")
    expect(news.list("latest", "", "", 1).items[0]?.media?.images).toEqual([0])
    expect(news.detail(id)?.reports[0]?.nodes).toContainEqual(expect.objectContaining({ tag: "image", index: 0 }))
    offline = true
    news.save({ ...current, sources: current.sources.map((x) => (x.id === pub.id ? { ...x, enabled: false } : x)) })
    await vi.advanceTimersByTimeAsync(60000)
    expect(io.checkImage).toHaveBeenCalledTimes(1)
    expect(io.feed).toHaveBeenCalledTimes(2)
    expect(io.chat).toHaveBeenCalledTimes(1)
  } finally {
    news.close()
    vi.useRealTimers()
  }
})

it("临时图片链接更新慢时不阻塞后续阅读，后台更新完毕后自动复用", async () => {
  const pub = { ...s, internal: false, key: undefined, fetchArticle: true }
  configure([pub])
  io.feed = async () => JSON.stringify([{ ...article, content: "摘要", url: "https://juejin.cn/post/1" }])
  const page = (expires: number) => ({
    url: "https://juejin.cn/post/1",
    html:
      "<article>" +
      "介绍迁移步骤。".repeat(10) +
      '<img src="https://p.byteimg.com/a?x-expires=' +
      expires +
      '"></article>',
  })
  io.article = async () => page(1)
  await news.run()
  const m = news.list("latest", "", "", 1).items[0]!.media!
  vi.useFakeTimers()
  try {
    let unblock!: (p: ReturnType<typeof page>) => void
    io.article = vi.fn(
      () =>
        new Promise<ReturnType<typeof page>>((done) => {
          unblock = done
        }),
    )
    let awaited = true
    const request = news
      .media(m.id, m.version, 0)
      .catch(() => undefined)
      .finally(() => {
        awaited = false
      })
    await vi.advanceTimersByTimeAsync(2000)
    expect(awaited).toBe(false)
    expect(io.media).not.toHaveBeenCalled()
    await request
    unblock(page(now / 1000 + 3600))
    await news.media(m.id, m.version, 0)
    expect(io.article).toHaveBeenCalledTimes(1)
    expect(io.media).toHaveBeenCalledTimes(1)
    expect(io.chat).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it("图站暂不可用时略去文件名、重复说明及链接，图注和原文入口仍可用", async () => {
  configure([{ ...s, key: undefined, internal: false }])
  const labels = [
    "header_blog_Security Oversight",
    "云端交接架构",
    "云端交接架构",
    "cover-124.png",
    "https://example.com/cdn?id=5",
  ]
  io.feed = async () =>
    JSON.stringify([
      {
        ...article,
        content: "技术图集" + labels.map((alt, i) => '<img src="/' + i + '.png" alt="' + alt + '">').join(""),
      },
    ])
  io.imageAvailable = () => false
  await news.run()
  const item = news.list("latest", "", "", 1).items[0]!
  const report = news.detail(item.id)!.reports[0]!
  const content = JSON.stringify(report.nodes)
  expect(content).not.toMatch(/header_blog|cover-124|cdn\?id/)
  expect(content.match(/云端交接架构/g)).toHaveLength(1)
  expect(content.match(/部分配图暂不可用/g)).toHaveLength(1)
  expect(report.url).toBe("https://news.example/post/x")
})
