/**
 * SDK 权限判定与提问保守答复（对拍 agent_client._judge_permission / _auto_answer）。
 * 默认拒绝：只有明确识别的只读/安全工具放行；未知工具一律拒绝。
 */
export type PermDecision = "allow" | "reject"

const SHELL_TOOLS = new Set(["bash", "shell", "sh", "zsh", "powershell", "pwsh", "cmd", "runcommand", "execute", "shellexecute", "terminal"])
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit", "applypatch", "strreplaceeditor", "createfile"])
const SAFE_TOOLS = new Set(["read", "grep", "glob", "ls", "list", "webfetch", "websearch", "todoread", "todowrite", "codesearch", "skill", "task", "agent", "bashoutput", "killshell", "notebookread"])

const DANGEROUS_SHELL = [
  /\brm\b[^\n;&|]*-[a-z]*[rf][a-z]*/i,
  /\brm\b[^\n;&|]*--(recursive|force)\b/i,
  /\b(rmdir|rd)\b/i,
  /\b(del|erase)\b/i,
  /\bdeltree\b/i,
  /\bremove-item\b/i,
  /\b(move-item|move|mv|rename|ren)\b/i,
  /\b(copy-item|copy|cp)\b[^\n;&|]*-force\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bmkfs(\.[a-z0-9]+)?\b/i,
  /\bdd\s+if=/i,
  /\b(bcdedit|vssadmin|wevtutil|cipher\s+\/w|fsutil)\b/i,
  /\bgpupdate\b[^\n;&|]*\/force/i,
  /\breg\s+delete\b/i,
  /\bsc\s+delete\b/i,
  /\bschtasks\b[^\n;&|]*\/delete/i,
  /\bwmic\b[^\n;&|]*\b(delete|call\s+uninstall)/i,
  /\btakeown\b|\bicacls\b[^\n;&|]*\/reset/i,
  /\b(bitsadmin|mshta|certutil\s+-urlcache)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*[fdx]/i,
  /\bgit\s+push\b[^\n;&|]*(\s--force\b|\s-f\b|\s\+\w)/i,
  /\bgit\s+branch\s+-d\b/i,
  /\bgit\s+update-ref\s+-d\b/i,
  /\bgit\s+worktree\s+remove\b[^\n;&|]*--force/i,
  /\bgit\s+stash\s+(clear|drop)\b/i,
  /\bgit\s+(checkout\s+--\s+\.|restore\s+\.?(\s|$)|checkout\s+\.\s*$)/i,
  /\btaskkill\b/i,
  /\bstop-process\b/i,
  /\b(shutdown|reboot|poweroff)\b/i,
  /\b(curl|wget|iwr|invoke-webrequest)\b[^\n;&|]*\|\s*(bash|sh|iex|powershell|pwsh)\b/i,
  /\b(invoke-expression|iex)\b/i,
  /-encodedcommand\b/i,
  /\bchmod\s+(-r|777)\b/i,
  /\bchown\s+-r\b/i,
]

const READONLY_CMD = /^\s*(cat|type|more|less|head|tail|grep|egrep|findstr|get-content|gc|select-string|sls|git\s+(diff|show|log|status|blame|grep)|dir|ls|find|where|stat|wc|file|du)\b/i
const WRITE_REDIRECT = /(>>?|\|\s*(tee|out-file|set-content|add-content))/i

export const PROTECTED_FILES = [
  "faq.md", "faq_pending.md", "faq_review.json", "tasks.json", "tasks_user.json",
  "watchers.json", "state.json", "smbot_state.json", "config.json", "secrets.json",
  "earobot.py", "agent_client.py", "send_msg.py", "smbot_send.py", "scheduler.py", "watcher.py", "schedule_user.py",
]

const CMD_KEYS = ["command", "cmd", "script", "command_line", "commandline"]
const PATH_KEYS = ["filepath", "file_path", "filePath", "path", "target", "notebook_path", "notebookPath", "target_file", "uri"]

export interface PermProps {
  permission?: string
  metadata?: Record<string, unknown>
  [k: string]: unknown
}

export function asBool(v: unknown): boolean {
  if (typeof v === "boolean") return v
  if (typeof v === "string") return ["1", "true", "yes", "y", "on"].includes(v.trim().toLowerCase())
  return Boolean(v)
}

function first(meta: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = meta[k]
    if (typeof v === "string" && v.trim()) return v
  }
  return ""
}

export function shellText(meta: Record<string, unknown>): string {
  const parts = [first(meta, CMD_KEYS)]
  const pats = meta.patterns
  if (Array.isArray(pats)) parts.push(...pats.map((p) => String(p)).filter(Boolean))
  else if (typeof pats === "string" && pats) parts.push(pats)
  return parts.filter(Boolean).join("\n")
}

function toolName(permission: string): string {
  return (permission || "").toLowerCase().replaceAll("-", "").replaceAll("_", "")
}

/** 返回 [allow|reject, 原因]。 */
export function judgePermission(props: PermProps): [PermDecision, string] {
  const permission = String(props.permission ?? "").trim()
  const tool = toolName(permission)
  const meta = (props.metadata && typeof props.metadata === "object" ? props.metadata : {}) as Record<string, unknown>
  if (asBool(meta.is_danger)) return ["reject", "server_marked_danger"]
  if (SHELL_TOOLS.has(tool)) {
    const text = shellText(meta)
    const low = text.toLowerCase()
    if (DANGEROUS_SHELL.some((p) => p.test(text))) return ["reject", "dangerous_command"]
    const hits = PROTECTED_FILES.filter((n) => low.includes(n))
    if (hits.length) {
      const readonly = READONLY_CMD.test(text) && !WRITE_REDIRECT.test(text)
      if (!readonly) return ["reject", `touches_protected_file:${hits[0]}`]
    }
    return ["allow", `${tool}_non_destructive`]
  }
  if (WRITE_TOOLS.has(tool)) {
    const pth = first(meta, PATH_KEYS).replaceAll("\\", "/")
    const name = (pth.split("/").pop() ?? "").toLowerCase().replace(/[.\s]+$/, "")
    // 比 Python 的 rstrip(". ") 略保守：只去掉尾部点和空格的连续，文件名 faq.md 应完整比较
    const base = (pth.split("/").pop() ?? "").toLowerCase().replace(/[. ]+$/, "")
    if (PROTECTED_FILES.includes(base) || PROTECTED_FILES.includes(name)) return ["reject", `protected_file:${base || name}`]
    return ["allow", "normal_file_write"]
  }
  if (SAFE_TOOLS.has(tool)) return ["allow", `safe_tool:${tool}`]
  return ["reject", `unknown_tool:${permission || "?"}`]
}

const SECRET_RE = /(token|password|passwd|secret|apikey|api_key|authorization)([=:\s]+)([^\s"']+)/gi
const BEARER_RE = /\b(bearer)\s+([^\s"']+)/gi

/** 审计一行摘要：不含 prompt，凭据脱敏。 */
export function permissionSummary(props: PermProps): string {
  const permission = String(props.permission ?? "?")
  const meta = (props.metadata && typeof props.metadata === "object" ? props.metadata : {}) as Record<string, unknown>
  let detail = first(meta, CMD_KEYS) || first(meta, PATH_KEYS)
  detail = detail.replaceAll("\n", " ").replace(BEARER_RE, "$1 ***").replace(SECRET_RE, "$1$2***")
  return `${permission} ${detail.slice(0, 120)}`.trim()
}

const NEG_LABELS = new Set(["否", "no", "取消", "cancel", "跳过", "skip", "reject", "拒绝", "不", "n"])

/** 无人值守提问：优先否定项，否则最后一项（通常是 Cancel）。 */
export function conservativeAnswers(questions: Array<{ options?: Array<{ label?: string }> }>): string[][] | null {
  const answers: string[][] = []
  for (const q of questions ?? []) {
    const labels = (q.options ?? []).map((o) => String(o.label ?? ""))
    const neg = labels.find((l) => NEG_LABELS.has(l.trim().toLowerCase())) ?? (labels.length ? labels[labels.length - 1] : null)
    if (neg == null) return null
    answers.push([neg])
  }
  return answers
}
