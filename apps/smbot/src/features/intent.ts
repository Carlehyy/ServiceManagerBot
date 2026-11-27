
/** 命令前缀意图（规则优先，与现网 match_command 对齐的常用入口）。 */

const RULES: Array<[string, string[]]> = [
  ["help", ["/help", "/帮助", "帮助"]],
  ["session", ["/会话列表", "/会话切", "/会话重置", "/新话题", "/新任务"]],
  ["schedule", ["/定时", "/任务"]],
  ["watch", ["/监听"]],
  ["codehub", ["/codehub"]],
  ["onebox", ["/onebox"]],
  ["wiki", ["/wiki"]],
  ["log_analysis", ["/日志分析"]],
  ["autofix", ["/autofix", "/自动修复"]],
]

export function matchCommand(text: string): string | null {
  const q = (text || "").trim()
  if (!q) return null
  for (const [intent, prefixes] of RULES) {
    for (const p of prefixes) {
      if (q === p || q.startsWith(p + " ") || (p.startsWith("/") && q.startsWith(p))) {
        // /新话题 不得被 /监听 截胡：更长短语已按表顺序，session 在 watch 前
        return intent
      }
    }
  }
  return null
}
