/**
 * RPC 方法登记表：方法名查表、按方法处理超时。
 * 超时后的迟到结果必须丢弃：客户端已经回过 daemon_timeout，不能再补一帧。
 */
import { describe, expect, it } from "vitest"
import { DAEMON_RPC_ERROR } from "../../smbot/src/agent/acp/daemon-protocol.js"
import type { DirEntryLike } from "../src/dirs.js"
import { createMemoryLogger, silentLogger } from "../src/log.js"
import { createRpcDispatch, INSTALLABLE_PRESETS } from "../src/methods.js"
import type { CommandRunner } from "../src/rpc.js"

/** 登记表用例不该真的执行 PowerShell。 */
const runner: CommandRunner = async () => {
  throw new Error("测试不该执行 PowerShell")
}

/** 手动控制 settle 时机的 readdir：用来制造「超时之后才返回」的场景。 */
function pendingReaddir(): {
  readdir: () => Promise<readonly DirEntryLike[]>
  resolve: (entries: readonly DirEntryLike[]) => void
  reject: (error: Error) => void
} {
  let resolveFn: (entries: readonly DirEntryLike[]) => void = () => {}
  let rejectFn: (error: Error) => void = () => {}
  const promise = new Promise<readonly DirEntryLike[]>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { readdir: () => promise, resolve: resolveFn, reject: rejectFn }
}

describe("createRpcDispatch", () => {
  it("协议里的每个方法都登记在表内，其它名字一律不认", () => {
    const dispatch = createRpcDispatch({ runner, log: silentLogger })
    expect(dispatch.has("refreshTelemetry")).toBe(true)
    expect(dispatch.has("inspect")).toBe(true)
    expect(dispatch.has("install")).toBe(true)
    expect(dispatch.has("listDirs")).toBe(true)
    expect(dispatch.has("agentConfig")).toBe(true)
    expect(dispatch.has("shell")).toBe(false)
    expect(dispatch.has("")).toBe(false)
    expect(dispatch.has(1)).toBe(false)
    // 原型链上的名字不能算已登记，否则等于绕过登记表。
    expect(dispatch.has("constructor")).toBe(false)
    expect(dispatch.has("toString")).toBe(false)
  })

  it("install 的预设名只认登记表自己的键：原型链上的名字同样回 daemon_task_not_allowed", async () => {
    const dispatch = createRpcDispatch({ runner, log: silentLogger })
    for (const preset of ["constructor", "__proto__", "toString", "hasOwnProperty", "deepseek-"]) {
      await expect(dispatch.run("install", { preset })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_ALLOWED })
    }
    // 真正登记的预设才会走到执行器。
    await expect(dispatch.run("install", { preset: "deepseek" })).rejects.toThrow("测试不该执行 PowerShell")
  })

  it("Codex 安装只能使用固定适配包，POSIX 禁止自动安装", async () => {
    const dispatch = createRpcDispatch({ runner, log: silentLogger })
    expect(INSTALLABLE_PRESETS.codex).toEqual(["@agentclientprotocol/codex-acp@2.18.0"])
    await expect(dispatch.run("install", { preset: "codex" })).rejects.toThrow("测试不该执行 PowerShell")
    const posix = createRpcDispatch({ runner, log: silentLogger, posix: true })
    await expect(posix.run("install", { preset: "codex" })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_SUPPORTED })
  })

  it("读 Agent 配置的预设名同样只认登记表自己的键，且不执行任何命令", async () => {
    const dispatch = createRpcDispatch({
      runner,
      log: silentLogger,
      agentConfig: { homedir: () => "C:\\Users\\test", env: {} },
    })
    for (const preset of ["constructor", "__proto__", "toString", "claude", "codex"]) {
      await expect(dispatch.run("agentConfig", { preset })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_ALLOWED })
    }
    // 登记过的预设只读文件，不会走到 PowerShell 执行器。
    await expect(dispatch.run("agentConfig", { preset: "zcode" })).resolves.toMatchObject({ preset: "zcode", mcp: [], skills: [] })
  })

  it("列目录的成功日志走分发器的 logger：只记条数与耗时，不含目录内容", async () => {
    const log = createMemoryLogger()
    const dispatch = createRpcDispatch({
      runner,
      log,
      dirs: { posix: false, driveExists: async (root) => root === "C:\\", homedir: () => "C:\\Users\\secret-user" },
    })
    await dispatch.run("listDirs", { path: null })
    expect(log.lines).toHaveLength(1)
    expect(log.lines[0]).toMatch(/entries=1 total=1/)
    expect(log.lines[0]).not.toContain("secret-user")
  })

  it("处理超时回 daemon_timeout，迟到的结果丢弃", async () => {
    const gate = pendingReaddir()
    const dispatch = createRpcDispatch({
      runner,
      log: silentLogger,
      dirs: { posix: false, readdir: gate.readdir },
      timeouts: { listDirs: 20 },
    })
    let released = 0
    await expect(dispatch.run("listDirs", { path: "C:\\work" }, () => { released++ }))
      .rejects.toMatchObject({ code: DAEMON_RPC_ERROR.TIMEOUT })
    expect(released).toBe(0)
    // 迟到的结果：不能抛、不能再产生任何副作用。
    gate.resolve([])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(released).toBe(1)
  })

  it("超时后迟到的失败也不会变成未处理异常", async () => {
    const gate = pendingReaddir()
    const dispatch = createRpcDispatch({
      runner,
      log: silentLogger,
      dirs: { posix: false, readdir: gate.readdir },
      timeouts: { listDirs: 20 },
    })
    await expect(dispatch.run("listDirs", { path: "C:\\work" })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.TIMEOUT })
    gate.reject(new Error("late"))
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
})
