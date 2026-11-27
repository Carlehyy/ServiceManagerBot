/** 小工具：Python 风格 repr、时区时间格式、JSON 文件读写。 */
import { existsSync, readFileSync } from "node:fs"
import { atomicWriteJson } from "../config/loader.js"

/** 模拟 Python f"{list}" 输出：['a', 'b']；空列表/空值由调用方处理。 */
export function pyRepr(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (typeof x === "string" ? `'${x}'` : pyRepr(x))).join(", ")}]`
  if (v === null || v === undefined) return "None"
  if (v === true) return "True"
  if (v === false) return "False"
  return String(v)
}

/** 'YYYY-MM-DD HH:mm[:ss]'（指定时区，默认 Asia/Shanghai）。 */
export function fmtTime(d: Date, opts: { tz?: string; seconds?: boolean } = {}): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: opts.tz ?? "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(d)
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00"
  const base = `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`
  return opts.seconds ? `${base}:${g("second")}` : base
}

export function compactStamp(d: Date, tz = "Asia/Shanghai"): string {
  return fmtTime(d, { tz, seconds: true }).replace(/[-:]/g, "").replace(" ", "_")
}

export function readJsonFile<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T
  } catch {
    return fallback
  }
}

export function writeJsonFile(file: string, data: unknown): void {
  atomicWriteJson(file, data)
}

/** 从模型回复中取第一个 {...} JSON 对象。 */
export function extractJsonObject(text: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const m = /\{[\s\S]*\}/.exec(text || "")
  if (!m) return { ok: false, error: "模型未返回有效 JSON" }
  try {
    return { ok: true, data: JSON.parse(m[0]) as Record<string, unknown> }
  } catch (e) {
    return { ok: false, error: `JSON 解析失败: ${(e as Error).message}` }
  }
}
