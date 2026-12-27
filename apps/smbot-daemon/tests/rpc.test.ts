/**
 * RPC 解析与启动参数：全部用固定样例断言，不真的启动 PowerShell。
 * 样例的格式与 `apps/smbot/src/agent/acp/windows.ts` 的输出完全一致。
 */
import { gunzipSync } from "node:zlib"
import { createRuntimeLauncher } from "../src/streams.js"
import { silentLogger } from "../src/log.js"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import { describe, expect, it } from "vitest"
import { createSpawnRunner, INSTALL_TIMEOUT_MS, buildLaunch, isWindowsAbsolute, parseRuntimeFacts, parseWindowsInspect, tailOf } from "../src/rpc.js"

const MARK = "__SMBOT_ACP_ENV__"
const RUNTIME_MARK = "__SMBOT_ACP_RUNTIME__"

function inspectOutput(body: string): string {
  return [`${MARK}`, body, `${MARK}`].join("\r\n")
}

function runtimeOutput(body: string): string {
  return [`${RUNTIME_MARK}`, body, `${RUNTIME_MARK}`].join("\r\n")
}

describe("parseWindowsInspect", () => {
  it("解析 home、已安装与缺失原因码", () => {
    const stdout = inspectOutput(["C:\\Users\\tester", "zcode:ok", "codeagent:missing:app", "deepseek:missing:desktop", "codex:missing:package"].join("\r\n"))
    expect(parseWindowsInspect(stdout)).toEqual({
      home: "C:\\Users\\tester",
      installed: ["zcode"],
      missing: [
        { id: "codeagent", code: "app" },
        { id: "deepseek", code: "desktop" },
        { id: "codex", code: "package" },
      ],
    })
  })

  it("未知缺失原因码向前兼容为 null", () => {
    const stdout = inspectOutput(["C:\\Users\\tester", "zcode:missing:whatever", "codeagent:ok", "deepseek:ok", "codex:ok"].join("\r\n"))
    expect(parseWindowsInspect(stdout)).toEqual({
      home: "C:\\Users\\tester",
      installed: ["codeagent", "deepseek", "codex"],
      missing: [{ id: "zcode", code: null }],
    })
  })

  it("marker 缺失、行数不符或非法行都判为解析失败", () => {
    expect(parseWindowsInspect("no marker")).toBeNull()
    expect(parseWindowsInspect(inspectOutput(["C:\\Users\\tester", "zcode:ok"].join("\r\n")))).toBeNull()
    expect(parseWindowsInspect(inspectOutput(["C:\\Users\\tester", "zcode:OK", "codeagent:ok", "deepseek:ok", "codex:ok"].join("\r\n")))).toBeNull()
  })

  it("home 不是 Windows 绝对路径时为 null，但已安装列表仍可读", () => {
    const stdout = inspectOutput(["/home/tester", "zcode:ok", "codeagent:ok", "deepseek:ok", "codex:ok"].join("\r\n"))
    expect(parseWindowsInspect(stdout)?.home).toBeNull()
  })
})

it("Windows 上分别上报 CLI、混合入口与适配器，不把入口当作桌面联动许可", () => {
  const parsed = parseWindowsInspect(inspectOutput(["C:\\Users\\tester", "zcode:ok:cli", "codeagent:ok",
    "deepseek:ok:mixed", "codex:ok:adapter"].join("\r\n")))
  expect(parsed?.runtimes).toEqual({
    zcode: { source: "cli", desktop: "off" }, deepseek: { source: "mixed", desktop: "off" },
    codex: { source: "adapter", desktop: "off" },
  })
})

describe("parseRuntimeFacts", () => {
  it("zcode：node + server 参数 + ZCODE_BIN", () => {
    const stdout = runtimeOutput([
      "file=C:\\Program Files\\nodejs\\node.exe",
      "arg=C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\zcode-acp-server\\dist\\cli.js",
      "arg=server",
      "zcodebin=C:\\Users\\tester\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs",
    ].join("\r\n"))
    expect(parseRuntimeFacts(stdout)).toEqual({
      runtime: {
        file: "C:\\Program Files\\nodejs\\node.exe",
        args: [
          "C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\zcode-acp-server\\dist\\cli.js",
          "server",
        ],
        zcodeBin: "C:\\Users\\tester\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs",
      },
    })
  })

  it("zcode：ZCODE_BIN 为空串表示显式清空", () => {
    const stdout = runtimeOutput(["file=C:\\nodejs\\node.exe", "arg=a.js", "arg=server", "zcodebin="].join("\r\n"))
    const parsed = parseRuntimeFacts(stdout)
    expect("runtime" in parsed! && parsed.runtime.zcodeBin).toBe("")
  })

  it("codeagent：安装目录与自签证书", () => {
    const stdout = runtimeOutput([
      "file=C:\\Program Files\\CodeAgentCLI\\bin\\codeagentcli.exe",
      "arg=--acp",
      "installdir=C:\\Program Files\\CodeAgentCLI",
      "certfile=C:\\Program Files\\CodeAgentCLI\\custom\\cert.pem",
    ].join("\r\n"))
    expect(parseRuntimeFacts(stdout)).toEqual({
      runtime: {
        file: "C:\\Program Files\\CodeAgentCLI\\bin\\codeagentcli.exe",
        args: ["--acp"],
        installDir: "C:\\Program Files\\CodeAgentCLI",
        certFile: "C:\\Program Files\\CodeAgentCLI\\custom\\cert.pem",
      },
    })
  })

  it("deepseek：Electron 标记", () => {
    const stdout = runtimeOutput([
      "file=C:\\Users\\tester\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe",
      "arg=C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@openma\\deepseek-harness-acp\\dist\\bin.js",
      "arg=--dsh-path",
      "arg=C:\\Users\\tester\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh",
      "electron=1",
    ].join("\r\n"))
    const parsed = parseRuntimeFacts(stdout)
    expect("runtime" in parsed! && parsed.runtime.electron).toBe(true)
  })

  it("找不到运行时返回缺失原因", () => {
    expect(parseRuntimeFacts(runtimeOutput("missing=package"))).toEqual({ missing: "package" })
    expect(parseRuntimeFacts(runtimeOutput("missing="))).toEqual({ missing: null })
  })

  it("marker 缺失或路径不是绝对路径都判失败", () => {
    expect(parseRuntimeFacts("no marker")).toBeNull()
    expect(parseRuntimeFacts(runtimeOutput("file=relative\\node.exe"))).toBeNull()
  })
})

describe("buildLaunch", () => {
  const shim = "C:\\daemon\\run\\electron-console-shim.cjs"

  it("zcode 设置 ZCODE_BIN", () => {
    const launch = buildLaunch({ file: "C:\\node.exe", args: ["a.js", "server"], zcodeBin: "C:\\zcode.cjs" }, shim)
    expect(launch).toEqual({ file: "C:\\node.exe", args: ["a.js", "server"], env: { ZCODE_BIN: "C:\\zcode.cjs" } })
  })

  it("codeagent 补证书并清空代理变量", () => {
    const launch = buildLaunch(
      { file: "C:\\cli.exe", args: ["--acp"], installDir: "C:\\CodeAgentCLI", certFile: "C:\\CodeAgentCLI\\custom\\cert.pem" },
      shim,
      () => true,
    )
    expect(launch.env).toEqual({
      CLI_INSTALL_DIR: "C:\\CodeAgentCLI",
      NODE_EXTRA_CA_CERTS: "C:\\CodeAgentCLI\\custom\\cert.pem",
      SSL_CERT_FILE: "C:\\CodeAgentCLI\\custom\\cert.pem",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
    })
  })

  it("codeagent 证书不存在时不设证书变量", () => {
    const launch = buildLaunch({ file: "C:\\cli.exe", args: ["--acp"], installDir: "C:\\CodeAgentCLI" }, shim, () => false)
    expect(launch.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
    expect(launch.env.CLI_INSTALL_DIR).toBe("C:\\CodeAgentCLI")
  })

  it("deepseek 用 ELECTRON_RUN_AS_NODE 并把 --require 放在最前", () => {
    const launch = buildLaunch({ file: "C:\\DeepSeek Harness.exe", args: ["bin.js", "--dsh-path", "dsh"], electron: true }, shim)
    expect(launch.args).toEqual(["--require", shim, "bin.js", "--dsh-path", "dsh"])
    expect(launch.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" })
  })
})

describe("isWindowsAbsolute", () => {
  it("接受盘符与 UNC，拒绝相对路径与非法字符", () => {
    expect(isWindowsAbsolute("C:\\Windows")).toBe(true)
    expect(isWindowsAbsolute("\\\\server\\share\\x")).toBe(true)
    expect(isWindowsAbsolute("C:/Windows")).toBe(true)
    expect(isWindowsAbsolute("\\Windows")).toBe(false)
    expect(isWindowsAbsolute("C:\\bad|name")).toBe(false)
    expect(isWindowsAbsolute("")).toBe(false)
  })
})

describe("tailOf", () => {
  it("只保留末尾若干字符", () => {
    expect(tailOf("0123456789", 4)).toBe("6789")
    expect(tailOf("abc", 10)).toBe("abc")
  })
})

/** 只实现 `createSpawnRunner` 用到的那几项：两个输出流、kill 与事件。 */
class FakeChild extends EventEmitter {
  readonly pid = 4242
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly signals: string[] = []
  kill(signal?: string): boolean {
    this.signals.push(signal ?? "SIGTERM")
    return true
  }
}

interface SpawnCall {
  file: string
  args: string[]
  options: SpawnOptions
}

function fakeSpawnRunner(platform: NodeJS.Platform): { calls: SpawnCall[]; children: FakeChild[]; runner: ReturnType<typeof createSpawnRunner> } {
  const calls: SpawnCall[] = []
  const children: FakeChild[] = []
  const runner = createSpawnRunner({
    platform,
    createProcess: (file, args, options) => {
      const child = new FakeChild()
      calls.push({ file, args, options })
      children.push(child)
      return child as unknown as ChildProcess
    },
  })
  return { calls, children, runner }
}

describe("createSpawnRunner", () => {
  it("安装超时留 30 秒余量给平台侧 10 分钟的上限", () => {
    expect(INSTALL_TIMEOUT_MS).toBe(570_000)
  })

  it("超时时用 taskkill 结束整棵进程树，再兜底结束 PowerShell", async () => {
    const { calls, children, runner } = fakeSpawnRunner("win32")
    const result = await runner({ file: "powershell.exe", args: ["-NoProfile"], env: {}, timeoutMs: 20, maxBytes: 1024 })
    expect(result.timedOut).toBe(true)
    expect(result.code).toBeNull()
    // 第一个是真正的命令，第二个必须是结束整棵树的 taskkill：只杀 PowerShell 会留下 npm 继续跑。
    expect(calls.map((call) => call.file)).toEqual(["powershell.exe", "taskkill"])
    expect(calls[1]?.args).toEqual(["/PID", "4242", "/T", "/F"])
    expect(calls[1]?.options.shell).toBe(false)
    // taskkill 结束前不能先杀 PowerShell，否则 /T 找不到 npm 这棵子树。
    expect(children[0]?.signals).toEqual([])
    children[1]?.emit("close", 0)
    expect(children[0]?.signals).toEqual(["SIGKILL"])
  })

  it("taskkill 无法启动时只结束直接子进程", async () => {
    const calls: SpawnCall[] = []
    const shell = new FakeChild()
    const runner = createSpawnRunner({
      platform: "win32",
      createProcess: (file, args, options) => {
        calls.push({ file, args, options })
        if (file === "taskkill") throw new Error("ENOENT")
        return shell as unknown as ChildProcess
      },
    })
    const result = await runner({ file: "powershell.exe", args: [], env: {}, timeoutMs: 20, maxBytes: 1024 })
    expect(result.timedOut).toBe(true)
    expect(calls.map((call) => call.file)).toEqual(["powershell.exe", "taskkill"])
    expect(shell.signals).toEqual(["SIGKILL"])
  })

  it("非 Windows 平台只结束直接子进程", async () => {
    const { calls, children, runner } = fakeSpawnRunner("linux")
    const result = await runner({ file: "powershell", args: [], env: {}, timeoutMs: 20, maxBytes: 1024 })
    expect(result.timedOut).toBe(true)
    expect(calls.map((call) => call.file)).toEqual(["powershell"])
    expect(children[0]?.signals).toEqual(["SIGKILL"])
  })

  it("输出超限时同样结束整棵进程树", async () => {
    const { calls, children, runner } = fakeSpawnRunner("win32")
    const running = runner({ file: "powershell.exe", args: [], env: {}, timeoutMs: 5000, maxBytes: 8 })
    children[0]?.stdout.emit("data", Buffer.from("0123456789abcdef"))
    const result = await running
    expect(result.overflowed).toBe(true)
    expect(calls.map((call) => call.file)).toEqual(["powershell.exe", "taskkill"])
    children[1]?.emit("close", 0)
    expect(children[0]?.signals).toEqual(["SIGKILL"])
  })
})

describe("Windows Codex", () => {
  it("32 个并发冷启动合并定位，失败不缓存，成功后每个会话独立", async () => {
    const node = String.raw`C:\Program Files\nodejs\node.exe`
    const entry = String.raw`C:\npm\node_modules\@agentclientprotocol\codex-acp\dist\index.js`
    let calls = 0
    const launch = createRuntimeLauncher({
      platform: "win32", log: silentLogger, home: "unused",
      runner: async request => {
        const source = request.env.SMBOT_ACP_GZIP
          ? gunzipSync(Buffer.from(request.env.SMBOT_ACP_GZIP, "base64")).toString()
          : Buffer.from(request.args.at(-1)!, "base64").toString("utf16le")
        expect(source).toContain(String.raw`@agentclientprotocol\codex-acp\dist\index.js`)
        const stdout = runtimeOutput(++calls === 1 ? "missing=package" : "file=" + node + "\narg=" + entry)
        return { code: 0, stdout, stderrBytes: 0, timedOut: false, overflowed: false }
      },
    })
    const burst = () => Array.from({ length: 32 }, () => launch("codex"))
    expect((await Promise.allSettled(burst())).every(item => item.status === "rejected")).toBe(true)
    expect(calls).toBe(1)
    const launches = await Promise.all(burst())
    expect(calls).toBe(2)
    expect(launches[0]).toEqual({ file: node, args: [entry], env: {} })
    expect(launches[1]?.args).not.toBe(launches[0]?.args)
    await launch("codex")
    expect(calls).toBe(3)
  })
})
