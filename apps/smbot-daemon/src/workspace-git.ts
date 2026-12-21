import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

// Git 的 -z 路径相对于仓库根。仅返回当前目录子项的标记，不返回仓库路径。
export async function workspaceGit(cwd: string) {
  const changes = new Map<string, string>()
  const git = async (...args: string[]) => (await run("git", [
    "-C", cwd, "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=",
    ...args,
  ], { timeout: 1800, windowsHide: true, maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } })).stdout
  try {
    const prefix = (await git("rev-parse", "--show-prefix")).replace(/\r?\n$/, "")
    // 本地仓库可定义外部清理命令。浏览目录时不执行这些命令。
    const keys = await git("config", "--local", "--includes", "--name-only", "--list", "-z")
    if (keys.split("\0").some(key => /^(filter\.|extensions\.worktreeconfig$)/i.test(key))) return changes
    const rows = (await git("status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=all", "--", ".")).split("\0")
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      const xy = row.slice(0, 2)
      if (/[RC]/.test(xy)) i++
      const file = row.slice(3)
      if (!file.startsWith(prefix)) continue
      const name = file.slice(prefix.length).split("/")[0]
      if (!name) continue
      const state = /U|AA|DD/.test(xy) ? "U" : xy.includes("R") ? "R"
        : xy.includes("D") ? "D" : xy.includes("A") ? "A" : xy === "??" ? "?" : "M"
      const prev = changes.get(name)
      changes.set(name, prev === "U" || state === "U" ? "U" : prev && prev !== state ? "M" : state)
    }
  } catch { /* 非仓库、Git 缺失或超时不影响浏览。 */ }
  return changes
}
