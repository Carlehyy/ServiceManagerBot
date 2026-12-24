import { z } from "zod"
import { TurnError } from "../../personal-assistant/registry.js"
import { clean, type PublicRead } from "./octop-public.js"

const currency = z.enum([
  "USD",
  "CNY",
  "EUR",
  "JPY",
  "GBP",
  "HKD",
  "AUD",
  "CAD",
  "CHF",
  "SGD",
  "KRW",
  "INR",
  "NZD",
  "THB",
  "MYR",
  "SEK",
  "NOK",
  "DKK",
  "BRL",
  "MXN",
  "PLN",
  "ZAR",
  "TRY",
  "IDR",
  "PHP",
])
const coins = z.enum([
  "bitcoin",
  "ethereum",
  "tether",
  "solana",
  "ripple",
  "dogecoin",
  "binancecoin",
  "usd-coin",
  "cardano",
  "litecoin",
])
export const quoteSchema = z.strictObject({
  kind: z
    .enum(["forex", "crypto", "stock"])
    .describe("forex 汇率，crypto 加密货币，stock 沪深股票或指数。每次选一种。"),
  base: currency.optional().describe("汇率基准币种，如美元 USD。"),
  quote: currency.optional().describe("汇率目标币种，如人民币 CNY。"),
  ids: z.array(coins).min(1).max(5).optional().describe("加密货币 ID，BTC 用 bitcoin，ETH 用 ethereum。"),
  codes: z
    .array(z.string().regex(/^(sh|sz)[0-9]{6}$/))
    .min(1)
    .max(5)
    .optional()
    .describe("沪深证券代码，含 sh 或 sz 前缀，数字须来自本条消息。"),
})
const positive = z.number().positive()
const day = z.iso.date()
function sina(data: string, codes: string[]) {
  const rows = []
  for (const code of codes) {
    const line = data.split(/\r?\n/).find((l) => l.startsWith("var hq_str_" + code + '="'))
    const fields = line?.match(/^var hq_str_(?:sh|sz)\d{6}="([^"]*)";$/)?.[1]?.split(",")
    if (!fields?.[0] || fields.length < 32) throw new TurnError("未找到证券报价，请核对交易所及六位代码。")
    const price = Number(fields[3])
    if (!Number.isFinite(price) || price < 0) throw Error()
    const previousClose = positive.parse(Number(fields[2]))
    rows.push({
      code,
      name: clean(fields[0], 50),
      price: price || null,
      previousClose,
      status: price ? "行情快照" : "暂无成交价",
      asOf:
        day.parse(fields[30]) +
        " " +
        z.iso.time({ precision: 0 }).parse(fields[31]) +
        " +08:00",
    })
  }
  return { source: "新浪财经", rows }
}
export async function quotes(input: z.infer<typeof quoteSchema>, message: string, read: PublicRead) {
  const { kind, base, quote, ids, codes } = input
  if (kind === "forex") {
    if (!base || !quote || base === quote || ids || codes) throw new TurnError("请给出两个不同币种，例如美元兑人民币。")
    const data = JSON.parse(
      await read("https://api.frankfurter.dev/v1/latest?" + new URLSearchParams({ base, symbols: quote })),
    )
    const result = z.object({ base: z.literal(base), date: day, rates: z.record(z.string(), positive) }).parse(data)
    return { source: "Frankfurter", base, quote, rate: positive.parse(result.rates[quote]), asOf: result.date }
  }
  if (kind === "crypto") {
    if (!ids || base || quote || codes) throw new TurnError("请指定加密货币，例如比特币或以太坊。")
    const distinct = [...new Set(ids)]
    const params = new URLSearchParams({
      ids: distinct.join(","),
      vs_currencies: "usd,cny",
      include_last_updated_at: "true",
    })
    const result = JSON.parse(await read("https://api.coingecko.com/api/v3/simple/price?" + params))
    const rows = distinct.map((id) => {
      const c = z.object({ usd: positive, cny: positive, last_updated_at: z.int().positive() }).parse(result[id])
      return { id, usd: c.usd, cny: c.cny, asOf: new Date(c.last_updated_at * 1000).toISOString() }
    })
    return { source: "CoinGecko", rows }
  }
  if (!codes || base || quote || ids) throw new TurnError("请输入沪深股票或指数的证券代码，例如 sh600519。")
  const distinct = [...new Set(codes)]
  if (
    !distinct.every((code) =>
      new RegExp("(?<![a-z0-9])(?:" + code.slice(0, 2) + ")?" + code.slice(2) + "(?![a-z0-9])", "i").test(message),
    )
  )
    throw new TurnError("请在本条消息里明确给出要查的六位证券代码。")
  return sina(await read("https://hq.sinajs.cn/list=" + distinct.join(","), "sina"), distinct)
}
