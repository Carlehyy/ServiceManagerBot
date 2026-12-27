import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { expect, it, vi } from "vitest"
import { macBackground } from "../src/mac-background.js"

async function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mac-terminal-")))
  const daemon = join(base, "daemon"), cwd = join(base, "work"), home = join(daemon, "home")
  for (const dir of [daemon, cwd, home]) mkdirSync(dir, { mode: 0o700 })
  let active = true
  const { launch, release } = await macBackground({
    file: process.execPath, args: [], env: { CODEX_HOME: home }, codexShell: true,
  }, { daemon, cwd, home, probe: false, codexActive: () => active })
  const mcp = JSON.parse(launch.env.CODEX_CONFIG!).mcp_servers.smbot_workspace
  const child = spawn(launch.file, [...launch.args, ...mcp.args], { cwd, env: launch.env })
  const answers = new Map<number, (text: string) => void>()
  createInterface({ input: child.stdout }).on("line", line => {
    const { id, result, error } = JSON.parse(line)
    answers.get(id)?.(error?.message ?? result.content[0].text)
    answers.delete(id)
  })
  let seq = 0
  function call(name: string, args: object) {
    const id = ++seq
    return new Promise<string>(resolve => {
      answers.set(id, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n")
    })
  }
  return {
    cwd, call, revoke() { active = false },
    close() {
      child.stdin.end()
      release()
      rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

it.runIf(process.platform === "darwin")("真实 PTY 可等待和输入，隔离终端句柄，后台长命令只启动一次", async () => {
  const a = await fixture(), b = await fixture()
  try {
    const first = await a.call("workspace_shell", {
      command: 'test -t 0 && test -t 1 && echo ready || exit 8; read answer; echo "got-$answer" > result; exit 7',
      tty: true, wait_ms: 600,
    })
    expect(first).toContain("ready")
    const id = /terminal_id=(\w+)/.exec(first)?.[1]
    expect(id).toBeTruthy()
    expect(await b.call("workspace_continue", { terminal_id: id, input: "foreign\n" })).toContain("Unknown")
    expect(await a.call("workspace_continue", { terminal_id: id, input: "local\n" })).toContain("Exit code 7")
    expect(readFileSync(join(a.cwd, "result"), "utf8")).toBe("got-local\n")
    const long = await a.call("workspace_shell", { command: "echo once >> log; sleep 0.6; echo done", wait_ms: 100 })
    const terminal_id = /terminal_id=(\w+)/.exec(long)?.[1]
    expect(terminal_id).toBeTruthy()
    expect(await a.call("workspace_continue", { terminal_id })).toContain("done")
    expect(readFileSync(join(a.cwd, "log"), "utf8")).toBe("once\n")
    expect(await a.call("workspace_continue", { terminal_id })).toContain("Unknown")
  } finally { a.close(); b.close() }
})

it.runIf(process.platform === "darwin")("终端撤销和主动停止都回收 PTY 进程组，拒绝再写入", async () => {
  const a = await fixture()
  try {
    for (const action of ["sleep", "read", "revoke"]) {
      const first = await a.call("workspace_shell", {
        tty: true, wait_ms: 500,
        command: "trap '' HUP; echo $$ > pid; " + (action === "sleep" ? "sleep 8" : "read -t 8 answer") + "; touch late",
      })
      const terminal_id = /terminal_id=(\w+)/.exec(first)?.[1]
      expect(terminal_id).toBeTruthy()
      const pid = Number(readFileSync(join(a.cwd, "pid"), "utf8"))
      expect(pid).toBeGreaterThan(1)
      expect(() => process.kill(-pid, 0)).not.toThrow()
      if (action !== "revoke") await a.call("workspace_continue", { terminal_id, stop: true })
      else a.revoke()
      await vi.waitFor(() => expect(() => process.kill(-pid, 0)).toThrow(), { timeout: 2400 })
      expect(existsSync(join(a.cwd, "late"))).toBe(false)
    }
    expect(await a.call("workspace_shell", { command: "touch denied" })).not.toContain("Exit code 0")
    expect(existsSync(join(a.cwd, "denied"))).toBe(false)
  } finally { a.close() }
})
