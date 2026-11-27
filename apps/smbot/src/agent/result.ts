/** Agent 统一结果与输出清洗（对拍 eabot/agent_client.py + agent_io.py）。 */

export interface AgentResult {
  text: string
  sessionId: string
  ok: boolean
  error: string
  meta: Record<string, unknown>
  /** 已被 agent 受理：一旦为 true 绝不换后端重发（避免重复副作用）。 */
  accepted: boolean
}

export function agentResult(p: Partial<AgentResult> = {}): AgentResult {
  return { text: "", sessionId: "", ok: true, error: "", meta: {}, accepted: false, ...p }
}

export function failResult(error: string, meta: Record<string, unknown> = {}): AgentResult {
  return agentResult({ ok: false, error, meta })
}

export function stripThinking(text: string): string {
  return (text.includes("<thinking>") ? text.replace(/<thinking>[\s\S]*?<\/thinking>/g, "") : text).trim()
}

const SESSION_LOST_HINTS = ["session not found", "no such session", "session closed", "runtime closed", "session expired"]
const TRANSIENT_HINTS = ["econnreset", "econnrefused", "socket hang up", "503", "502", "temporarily unavailable"]

/** 错误文案 → 稳定标签；404 单独归类（未受理，可安全重建重试）。 */
export function classifyError(raw: string): string {
  const low = (raw || "").toLowerCase()
  if (low.includes("404")) return "http_404"
  if (SESSION_LOST_HINTS.some((h) => low.includes(h))) return "session_lost"
  if (TRANSIENT_HINTS.some((h) => low.includes(h))) return "transient"
  if (low.includes("abort") || low.includes("cancel")) return "aborted"
  if (low.includes("timeout") || low.includes("timed out")) return "timeout"
  return "agent_error"
}

const ANSI_RE = /\x1b\[[0-9;]*m/g
const NOISE_PREFIXES = [
  "Admin panel already running", "Model:", "Session:", "Thinking",
  "Hi! I'm ready", "Hi there!", "What would you like to work on",
  "Web admin panel listening", "Admin panel started",
]
const NOISE_LINE_RE = /^(\[|INFO|WARN|DEBUG|Error|✓|✗|Loading|Retriev)/
const NOISE_PATTERNS = [/^Admin panel started \(in-process\):\s*pid=\d+,\s*url=/]

/** codeagent stdout 噪声过滤，提取最终回复（行为与 extract_final_reply 一致）。 */
export function extractFinalReply(stdout: string): string {
  const text = (stdout || "").trim()
  if (!text) return ""
  const lines = text.replace(ANSI_RE, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const clean = lines.filter(
    (ln) => !NOISE_LINE_RE.test(ln) && !NOISE_PREFIXES.some((p) => ln.startsWith(p)) && !NOISE_PATTERNS.some((p) => p.test(ln)),
  )
  return clean.join("\n").trim()
}
