
import { existsSync, readFileSync } from "node:fs"
import { Cron } from "croner"
import path from "node:path"
import { DATA_FILE_DEFAULTS } from "../paths.js"
import { atomicWriteJson } from "../config/loader.js"

export interface ScheduleTask {
  id: string
  enabled?: boolean
  cron?: string
  name?: string
  [key: string]: unknown
}

export function loadTasks(baseDir: string, rel = DATA_FILE_DEFAULTS.tasks_system): ScheduleTask[] {
  const p = path.isAbsolute(rel) ? rel : path.join(baseDir, rel)
  if (!existsSync(p)) return []
  try {
    const data = JSON.parse(readFileSync(p, "utf8")) as { tasks?: ScheduleTask[] } | ScheduleTask[]
    if (Array.isArray(data)) return data
    return Array.isArray(data.tasks) ? data.tasks : []
  } catch {
    return []
  }
}

export function nextRun(cronExpr: string, from = new Date()): Date | null {
  try {
    return new Cron(cronExpr, { timezone: "Asia/Shanghai" }).nextRun(from)
  } catch {
    return null
  }
}

export function saveTasks(filePath: string, payload: unknown): void {
  atomicWriteJson(filePath, payload)
}
