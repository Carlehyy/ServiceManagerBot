import { afterEach, expect, it, vi } from "vitest"
import { convertUnit, dailyWord } from "../src/integrations/plugins/octop-local.js"
import { runExtra } from "../src/integrations/plugins/octop-extra.js"

const scope = (message: string) => ({ memberId: 1, check: () => {}, signal: new AbortController().signal, message })
const offline = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw Error("unexpected request")
  })
afterEach(() => {
  vi.restoreAllMocks()
})

it("performs local conversions and a date-stable English lesson without network access", async () => {
  const request = offline()
  expect(convertUnit({ value: 10, from_unit: "mi", to_unit: "km" }).result).toBeCloseTo(16.09344)
  expect(convertUnit({ value: 1, from_unit: "lb", to_unit: "kg" }).result).toBeCloseTo(0.45359237)
  expect(convertUnit({ value: 32, from_unit: "f", to_unit: "c" }).result).toBe(0)
  expect(convertUnit({ value: 0, from_unit: "k", to_unit: "c" }).result).toBe(-273.15)
  expect(() => convertUnit({ value: -1, from_unit: "k", to_unit: "f" })).toThrow()
  expect(() => convertUnit({ value: 1, from_unit: "kg", to_unit: "m" })).toThrow()
  const first = Date.UTC(2026, 11, 24, 15, 59)
  expect(dailyWord(undefined, first).date).toBe("2026-12-24")
  expect(dailyWord(undefined, first + 60000).date).toBe("2026-12-25")
  expect(new Set(Array.from({ length: 30 }, (_, i) => dailyWord(undefined, first + 86400000 * i).word)).size).toBe(30)
  expect(dailyWord("EMPATHY")).toMatchObject({ word: "empathy", meaning: "同理心" })
  expect(() => dailyWord("notfound")).toThrow()
  await expect(runExtra("daily-english", { word: "empathy" }, scope("每日英语"))).rejects.toThrow()
  await expect(
    runExtra("unit-convert", { value: Infinity, from_unit: "km", to_unit: "m" }, scope("换算")),
  ).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
})

it("projects location and forecast data, discarding coordinates outside the forecast request", async () => {
  const request = offline()
  request.mockResolvedValueOnce(
    Response.json({ results: [{ name: "北京", latitude: 39.9, longitude: 116.4, url: "http://example.invalid" }] }),
  )
  request.mockResolvedValueOnce(
    Response.json({
      timezone: "Asia/Shanghai",
      current: { time: "2026-12-24T09:00", temperature_2m: 5, weather_code: 0 },
      daily: {
        time: ["2026-12-24"],
        weather_code: [61],
        temperature_2m_min: [2],
        temperature_2m_max: [8],
        precipitation_probability_max: [60],
      },
    }),
  )
  const result = await runExtra("weather", { city: "北京", days: 1 }, scope("北京天气"))
  expect(result).toMatchObject({
    location: "北京",
    conditions: "晴",
    forecast: [{ conditions: "小雨", rainOrSnowPercent: 60 }],
  })
  expect(JSON.stringify(result)).not.toMatch(/latitude|longitude|example.invalid/)
  expect(request.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
    "geocoding-api.open-meteo.com",
    "api.open-meteo.com",
  ])
  for (const [, init] of request.mock.calls) {
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" })
    expect(new Headers(init?.headers).has("Authorization")).toBe(false)
  }
})

it("filters non-video hits, prefers the title, constructs its own links and limits fields", async () => {
  const request = offline()
  request.mockResolvedValueOnce(
    Response.json({
      list: [
        { id: 1, type: 3, name: "OST" },
        { id: 2, type: 6, name: "剧集" },
        { id: 3, type: 2, name: "动画", name_cn: "天气之子", url: "http://untrusted.invalid", summary: "unwanted" },
      ],
    }),
  )
  const r = await runExtra("movie-search", { query: "天气之子", limit: 1 }, scope("搜索电影《天气之子》"))
  expect(r).toMatchObject({ items: [{ title: "天气之子", type: "动画", url: "https://bgm.tv/subject/3" }] })
  expect(JSON.stringify(r)).not.toMatch(/untrusted|unwanted/)
  expect(new URL(String(request.mock.calls[0]![0])).host).toBe("api.bgm.tv")
})
it("only sends a literal public IP, checks the echoed address and omits coordinates", async () => {
  const request = offline()
  for (const ip of [
    "",
    "::1",
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "fc00::1",
    "::ffff:127.0.0.1",
    "192.168.0.1",
    "8.8.8.8/32",
    "8.8.8.8?x",
    "bad.example",
  ])
    await expect(runExtra("ip-lookup", { ip }, scope("查询 IP " + ip))).rejects.toThrow()
  await expect(runExtra("ip-lookup", { ip: "8.8.8.8" }, scope("查询 18.8.8.8"))).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  const data = { ip: "8.8.8.8", success: true, country: "美国", latitude: 1.2, connection: { isp: "test", asn: 17 } }
  request.mockResolvedValueOnce(Response.json(data))
  const result = await runExtra("ip-lookup", { ip: "8.8.8.8" }, scope("查询 8.8.8.8 的归属地"))
  expect(result).toMatchObject({ ip: "8.8.8.8", isp: "test" })
  expect(result).not.toHaveProperty("latitude")
  request.mockResolvedValueOnce(Response.json(data))
  await expect(runExtra("ip-lookup", { ip: "1.1.1.1" }, scope("IP 1.1.1.1"))).rejects.toThrow()
  const ip = "2001:4860:4860::8888"
  request.mockResolvedValueOnce(Response.json({ ...data, ip }))
  await expect(runExtra("ip-lookup", { ip }, scope("IP " + ip))).resolves.toMatchObject({ ip })
})
it("validates exchange direction, crypto timestamps and stock codes without guessing missing prices", async () => {
  const request = offline()
  const get = (input: object) => runExtra("market-quotes", input, scope("行情：美元兑人民币、比特币、sh600519"))
  const forex = { kind: "forex", base: "USD", quote: "CNY" }
  const crypto = { kind: "crypto", ids: ["bitcoin"] }
  const stock = { kind: "stock", codes: ["sh600519"] }
  for (const invalid of [
    { ...stock, codes: ["sz000001"] },
    { ...stock, codes: ["sh000001/x"] },
    { ...crypto, ids: ["test/token"] },
    { ...forex, quote: "USD" },
    { ...forex, ids: ["bitcoin"] },
  ]) {
    await expect(get(invalid)).rejects.toThrow()
  }
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(Response.json({ base: "USD", date: "2026-12-24", rates: { CNY: 7 } }))
  await expect(get(forex)).resolves.toMatchObject({ rate: 7, asOf: "2026-12-24" })
  request.mockResolvedValueOnce(Response.json({ base: "CNY", date: "2026-12-24", rates: { CNY: 7 } }))
  await expect(get(forex)).rejects.toThrow()
  request.mockResolvedValueOnce(Response.json({ bitcoin: { cny: 7, usd: 1, last_updated_at: 1700000000 } }))
  await expect(get(crypto)).resolves.toMatchObject({ rows: [{ id: "bitcoin", asOf: "2023-11-14T22:13:20.000Z" }] })
  const fields = ["demo", 1, 10, 12, ...Array(26).fill(0), "2026-12-24", "14:35:31"]
  const response = () => new Response('var hq_str_sh600519="' + fields.join(",") + '";')
  request.mockResolvedValueOnce(response())
  await expect(get(stock)).resolves.toMatchObject({ rows: [{ code: "sh600519", price: 12, previousClose: 10 }] })
  fields[3] = 0
  request.mockResolvedValueOnce(response())
  await expect(get(stock)).resolves.toMatchObject({ rows: [{ price: null }] })
  request.mockResolvedValueOnce(new Response('var hq_str_sh600519="";'))
  await expect(get(stock)).rejects.toThrow()
})
it("refuses fabricated or unsafe terms, oversized bodies, invalid dates and upstream failures", async () => {
  const request = offline()
  for (const query of ["..", "https://example.org", "a/b", "secret=hidden", "abc\n123"]) {
    await expect(runExtra("movie-search", { query }, scope(query))).rejects.toThrow()
  }
  const get = () => runExtra("weather", { city: "北京" }, scope("北京天气"))
  await expect(runExtra("weather", { city: "其他城市" }, scope("北京天气"))).rejects.toThrow()
  await expect(runExtra("weather", { city: "北京", days: 8 }, scope("北京天气"))).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(new Response("too many", { status: 429 }))
  await expect(get()).rejects.toThrow(/限流/)
  request.mockResolvedValueOnce(new Response("x".repeat(524289)))
  await expect(get()).rejects.toThrow(/不可用/)
  request.mockRejectedValueOnce(Error("private upstream detail"))
  await expect(get()).rejects.toThrow(/公开数据源暂时不可用/)
  request.mockResolvedValueOnce(Response.json({ base: "USD", date: "yesterday", rates: { CNY: 7 } }))
  await expect(
    runExtra("market-quotes", { kind: "forex", base: "USD", quote: "CNY" }, scope("美元兑人民币")),
  ).rejects.toThrow()
})
