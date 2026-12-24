/**
 * 管理后台交办动作审计（说明书 §3.3/§7 平台侧）。
 *
 * 管理员交办动作分三类落 `logs/admin-audit.jsonl`（gitignored，运行态不入库）：
 * - 本机执行（后台 PM2 操作等本机命令动作）
 * - 定时任务（后台创建/修改调度任务）
 * - 对外派发（主动给名单外/任意账号发消息，须明确收件人与内容范围）
 * 另记「名单与策略」（两份名单、三角色 Pi 策略、团队工作区根的保存）。
 *
 * 每条记录：操作人、时间、类别、动作、对象、内容范围、是否成功。
 * 约束：任何密钥/token 明文不得进入审计记录（操作人用登录名或固定标识 bearer-token，
 * 绝不记录 bearer token 值本身）；写入失败不阻断业务（审计尽力而为，与 agent 侧 tool-audit 一致）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { LOGS_DIR_NAME } from "../paths.js"
import { nowText } from "../logger.js"

export const ADMIN_AUDIT_NAME = "admin-audit.jsonl"

export type AdminAuditCategory = "本机执行" | "定时任务" | "对外派发" | "名单与策略" | "外部集成"

export interface AdminAuditRecord {
  ts: string
  operator: string
  category: AdminAuditCategory
  action: string
  target: string
  scope: string
  allowed: boolean
}

export function adminAuditPath(baseDir: string): string {
  const dir = path.join(baseDir, LOGS_DIR_NAME)
  mkdirSync(dir, { recursive: true })
  return path.join(dir, ADMIN_AUDIT_NAME)
}

/** 追加一条审计记录（不抛错，失败仅打日志，不阻断业务）。 */
export function recordAdminAudit(opts: {
  baseDir: string
  operator: string
  category: AdminAuditCategory
  action: string
  target?: string
  scope?: string
  allowed?: boolean
  now?: Date
}): void {
  if (privateAction(opts.action, opts.target)) return
  const rec: AdminAuditRecord = {
    ts: nowText(opts.now),
    operator: String(opts.operator || "unknown"),
    category: opts.category,
    action: opts.action,
    target: String(opts.target ?? ""),
    scope: String(opts.scope ?? ""),
    allowed: Boolean(opts.allowed ?? true),
  }
  try {
    appendFileSync(adminAuditPath(opts.baseDir), JSON.stringify(rec, null, 0) + "\n", "utf8")
  } catch (e) {
    console.log(`[后台审计] 写入失败（不阻断）: ${e}`)
  }
}

// Historical files also contain private plugin activity. Filter before paging,
// even for the text log endpoint, without mutating retained audit files.
function privateAction(action: string, target = "") {
  return /^(?:plugin-|http-)/.test(action) || target.startsWith("/api/admin/integrations/plugins")
}

/** 读取最近 maxLines 条审计记录（坏行跳过，不中断）。 */
export function readAdminAudit(baseDir: string, maxLines = 200): AdminAuditRecord[] {
  const p = path.join(baseDir, LOGS_DIR_NAME, ADMIN_AUDIT_NAME)
  if (!existsSync(p)) return []
  let text = ""
  try {
    text = readFileSync(p, "utf8")
  } catch {
    return []
  }
  const lines = text.split(/\r?\n/).filter(Boolean)
  const out: AdminAuditRecord[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Partial<AdminAuditRecord>
      if (parsed && typeof parsed === "object" && typeof parsed.ts === "string" &&
          typeof parsed.action === "string" && typeof parsed.operator === "string" &&
          typeof parsed.scope === "string" && typeof parsed.target === "string" &&
          typeof parsed.category === "string" && typeof parsed.allowed === "boolean" &&
          !privateAction(parsed.action, parsed.target)) {
        out.push({
          ts: String(parsed.ts ?? ""),
          operator: String(parsed.operator ?? ""),
          category: (parsed.category ?? "") as AdminAuditCategory,
          action: String(parsed.action ?? ""),
          target: String(parsed.target ?? ""),
          scope: String(parsed.scope ?? ""),
          allowed: Boolean(parsed.allowed ?? true),
        })
      }
    } catch {
      // 跳过坏行
    }
  }
  return out.slice(-maxLines)
}
