
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { DATA_FILE_DEFAULTS } from "../paths.js"

export function dutyPath(baseDir: string, configured: string = DATA_FILE_DEFAULTS.duty): string {
  return path.isAbsolute(configured) ? configured : path.join(baseDir, configured)
}

/** 查当日值班人（周一~周五，从 duty.json 周表取）。无排班返回空串。 */
export function getOncallName(d: Date | null, baseDir: string, configured: string = DATA_FILE_DEFAULTS.duty): string {
  const p = dutyPath(baseDir, configured)
  if (!existsSync(p)) return ""
  let data: { weeks?: Array<{ start: string; duty: string[] }> }
  try {
    data = JSON.parse(readFileSync(p, "utf8")) as typeof data
  } catch {
    return ""
  }
  const today = d ?? new Date()
  const y = today.getFullYear(), m = today.getMonth(), day = today.getDate()
  const todayDate = new Date(y, m, day)
  for (const week of data.weeks ?? []) {
    const start = parseIsoDate(week.start)
    if (!start) continue
    const end = new Date(start)
    end.setDate(end.getDate() + 5)
    if (todayDate >= start && todayDate < end) {
      const idx = (todayDate.getDay() + 6) % 7 // Monday=0
      const duty = week.duty ?? []
      if (idx >= 0 && idx < duty.length) return duty[idx] ?? ""
    }
  }
  return ""
}

function parseIsoDate(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}
