import { afterEach, expect, it, vi } from "vitest"
import https from "node:https"
import { Readable } from "node:stream"
import { EventEmitter } from "node:events"
import sharp from "sharp"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { createTransport, transport } from "../src/topics/transport.js"
import type { Source } from "../src/topics/types.js"

vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) =>
    host === "unstable.example"
      ? [1, 2, 3, 4].map((i) => ({ address: "93.184.216." + i }))
      : host === "feed.example"
        ? [{ address: "93.184.216.34" }, { address: "93.184.216.35" }]
        : [{ address: host === "private.example" ? "10.0.0.1" : "93.184.216.34" }],
}))
const source = { url: "https://feed.example/rss", internal: false } as Source
const url = "https://feed.example/cover.webp"

async function setup(policy = "public, max-age=60") {
  vi.stubEnv("https_proxy", "http://proxy.example:8888")
  vi.stubEnv("no_proxy", "direct.example")
  const data = await sharp({ create: { width: 320, height: 200, channels: 3, background: "white" } })
    .webp()
    .toBuffer()
  const requests: https.RequestOptions[] = []
  vi.spyOn(https, "request").mockImplementation(((
    _url: URL,
    opts: https.RequestOptions,
    reply: (r: Readable) => void,
  ) => {
    requests.push(opts)
    const res = Object.assign(Readable.from([data]), {
      headers: { "content-type": "image/webp", "cache-control": policy, "content-length": String(data.length) },
      statusCode: 200,
    })
    return Object.assign(new EventEmitter(), { end: () => reply(res) })
  }) as unknown as typeof https.request)
  return { requests, data }
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it("公网图片经代理仍锁定已校验 IP，保留原站 TLS，跳过内网、认证、NO_PROXY 和视频", async () => {
  const { requests } = await setup()
  for (const [src, target] of [
    [source, "https://cdn.example/a"],
    [source, "https://direct.example/a"],
    [{ ...source, internal: true }, url],
    [{ ...source, key: "synthetic", mediaAuth: true }, url],
  ] as const)
    (await transport.media(src, target, "image", undefined)).destroy()
  ;(await transport.media(source, url, "video", "bytes=0-9")).destroy()
  expect(requests[0]!.agent).toBeTruthy()
  expect(requests[0]).toMatchObject({
    hostname: "93.184.216.34",
    servername: "cdn.example",
    headers: { host: "cdn.example" },
  })
  expect(requests.slice(1).every((r) => r.agent === false)).toBe(true)
  await expect(transport.media(source, "https://private.example/a", "image", undefined)).rejects.toThrow("网络范围")
  expect(requests).toHaveLength(5)
})
it("复用通过封面检测的公开图片，独立流，认证和 Range 请求不命中，到期重新取", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { data, requests } = await setup()
  expect(await transport.checkImage!(url)).toBeGreaterThan(0)
  for (let i = 0; i < 2; i++) {
    const res = await transport.media(source, url, "image", undefined)
    expect(res.headers["content-type"]).toBe("image/webp")
    expect(await res.toArray()).toEqual([data])
  }
  expect(requests).toHaveLength(1)
  ;(await transport.media({ ...source, key: "synthetic" }, url, "image", undefined)).destroy()
  ;(await transport.media(source, url, "image", "bytes=1-2")).destroy()
  vi.setSystemTime(Date.now() + 61000)
  ;(await transport.media(source, url, "image", undefined)).destroy()
  expect(requests).toHaveLength(4)
})
it.each(["public, no-store, max-age=3600", "private, max-age=300", "max-age=300", "public, max-age=300, s-maxage=0"])(
  "禁止共享的封面不复用 %s",
  async (policy) => {
    const transport = createTransport()
    const { requests } = await setup(policy)
    await transport.checkImage!(url)
    ;(await transport.media(source, url, "image", undefined)).destroy()
    expect(requests).toHaveLength(2)
  },
)

it("直连时首次 503 后切换校验过的地址并解压订阅，403 不重试", async () => {
  const { gzipSync } = await import("node:zlib")
  vi.stubEnv("no_proxy", "*")
  const addresses: string[] = []
  let code = 503
  vi.spyOn(https, "request").mockImplementation(((
    _url: URL,
    opts: https.RequestOptions,
    reply: (r: Readable) => void,
  ) => {
    opts.lookup!("feed.example", { family: 4 }, (_e, ip) => addresses.push(String(ip)))
    const res = Object.assign(Readable.from([gzipSync("<rss/>")]), {
      statusCode: code,
      headers: { "content-encoding": "gzip" },
    })
    if (code === 503) code = 200
    return Object.assign(new EventEmitter(), { end: () => reply(res) })
  }) as unknown as typeof https.request)
  expect(await transport.feed(source)).toBe("<rss/>")
  expect(addresses).toEqual(["93.184.216.34", "93.184.216.35"])
  code = 403
  await expect(transport.feed(source)).rejects.toThrow("认证")
  expect(addresses).toHaveLength(3)
})

it("可缓存的封面跨实例复用，到期后回源，签名参数不同不共用", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topic-cache-"))
  const file = join(dir, "news.db")
  const signed = url + "?signature=synthetic"
  const { data, requests } = await setup()
  vi.useFakeTimers({ toFake: ["Date"] })
  let db = new DatabaseSync(file)
  try {
    await createTransport(db).checkImage!(signed)
    expect(db.prepare("select id from public_images").get()?.id).toMatch(/^[a-f0-9]{64}$/)
    db.close()
    db = new DatabaseSync(file)
    const second = createTransport(db)
    expect(await second.checkImage!(signed)).toBeGreaterThan(0)
    const img = await second.media(source, signed, "image", undefined)
    expect(await img.toArray()).toEqual([data])
    expect(requests).toHaveLength(1)
    ;(await second.media(source, url, "image", undefined)).destroy()
    expect(requests).toHaveLength(2)
    vi.setSystemTime(Date.now() + 61000)
    ;(await second.media(source, signed, "image", undefined)).destroy()
    expect(requests).toHaveLength(3)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it("正文图片首次加载后可复用，限流、登录与 HTTPS 重定向到内网均不继续请求", async () => {
  const { requests, data } = await setup()
  const local = createTransport()
  const load = () => local.media(source, url, "image", undefined)
  expect(await (await load()).toArray()).toEqual([data])
  expect(await (await load()).toArray()).toEqual([data])
  expect(requests).toHaveLength(1)
  for (const code of [429, 401, 302]) {
    vi.mocked(https.request).mockImplementationOnce(((_u: URL, _o: unknown, cb: (r: Readable) => void) =>
      Object.assign(new EventEmitter(), {
        end: () =>
          cb(
            Object.assign(Readable.from([]), {
              statusCode: code,
              headers: { location: "https://private.example/hidden" },
            }),
          ),
      })) as unknown as typeof https.request)
    await expect(local.feed(source)).rejects.toThrow(code === 302 ? "网络范围" : code === 429 ? "受限" : "认证")
  }
  expect(https.request).toHaveBeenCalledTimes(4)
})
it("压缩前未超限的订阅仍需限制解压后的大小", async () => {
  const { gzipSync } = await import("node:zlib")
  const payload = gzipSync(Buffer.alloc(2 * 1024 * 1024 + 1))
  vi.spyOn(https, "request").mockImplementation(((_u: URL, _o: unknown, cb: (r: Readable) => void) =>
    Object.assign(new EventEmitter(), {
      end: () =>
        cb(Object.assign(Readable.from([payload]), { statusCode: 200, headers: { "content-encoding": "gzip" } })),
    })) as unknown as typeof https.request)
  await expect(transport.feed(source)).rejects.toThrow("2 MB")
  expect(https.request).toHaveBeenCalledTimes(1)
})

it.each([
  ["max-age=3600", 2],
  ["private, max-age=120", 3],
  ["no-store, max-age=120", 3],
  ["no-cache, max-age=120", 3],
] as const)("公开正文只在同一版本使用有效期缓存 %s", async (policy, expected) => {
  const { requests } = await setup(policy)
  const local = createTransport()
  for (const imageScope of ["one", "one", "two"]) {
    const res = await local.media({ ...source, imageScope }, url, "image", undefined)
    await res.toArray()
  }
  expect(requests).toHaveLength(expected)
})
it("无代理时两个地址无响应，在同一订阅请求总时限内依次切到第三个地址", async () => {
  vi.useFakeTimers()
  vi.stubEnv("no_proxy", "*")
  const addresses: string[] = []
  vi.spyOn(https, "request").mockImplementation(((
    _url: URL,
    opts: https.RequestOptions,
    reply: (r: Readable) => void,
  ) => {
    opts.lookup!("unstable.example", { family: 4 }, (_e, ip) => addresses.push(String(ip)))
    const client = new EventEmitter()
    return Object.assign(client, {
      destroy: (e: Error) => client.emit("error", e),
      end: () => {
        if (addresses.at(-1) === "93.184.216.3")
          reply(Object.assign(Readable.from([Buffer.from("<rss/>")]), { headers: {}, statusCode: 200 }))
      },
    })
  }) as unknown as typeof https.request)
  const pending = transport.feed({ ...source, url: "https://unstable.example/feed" })
  await vi.advanceTimersByTimeAsync(8000)
  expect(addresses).toEqual(["93.184.216.1", "93.184.216.2", "93.184.216.3"])
  expect(await pending).toBe("<rss/>")
})

it("原站 503 要求等待时传给调度器，不立即重发订阅请求", async () => {
  vi.spyOn(https, "request").mockImplementation(((_url: URL, _opts: unknown, reply: (r: Readable) => void) =>
    Object.assign(new EventEmitter(), {
      end: () => reply(Object.assign(Readable.from([]), { statusCode: 503, headers: { "retry-after": "5410" } })),
    })) as unknown as typeof https.request)
  await expect(transport.feed(source)).rejects.toMatchObject({ minutes: 91 })
  expect(https.request).toHaveBeenCalledTimes(1)
})

it("公网图连续超时后封面和正文共享冷却，重启仍能读取缓存，恢复只放行一个探测", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { data } = await setup()
  const db = new DatabaseSync(":memory:")
  try {
    let client = createTransport(db)
    const asset = "https://direct.example/a.jpg"
    await client.checkImage!(asset)
    const request = vi.mocked(https.request)
    const good = request.getMockImplementation()!
    request.mockClear().mockImplementation((() => {
      const req = new EventEmitter()
      return Object.assign(req, { end: () => req.emit("error", Object.assign(Error(), { code: "ETIMEDOUT" })) })
    }) as unknown as typeof https.request)
    const broken = "https://direct.example/b.jpg?sig=example"
    await expect(client.media(source, broken, "image", undefined)).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(2)
    client = createTransport(db)
    request.mockImplementation(good)
    expect(client.imageAvailable?.(asset)).toBe(true)
    expect(client.imageAvailable?.(broken)).toBe(false)
    expect(await (await client.media(source, asset, "image", undefined)).toArray()).toEqual([data])
    await expect(client.checkImage!(broken)).rejects.toThrow()
    await expect(client.media(source, broken, "image", undefined)).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(2)
    expect(await client.checkImage!(url)).toBeGreaterThan(0)
    await client.feed({ ...source, url: "https://direct.example/rss" })
    ;(await client.media({ ...source, internal: true }, broken, "image", undefined)).destroy()
    ;(await client.media({ ...source, key: "synthetic" }, broken, "image", undefined)).destroy()
    expect(request).toHaveBeenCalledTimes(6)
    vi.advanceTimersByTime(300000)
    const first = client.checkImage!(broken)
    const other = client.media(source, broken, "image", undefined)
    expect(await first).toBeGreaterThan(0)
    expect(await (await other).toArray()).toEqual([data])
    expect(request).toHaveBeenCalledTimes(7)
    expect(client.imageAvailable?.("https://direct.example/another")).toBe(true)
  } finally {
    db.close()
  }
})

it("单图丢失或拒绝访问不影响其他图片，限流按原站要求等待，失败探测自动延长冷却", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const client = createTransport()
  let code = 404
  const request = vi.spyOn(https, "request").mockImplementation(((_u: URL, _o: unknown, reply: (r: Readable) => void) =>
    Object.assign(new EventEmitter(), {
      end: () =>
        reply(
          Object.assign(Readable.from([]), {
            headers: code === 429 ? { "retry-after": "600" } : {},
            statusCode: code,
          }),
        ),
    })) as unknown as typeof https.request)
  const load = () => client.media(source, url, "image", undefined)
  for (code of [404, 403, 404, 429]) await expect(load()).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(4)
  vi.advanceTimersByTime(599999)
  await expect(load()).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(4)
  vi.advanceTimersByTime(1)
  code = 503
  await expect(load()).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(5)
  vi.advanceTimersByTime(899999)
  await expect(load()).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(5)
})

it("图片无响应时成员最多等待 2.5 秒响应头，冷却期不再请求，过期后可后台探测", async () => {
  vi.useFakeTimers()
  vi.stubEnv("no_proxy", "*")
  const client = createTransport()
  const request = vi.spyOn(https, "request").mockImplementation(((_u: URL, o: https.RequestOptions) => {
    const req = new EventEmitter()
    const stop = () => req.emit("error", Object.assign(Error(), { code: "ABORT_ERR" }))
    o.signal?.addEventListener("abort", stop, { once: true })
    return Object.assign(req, { end: () => {}, destroy: stop })
  }) as unknown as typeof https.request)
  const pending = client.media(source, "https://direct.example/x", "image", undefined).catch(() => false)
  await vi.advanceTimersByTimeAsync(2500)
  expect(client.imageAvailable?.("https://direct.example/y")).toBe(false)
  expect(await pending).toBe(false)
  expect(client.imageProbeDue?.()).toBe(false)
  expect(request).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(300000)
  expect(client.imageProbeDue?.("https://direct.example/y")).toBe(true)
  expect(client.imageProbeDue?.(url)).toBe(false)
})

it("同一图站有成功响应时单张慢图只跳过该图，不让同批成功图和未检查的正文图消失", async () => {
  vi.useFakeTimers()
  vi.stubEnv("no_proxy", "*")
  const client = createTransport()
  await setup("no-store")
  const requests = vi.mocked(https.request)
  requests.mockImplementationOnce(((_url: URL, opts: https.RequestOptions) => {
    const req = new EventEmitter()
    opts.signal?.addEventListener("abort", () => req.emit("error", Object.assign(Error(), { code: "ABORT_ERR" })))
    return Object.assign(req, { end: () => {} })
  }) as unknown as typeof https.request)
  const slow = "https://direct.example/slow"
  const fast = "https://direct.example/fast"
  const pending = client.media(source, slow, "image", undefined).catch(() => false)
  await vi.advanceTimersByTimeAsync(100)
  ;(await client.media(source, fast, "image", undefined)).destroy()
  await vi.advanceTimersByTimeAsync(2400)
  expect(await pending).toBe(false)
  expect(client.imageAvailable?.(slow)).toBe(false)
  expect(client.imageAvailable?.(fast)).toBe(true)
  expect(client.imageAvailable?.("https://direct.example/new")).toBe(true)
  await expect(client.checkImage!(slow)).rejects.toThrow()
  expect(requests).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60000)
  expect(client.imageAvailable?.(slow)).toBe(true)
})
