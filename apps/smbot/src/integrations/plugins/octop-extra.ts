import { isIP } from "node:net"
import ipaddr from "ipaddr.js"
import { z } from "zod"
import { TurnError, type Scope } from "../../personal-assistant/registry.js"
import { addressAllowed } from "./http-targets.js"
import { bounded, clean, type PublicRead } from "./octop-public.js"
import { convertSchema, englishSchema, convertUnit, dailyWord } from "./octop-local.js"
import { quoteSchema, quotes } from "./octop-quotes.js"

export const extraSchemas = {
  weather: z.strictObject({
    city: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .regex(/^[\p{L}\p{M} .’'·-]+$/u)
      .describe("只填本条消息中的城市名，不翻译。"),
    days: z.int().min(1).max(7).optional(),
  }),
  "movie-search": z.strictObject({
    query: z.string().trim().min(1).max(80).describe("只填本次消息里的片名。"),
    limit: z.int().min(1).max(10).optional(),
  }),
  "ip-lookup": z.strictObject({ ip: z.string().min(2).max(45).describe("当前消息明确给出的公网 IPv4 或 IPv6。") }),
  "market-quotes": quoteSchema,
  "unit-convert": convertSchema,
  "daily-english": englishSchema,
}
const weatherNames: Record<number, string> = {
  0: "晴",
  1: "大部晴朗",
  2: "局部多云",
  3: "阴",
  45: "雾",
  48: "雾凇",
  51: "小毛毛雨",
  53: "毛毛雨",
  55: "强毛毛雨",
  56: "轻微冻毛毛雨",
  57: "强冻毛毛雨",
  61: "小雨",
  63: "中雨",
  65: "大雨",
  66: "轻微冻雨",
  67: "强冻雨",
  71: "小雪",
  73: "中雪",
  75: "大雪",
  77: "雪粒",
  80: "小阵雨",
  81: "阵雨",
  82: "强阵雨",
  85: "小阵雪",
  86: "强阵雪",
  95: "雷暴",
  96: "雷暴伴小冰雹",
  99: "雷暴伴大冰雹",
}
function condition(code: number) {
  return weatherNames[code] ?? "未知"
}
const date = z.iso.date()
async function weather(city: string, days: number, read: PublicRead) {
  const params = new URLSearchParams({ name: city, count: "3", language: "zh" })
  const geo = JSON.parse(await read("https://geocoding-api.open-meteo.com/v1/search?" + params))
  const place = z
    .object({
      results: z
        .array(
          z.object({
            name: z.string(),
            latitude: z.number().min(-90).max(90),
            longitude: z.number().min(-180).max(180),
            admin1: z.string().optional(),
            country: z.string().optional(),
          }),
        )
        .optional(),
    })
    .parse(geo).results?.[0]
  if (!place) throw new TurnError("未找到该城市，请在本条消息里给出城市名称。")
  const options = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    timezone: "auto",
    forecast_days: String(days),
    current: "temperature_2m,weather_code",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
  })
  const json = JSON.parse(await read("https://api.open-meteo.com/v1/forecast?" + options))
  const { timezone, current, daily } = z
    .object({
      timezone: z.string(),
      current: z.object({
        time: z.iso.datetime({ local: true, precision: -1 }),
        temperature_2m: z.number(),
        weather_code: z.int(),
      }),
      daily: z.object({
        time: z.array(date).length(days),
        weather_code: z.array(z.int()).length(days),
        temperature_2m_max: z.array(z.number()).length(days),
        temperature_2m_min: z.array(z.number()).length(days),
        precipitation_probability_max: z.array(z.number().min(0).max(100).nullable()).length(days),
      }),
    })
    .parse(json)
  return {
    source: "Open-Meteo · https://open-meteo.com/",
    location: [...new Set([place.country, place.admin1, place.name].filter(Boolean))].join(" ").slice(0, 100),
    timezone: clean(timezone, 60),
    asOf: current.time,
    currentC: current.temperature_2m,
    conditions: condition(current.weather_code),
    forecast: daily.time.map((date, i) => ({
      date,
      conditions: condition(daily.weather_code[i]!),
      minC: daily.temperature_2m_min[i],
      maxC: daily.temperature_2m_max[i],
      rainOrSnowPercent: daily.precipitation_probability_max[i],
    })),
  }
}
async function movies(query: string, limit: number, read: PublicRead) {
  const json = JSON.parse(
    await read(
      "https://api.bgm.tv/search/subject/" + encodeURIComponent(query) + "?responseGroup=small&max_results=25",
    ),
  )
  if (json.code === 404) return { source: "Bangumi", items: [] }
  const rows = z
    .object({
      list: z.array(
        z.object({
          id: z.int().positive(),
          type: z.int(),
          name: z.string(),
          name_cn: z.string().nullish(),
          air_date: z.string().nullish(),
        }),
      ),
    })
    .parse(json).list
  const items = rows
    .filter((r) => r.type === 2 || r.type === 6)
    .map((r) => ({
      title: clean(r.name_cn || r.name),
      original: clean(r.name),
      type: r.type === 2 ? "动画" : "真人影视",
      date: r.air_date && clean(r.air_date, 24),
      url: "https://bgm.tv/subject/" + r.id,
    }))
  const exact = (r: (typeof items)[number]) =>
    Number([r.title, r.original].some((t) => t.toLowerCase() === query.toLowerCase()))
  return { source: "Bangumi", items: items.sort((a, b) => exact(b) - exact(a)).slice(0, limit) }
}
async function ipInfo(ip: string, message: string, read: PublicRead) {
  if (
    !isIP(ip) ||
    ip.includes("%") ||
    !addressAllowed({ network: "public" }, ip) ||
    !message.split(/[^0-9a-fA-F:.]+/u).some((part) => part === ip || part === ":" + ip || part === ip + ".")
  )
    throw new TurnError("请在本条消息中指定公网 IP，不支持本机、内网或保留地址。")
  const data = JSON.parse(await read("https://ipwho.is/" + ip + "?lang=zh-CN"))
  const response = z
    .object({
      success: z.literal(true),
      ip: z.string(),
      country: z.string(),
      region: z.string().optional(),
      city: z.string().optional(),
      connection: z.object({ isp: z.string(), asn: z.int().optional() }),
    })
    .parse(data)
  if (!isIP(response.ip) || ipaddr.parse(ip).toString() !== ipaddr.parse(response.ip).toString()) throw Error()
  return {
    source: "IPWHOIS.io",
    ip,
    country: clean(response.country),
    region: clean(response.region ?? ""),
    city: clean(response.city ?? ""),
    isp: clean(response.connection.isp),
    asn: response.connection.asn,
  }
}
export async function runExtra(key: keyof typeof extraSchemas, args: unknown, scope: Scope) {
  const input = extraSchemas[key].parse(args)
  const message = scope.message ?? ""
  if ("from_unit" in input) return convertUnit(input)
  if (key === "daily-english") {
    const { word } = englishSchema.parse(input)
    if (word && !message.toLowerCase().includes(word.toLowerCase()))
      throw new TurnError("请在本条消息里写出要查询的单词。")
    return dailyWord(word)
  }
  const term = "city" in input ? input.city : "query" in input ? input.query : undefined
  if (
    term &&
    (!message.toLowerCase().includes(term.toLowerCase()) ||
      /^[. ]+$|[\p{Cc}\p{Cf}\\/@=?#]|(?:token|password|secret|bearer|api[_-]?key)\b|[a-z\d_-]{25,}/iu.test(term))
  )
    throw new TurnError("请直接写出要查询的城市或片名，不要包含链接、凭据或控制字符。")
  return bounded(scope, async (read) => {
    try {
      if ("city" in input) return await weather(input.city, input.days ?? 3, read)
      if ("query" in input) return await movies(input.query, input.limit ?? 5, read)
      if ("ip" in input) return await ipInfo(input.ip, message, read)
      if ("kind" in input) return await quotes(input, message, read)
      throw Error()
    } catch (e) {
      if (e instanceof TurnError) throw e
      throw new TurnError("公开数据源暂时不可用或未返回有效结果，请稍后重试。")
    }
  })
}
