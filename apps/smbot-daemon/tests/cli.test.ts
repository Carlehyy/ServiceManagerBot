/** CLI 参数解析是纯函数：只测语法与格式；`run` 的启动流程与卸载用注入的假实现，不起真实进程。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { EXIT, parseArgs, runCli, runDaemonCore, TAKEOVER_RETRY_INTERVAL_MS, TAKEOVER_WAIT_MS, UsageError } from "../src/cli.js"
import { silentLogger } from "../src/log.js"

const PIN = "3d46a49c48430f4bb60b206d48bc00e08db96a72600335705439476952693ebb"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function eaddrinuse(): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error("listen EADDRINUSE")
  error.code = "EADDRINUSE"
  return error
}

interface RunContext {
  output: string[]
  errors: string[]
  listens: number
  connects: number
  closes: number
}

/** 假的控制管道与连接：`listenErrors` 依次决定每次 listen 的结果，用完后成功。 */
async function runWith(options: {
  takeover: boolean
  listenErrors?: NodeJS.ErrnoException[]
  reason?: "stopped" | "replaced" | "unauthorized" | "protocol_mismatch" | "fatal"
  failure?: string | null
}): Promise<{ code: number; context: RunContext }> {
  const context: RunContext = { output: [], errors: [], listens: 0, connects: 0, closes: 0 }
  const pending = [...(options.listenErrors ?? [])]
  const code = await runDaemonCore({
    control: {
      listen: async () => {
        context.listens += 1
        const error = pending.shift()
        if (error !== undefined) throw error
      },
      close: async () => {
        context.closes += 1
      },
    },
    connect: async () => {
      context.connects += 1
      return options.reason ?? "stopped"
    },
    takeover: options.takeover,
    // 不让测试真的等满 10 秒重试窗口。
    sleep: async () => {},
    log: silentLogger,
    out: (text) => context.output.push(text),
    err: (text) => context.errors.push(text),
    ...(options.failure === undefined ? {} : { failure: () => options.failure ?? null }),
  })
  return { code, context }
}

describe("runDaemonCore", () => {
  it("接管模式下管道先被占用、随后可用时继续连接平台", async () => {
    const { code, context } = await runWith({ takeover: true, listenErrors: [eaddrinuse()] })
    expect(code).toBe(EXIT.OK)
    expect(context.listens).toBe(2)
    expect(context.connects).toBe(1)
    expect(context.output).toEqual([])
  })

  it("接管模式下 10 秒内一直被占用时按「已在运行」退出", async () => {
    const attempts = 1 + TAKEOVER_WAIT_MS / TAKEOVER_RETRY_INTERVAL_MS
    const { code, context } = await runWith({
      takeover: true,
      listenErrors: Array.from({ length: attempts }, () => eaddrinuse()),
    })
    expect(code).toBe(EXIT.OK)
    expect(context.listens).toBe(attempts)
    expect(context.output).toEqual(["ServiceManagerBot Daemon 已在运行"])
    expect(context.connects).toBe(0)
  })

  it("普通启动遇到管道被占立即退出，不重试", async () => {
    const { code, context } = await runWith({ takeover: false, listenErrors: [eaddrinuse()] })
    expect(code).toBe(EXIT.OK)
    expect(context.listens).toBe(1)
    expect(context.output).toEqual(["ServiceManagerBot Daemon 已在运行"])
    expect(context.connects).toBe(0)
  })

  it("管道建立失败且不是被占用时回失败", async () => {
    const error: NodeJS.ErrnoException = new Error("access denied")
    error.code = "EACCES"
    const { code, context } = await runWith({ takeover: true, listenErrors: [error] })
    expect(code).toBe(EXIT.FAILED)
    expect(context.errors[0]).toContain("无法建立控制管道")
    expect(context.listens).toBe(1)
  })

  it("连接被平台替代时正常退出并关闭管道", async () => {
    const { code, context } = await runWith({ takeover: false, reason: "replaced" })
    expect(code).toBe(EXIT.OK)
    expect(context.closes).toBe(1)
  })

  it("令牌被拒时回失败并打印原因", async () => {
    const { code, context } = await runWith({ takeover: false, reason: "unauthorized", failure: "请重新执行 install" })
    expect(code).toBe(EXIT.FAILED)
    expect(context.errors).toEqual(["请重新执行 install"])
    expect(context.closes).toBe(1)
  })
})

describe("uninstall", () => {
  /** 只准备已知文件：卸载后数据目录应当整体消失。这里不放配置，避免卸载流程去连控制管道。 */
  function seedKnownFiles(home: string): void {
    mkdirSync(path.join(home, "logs"), { recursive: true })
    mkdirSync(path.join(home, "run"), { recursive: true })
    for (const file of [
      path.join("logs", "daemon.log"),
      path.join("logs", "daemon.log.1"),
      "smbot-daemon.exe",
      "smbot-daemon-run.exe",
      "smbot-daemon.exe.old",
      "smbot-daemon.exe.new",
      "smbot-daemon-run.exe.old",
      "smbot-daemon-run.exe.new",
      path.join("run", "electron-console-shim.cjs"),
    ]) {
      writeFileSync(path.join(home, file), "x")
    }
  }

  it("清掉升级残留与 shim，数据目录为空时整体删除", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-uninstall-"))
    roots.push(home)
    seedKnownFiles(home)
    const output: string[] = []
    const errors: string[] = []
    const code = await runCli(["uninstall", "--yes"], {
      env: { SMBOT_DAEMON_HOME: home },
      platform: "win32",
      stdout: (text) => output.push(text),
      stderr: (text) => errors.push(text),
      writeAutostart: () => {},
    })
    expect(code).toBe(EXIT.OK)
    expect(errors).toEqual([])
    expect(existsSync(home)).toBe(false)
  })

  it("数据目录里还有未知文件时只删已知文件，目录保留", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-uninstall-"))
    roots.push(home)
    seedKnownFiles(home)
    writeFileSync(path.join(home, "notes.txt"), "保留我")
    const output: string[] = []
    const errors: string[] = []
    const code = await runCli(["uninstall", "--yes"], {
      env: { SMBOT_DAEMON_HOME: home },
      platform: "win32",
      stdout: (text) => output.push(text),
      stderr: (text) => errors.push(text),
      writeAutostart: () => {},
    })
    expect(code).toBe(EXIT.OK)
    expect(errors).toEqual([])
    expect(existsSync(home)).toBe(true)
    expect(existsSync(path.join(home, "notes.txt"))).toBe(true)
    // 已知文件与其所在空目录清掉了，未知文件所在的目录保留。
    expect(existsSync(path.join(home, "smbot-daemon.exe.old"))).toBe(false)
    expect(existsSync(path.join(home, "run"))).toBe(false)
    expect(existsSync(path.join(home, "logs"))).toBe(false)
  })
})

describe("parseArgs", () => {
  it("无参数与帮助命令都落到 help", () => {
    expect(parseArgs([])).toEqual({ name: "help" })
    expect(parseArgs(["help"])).toEqual({ name: "help" })
    expect(parseArgs(["--help"])).toEqual({ name: "help" })
  })

  it("version 打印版本号", () => {
    expect(parseArgs(["version"])).toEqual({ name: "version" })
    expect(parseArgs(["-v"])).toEqual({ name: "version" })
  })

  it("install 解析并规范化服务器地址、配对码与指纹", () => {
    const command = parseArgs([
      "install",
      "--server",
      "wss://platform.example.com:8443",
      "--pair",
      "abcdef-ghjklm",
      "--pin",
      "3d:46:a4:9c:48:43:0f:4b:b6:0b:20:6d:48:bc:00:e0:8d:b9:6a:72:60:03:35:70:54:39:47:69:52:69:3e:bb",
      "--no-autostart",
      "--yes",
    ])
    expect(command).toEqual({
      name: "install",
      server: "wss://platform.example.com:8443",
      pair: "ABCDEF-GHJKLM",
      pin: PIN,
      noAutostart: true,
      yes: true,
    })
  })

  it("回环地址允许 ws://，非回环地址一律拒绝", () => {
    const loopback = parseArgs(["install", "--server", "ws://127.0.0.1:3111", "--pair", "ABCDEF-GHJKLM", "--pin", PIN])
    expect(loopback.name === "install" && loopback.server).toBe("ws://127.0.0.1:3111")
    // 平台在明文回环下生成的安装命令不带 --pin（没有证书可固定）；配置里只留占位指纹。
    const withoutPin = parseArgs(["install", "--server", "ws://127.0.0.1:3111", "--pair", "ABCDEF-GHJKLM"])
    expect(withoutPin).toEqual({ name: "install", server: "ws://127.0.0.1:3111", pair: "ABCDEF-GHJKLM", pin: "0".repeat(64), noAutostart: false, yes: false })
    expect(() => parseArgs(["install", "--server", "ws://platform.example.com:80", "--pair", "ABCDEF-GHJKLM", "--pin", PIN]))
      .toThrow(/wss:\/\//)
  })

  it("拒绝非 ws/wss 协议、带路径的地址与非法指纹", () => {
    expect(() => parseArgs(["install", "--server", "https://example.com", "--pair", "ABCDEF-GHJKLM", "--pin", PIN])).toThrow(UsageError)
    expect(() => parseArgs(["install", "--server", "wss://example.com/api", "--pair", "ABCDEF-GHJKLM", "--pin", PIN])).toThrow(UsageError)
    expect(() => parseArgs(["install", "--server", "wss://example.com", "--pair", "ABCDEF-GHJKLM", "--pin", "not-a-pin"])).toThrow(UsageError)
  })

  it("缺少必填参数与未知参数都报用法错误", () => {
    expect(() => parseArgs(["install", "--pair", "ABCDEF-GHJKLM", "--pin", PIN])).toThrow(/--server/)
    expect(() => parseArgs(["install", "--server", "wss://example.com", "--pin", PIN])).toThrow(/--pair/)
    expect(() => parseArgs(["install", "--server", "wss://example.com", "--pair", "ABCDEF-GHJKLM"])).toThrow(/--pin/)
    expect(() => parseArgs(["install", "--server", "wss://example.com", "--pair", "ABCDEF-GHJKLM", "--pin", PIN, "--force"])).toThrow(/不认识参数/)
    expect(() => parseArgs(["nonsense"])).toThrow(/未知命令/)
  })

  it("配对码必须是 12 位大写字母数字", () => {
    expect(() => parseArgs(["install", "--server", "wss://example.com", "--pair", "abcdef", "--pin", PIN])).toThrow(/配对码/)
    expect(() => parseArgs(["install", "--server", "wss://example.com", "--pair", "ABCDE0-GHJKLM", "--pin", PIN])).toThrow(/配对码/)
  })

  it("status 支持 --json", () => {
    expect(parseArgs(["status"])).toEqual({ name: "status", json: false })
    expect(parseArgs(["status", "--json"])).toEqual({ name: "status", json: true })
    expect(() => parseArgs(["status", "--yaml"])).toThrow(UsageError)
  })

  it("autostart 只接受 on / off", () => {
    expect(parseArgs(["autostart", "on"])).toEqual({ name: "autostart", enabled: true })
    expect(parseArgs(["autostart", "off"])).toEqual({ name: "autostart", enabled: false })
    expect(() => parseArgs(["autostart"])).toThrow(UsageError)
    expect(() => parseArgs(["autostart", "maybe"])).toThrow(UsageError)
  })

  it("uninstall 默认要求确认", () => {
    expect(parseArgs(["uninstall"])).toEqual({ name: "uninstall", yes: false })
    expect(parseArgs(["uninstall", "--yes"])).toEqual({ name: "uninstall", yes: true })
  })

  it("run / start / stop / doctor 不接受参数", () => {
    for (const name of ["run", "start", "stop", "doctor"]) {
      expect(parseArgs([name])).toEqual({ name })
      expect(() => parseArgs([name, "extra"])).toThrow(UsageError)
    }
  })
})

it("公网模式必须显式选择 WSS，缺失指纹与混合参数均不允许降级", () => {
  const args = ["install", "--server", "wss://site.example", "--pair", "ABCDEF-GHJKLM"]
  expect(parseArgs([...args, "--public-tls"])).toMatchObject({ server: "wss://site.example", pin: "web-pki" })
  expect(() => parseArgs(args)).toThrow(/--pin/)
  expect(() => parseArgs([...args, "--pin", PIN, "--public-tls"])).toThrow(/--public-tls/)
  expect(() => parseArgs([...args, "--pin", "web-pki"])).toThrow()
  expect(() => parseArgs(["install", "--server", "ws://localhost", "--pair", "ABCDEF-GHJKLM", "--public-tls"])).toThrow()
})
