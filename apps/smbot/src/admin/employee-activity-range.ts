export const ACTIVITY_RANGE_MAX_DAYS = 366
export const ACTIVITY_DAY_MS = 86_400_000

export type EmployeeActivityRange = { from: string; to: string }

export function activityDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
}

export function parseActivityRange(from: unknown, to: unknown): EmployeeActivityRange | undefined {
  if (!activityDate(from) || !activityDate(to) || from > to) return
  if (Date.parse(to) - Date.parse(from) >= ACTIVITY_RANGE_MAX_DAYS * ACTIVITY_DAY_MS) return
  return { from, to }
}
