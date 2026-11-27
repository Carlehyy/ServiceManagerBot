
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { LOGS_DIR_NAME, projectRoot } from "../paths.js"
import { nowText } from "../logger.js"

export const AUDIT_NAME = "tool-audit.jsonl"

export function auditPath(baseDir?: string): string {
  const root = baseDir ?? projectRoot()
  const dir = path.join(root, LOGS_DIR_NAME)
  mkdirSync(dir, { recursive: true })
  return path.join(dir, AUDIT_NAME)
}

export function audit(opts: {
  requesterId: string
  convKey: string
  tool: string
  data?: string
  allowed?: boolean
  detail?: string
  runId?: string
  baseDir?: string
  now?: Date
}): void {
  const rec = {
    ts: nowText(opts.now),
    requester_id: opts.requesterId,
    conv_key: opts.convKey,
    run_id: opts.runId ?? "",
    tool: opts.tool,
    data: opts.data ?? "",
    allowed: Boolean(opts.allowed ?? true),
    detail: opts.detail ?? "",
  }
  try {
    const p = auditPath(opts.baseDir)
    appendFileSync(p, JSON.stringify(rec, null, 0) + "\n", "utf8")
  } catch (e) {
    console.log(`[审计] 写入失败（不阻断）: ${e}`)
  }
}
