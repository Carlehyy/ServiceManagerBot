/**
 * Daemon 连接全链路：配对、鉴权头、hello/welcome、RPC、流、断线重连。
 * 平台侧是 `tests/helpers/fake-platform.ts` 的回环服务，流用 `tests/fixtures/fake-acp.mjs`，
 * 不连任何真实平台，也不写真实用户数据。
 */
import "./fixtures/private-env.js"
import { randomUUID } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { fileURLToPath } from "node:url"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DAEMON_PROTOCOL_VERSION } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { DaemonClient, type DaemonClientOptions, type StopReason } from "../src/client.js"
import { createMemoryLogger, silentLogger, type Logger } from "../src/log.js"
import type { CommandRunner } from "../src/rpc.js"
import type { StreamLauncher } from "../src/streams.js"
import type { UpdateManager } from "../src/update.js"
import { DAEMON_VERSION } from "../src/version.js"
import { parseServerAddress, publicKeyFingerprint } from "../src/transport.js"
import {
  isProcessAlive,
  startFakePlatform,
  startSwappingPlatform,
  TLS_CERT_PATH,
  TLS_IMPOSTOR_CERT_PATH,
  TLS_IMPOSTOR_KEY_PATH,
  TLS_KEY_PATH,
  waitForCondition,
  type FakePlatform,
} from "./helpers/fake-platform.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))
const CWD = os.tmpdir()
const INSPECT_MARK = "__SMBOT_ACP_ENV__"


const clients: DaemonClient[] = []
const platforms: FakePlatform[] = []
/** `listDirs` 用例的临时工作目录。 */
const dirs: string[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.stop("stopped")
  for (const platform of platforms.splice(0)) await platform.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-client-dirs-"))
  dirs.push(dir)
  return dir
}

/** 假启动器：直接跑 node + 假 ACP 脚本。 */
const launcher: StreamLauncher = async () => ({ file: process.execPath, args: [FIXTURE], env: {} })

/** 从 `-EncodedCommand` 里还原脚本（长脚本走 gzip 引导，需要先解压）。 */
function decodeScript(request: { args: string[]; env: NodeJS.Dict<string> }): string {
  const encoded = request.args[request.args.length - 1] ?? ""
  const text = Buffer.from(encoded, "base64").toString("utf16le")
  if (!text.includes("SMBOT_ACP_GZIP")) return text
  const payload = request.env.SMBOT_ACP_GZIP ?? ""
  return gunzipSync(Buffer.from(payload, "base64")).toString("utf8")
}

function fakeRunner(handler: (script: string) => { code?: number; stdout: string }): CommandRunner {
  return async (request) => {
    const script = decodeScript(request)
    const result = handler(script)
    return { code: result.code ?? 0, stdout: result.stdout, stderrBytes: 0, timedOut: false, overflowed: false }
  }
}

interface Context {
  platform: FakePlatform
  client: DaemonClient
  reason: () => StopReason | undefined
  run: () => Promise<StopReason>
}

function createClient(
  platform: FakePlatform,
  options: {
    authorization?: string
    pin?: string
    singleShot?: boolean
    platform?: NodeJS.Platform
    runner?: CommandRunner
    launch?: StreamLauncher
    turns?: DaemonClientOptions["turns"]
    maxStreams?: number
    resources?: DaemonClientOptions["resources"]
    loadLimit?: () => Promise<number>
    onPaired?: (frame: { nodeId: string; token: string; generation: number; protocol: number }) => void
    log?: Logger
    createUpdateManager?: DaemonClientOptions["createUpdateManager"]
  } = {},
): Context {
  let settled: StopReason | undefined
  const client = new DaemonClient({
    endpoint: parseServerAddress(platform.url),
    platform: options.platform ?? "win32",
    authorization: options.authorization ?? "Bearer test-token",
    pin: options.pin ?? "0".repeat(64),
    version: DAEMON_VERSION,
    computerName: "TEST-PC",
    log: options.log ?? silentLogger,
    runner: options.runner ?? fakeRunner(() => ({ stdout: "" })),
    launch: options.launch ?? launcher,
    turns: options.turns,
    maxStreams: options.maxStreams,
    resources: options.resources,
    loadLimit: options.loadLimit,
    singleShot: options.singleShot ?? false,
    reconnect: { initialDelayMs: 5, maxDelayMs: 20, jitter: 0 },
    ...(options.onPaired === undefined ? {} : { onPaired: options.onPaired }),
    ...(options.createUpdateManager === undefined ? {} : { createUpdateManager: options.createUpdateManager }),
  })
  clients.push(client)
  const run = async (): Promise<StopReason> => {
    settled = await client.run()
    return settled
  }
  return { platform, client, reason: () => settled, run }
}

async function setup(options: Parameters<typeof createClient>[1] = {}): Promise<Context> {
  const platform = await startFakePlatform()
  platforms.push(platform)
  return createClient(platform, options)
}

/** 平台侧走完 hello/welcome。 */
async function handshake(context: Context, expectedAuthorization = "Bearer test-token") {
  const peer = await context.platform.nextPeer()
  const hello = await peer.waitFor("hello")
  expect(hello).toMatchObject({ t: "hello", protocol: DAEMON_PROTOCOL_VERSION, daemonVersion: DAEMON_VERSION, computerName: "TEST-PC" })
  expect(String(peer.headers.authorization)).toBe(expectedAuthorization)
  peer.send({
    t: "welcome",
    protocol: DAEMON_PROTOCOL_VERSION,
    nodeId: "node-1",
    generation: 1,
    serverTime: Date.now(),
    updateKey: "",
    release: null,
    ...(hello.turns ? { turns: true } : {}),
  })
  await waitForCondition(() => context.client.isOnline)
  return peer
}

describe("DaemonClient", () => {
  it("配对：先收 paired 落盘令牌，再发 hello 收 welcome 后退出", async () => {
    let pairedFrame: Record<string, unknown> | null = null
    const context = await setup({
      authorization: "Pair ABCDEF-GHJKLM",
      singleShot: true,
      onPaired: (frame) => {
        pairedFrame = frame as unknown as Record<string, unknown>
      },
    })
    const running = context.run()
    const peer = await context.platform.nextPeer()
    await peer.waitFor("hello")
    expect(String(peer.headers.authorization)).toBe("Pair ABCDEF-GHJKLM")
    peer.send({ t: "paired", nodeId: "node-1", token: "secret-token", generation: 3, protocol: DAEMON_PROTOCOL_VERSION })
    await waitForCondition(() => pairedFrame !== null)
    expect(pairedFrame).toMatchObject({ nodeId: "node-1", token: "secret-token", generation: 3 })
    peer.send({
      t: "welcome",
      protocol: DAEMON_PROTOCOL_VERSION,
      nodeId: "node-1",
      generation: 3,
      serverTime: Date.now(),
      updateKey: "",
      release: null,
    })
    expect(await running).toBe("stopped")
  })

  it("常驻连接用 Bearer 令牌并通过 hello/welcome 上线", async () => {
    const context = await setup()
    const running = context.run()
    await handshake(context)
    expect(context.client.isOnline).toBe(true)
    context.client.stop("stopped")
    expect(await running).toBe("stopped")
  })

  it("加密平台：只凭安装命令里的公钥指纹探测并连上，不需要任何持久化证书", async () => {
    const platform = await startFakePlatform({ tls: true })
    platforms.push(platform)
    const context = createClient(platform, { pin: publicKeyFingerprint(readFileSync(TLS_CERT_PATH, "utf8")) })
    const running = context.run()
    await handshake(context)
    expect(context.client.isOnline).toBe(true)
    context.client.stop("stopped")
    expect(await running).toBe("stopped")
  })

  it("加密平台：探测通过后数据连接换证书，最终按公钥不符中止且不发令牌", async () => {
    // 探测（第 1 条连接）看到的是真证书，数据连接（第 2 条）看到的是另一把密钥签发的证书。
    const platform = await startSwappingPlatform(
      { key: readFileSync(TLS_KEY_PATH, "utf8"), cert: readFileSync(TLS_CERT_PATH, "utf8") },
      { key: readFileSync(TLS_IMPOSTOR_KEY_PATH, "utf8"), cert: readFileSync(TLS_IMPOSTOR_CERT_PATH, "utf8") },
    )
    try {
      const client = new DaemonClient({
        endpoint: parseServerAddress(platform.url),
        authorization: "Bearer test-token",
        pin: publicKeyFingerprint(readFileSync(TLS_CERT_PATH, "utf8")),
        version: DAEMON_VERSION,
        computerName: "TEST-PC",
        log: silentLogger,
        runner: fakeRunner(() => ({ stdout: "" })),
        launch: launcher,
        reconnect: { initialDelayMs: 5, maxDelayMs: 20, jitter: 0 },
      })
      clients.push(client)
      expect(await client.run()).toBe("fatal")
      expect(client.failure).toContain("平台公钥与安装命令里的 --pin 不一致")
      // 冒充者从没收到升级请求：节点令牌一条都没有发出去。
      expect(platform.dataUpgradeHeaders).toHaveLength(0)
      expect(platform.probeUpgradeHeaders).toHaveLength(0)
    } finally {
      await platform.close()
    }
  })

  it("协议版本不一致时回 protocol_mismatch 并停止重连", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await context.platform.nextPeer()
    await peer.waitFor("hello")
    peer.send({
      t: "welcome",
      protocol: 99,
      nodeId: "node-1",
      generation: 1,
      serverTime: Date.now(),
      updateKey: "",
      release: null,
    })
    expect(await running).toBe("protocol_mismatch")
    expect(context.client.failure).toContain("协议版本不兼容")
  })

  it("UNAUTHORIZED 关闭码不再重连，并给出中文指引", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await context.platform.nextPeer()
    await peer.waitFor("hello")
    peer.closeWith(4000, "unauthorized")
    expect(await running).toBe("unauthorized")
    expect(context.client.failure).toContain("重新执行 install")
  })

  it("REPLACED 关闭码直接退出", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await context.platform.nextPeer()
    await peer.waitFor("hello")
    peer.closeWith(4002, "replaced")
    expect(await running).toBe("replaced")
  })

  it("服务器停机后按注入的短退避重连", async () => {
    const context = await setup()
    const running = context.run()
    const first = await context.platform.nextPeer()
    await first.waitFor("hello")
    first.closeWith(4003, "shutdown")
    const second = await context.platform.nextPeer(5000)
    const hello = await second.waitFor("hello")
    expect(hello.t).toBe("hello")
    context.client.stop("stopped")
    expect(await running).toBe("stopped")
  })

  it("rpc inspect 把假输出解析成协议里的原始事实", async () => {
    const context = await setup({
      runner: fakeRunner((script) => {
        if (!script.includes(INSPECT_MARK)) return { stdout: "" }
        return {
          stdout: [
            INSPECT_MARK,
            "C:\\Users\\tester",
            "zcode:ok",
            "codeagent:missing:app",
            "deepseek:ok",
            "codex:ok",
            INSPECT_MARK,
          ].join("\r\n"),
        }
      }),
    })
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "rpc", id: "r1", method: "inspect", params: {} })
    const reply = await peer.waitFor("rpc.result")
    expect(reply).toMatchObject({
      t: "rpc.result",
      id: "r1",
      ok: true,
      result: {
        home: "C:\\Users\\tester",
        installed: ["zcode", "deepseek", "codex"],
        missing: [{ id: "codeagent", code: "app" }],
      },
    })
    peer.send({ t: "rpc", id: "r1", method: "inspect", params: {} })
    expect(await peer.waitFor("rpc.result")).toMatchObject({ id: "r1", ok: false })
    context.client.stop("stopped")
    await running
  })

  it("inspect 输出里没有固定 marker 时回失败", async () => {
    const context = await setup({ runner: fakeRunner(() => ({ stdout: "garbage" })) })
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "rpc", id: "r2", method: "inspect", params: {} })
    expect(await peer.waitFor("rpc.result")).toMatchObject({ t: "rpc.result", id: "r2", ok: false })
    context.client.stop("stopped")
    await running
  })

  it("install 只允许有 npm 包的预设", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "rpc", id: "r3", method: "install", params: { preset: "zcode" } })
    expect(await peer.waitFor("rpc.result")).toMatchObject({
      t: "rpc.result",
      id: "r3",
      ok: false,
      error: { code: "daemon_task_not_allowed" },
    })
    context.client.stop("stopped")
    await running
  })

  it("未知方法回 daemon_not_supported", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "rpc", id: "r4", method: "shell", params: {} })
    expect(await peer.waitFor("rpc.result")).toMatchObject({ ok: false, error: { code: "daemon_not_supported" } })
    context.client.stop("stopped")
    await running
  })

  it("rpc listDirs 列出工作目录的下一级文件夹", async () => {
    const root = makeDir()
    mkdirSync(path.join(root, "docs", "nested"), { recursive: true })
    mkdirSync(path.join(root, "src"))
    const context = await setup({ platform: process.platform })
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "rpc", id: "r6", method: "listDirs", params: { path: root } })
    const reply = await peer.waitFor("rpc.result")
    expect(reply).toMatchObject({
      t: "rpc.result",
      id: "r6",
      ok: true,
      result: { path: root, home: null, total: 2, nextOffset: null },
    })
    const result = reply.result as { entries: { name: string; path: string }[] }
    expect(result.entries).toEqual([
      { name: "docs", path: path.join(root, "docs") },
      { name: "src", path: path.join(root, "src") },
    ])
    context.client.stop("stopped")
    await running
  })

  it("rpc listDirs 路径非法回 daemon_invalid_path", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "rpc", id: "r7", method: "listDirs", params: { path: "C:\\a\\..\\b" } })
    expect(await peer.waitFor("rpc.result")).toMatchObject({
      t: "rpc.result",
      id: "r7",
      ok: false,
      error: { code: "daemon_invalid_path" },
    })
    context.client.stop("stopped")
    await running
  })

  it("stream：启动后回 spawned，stdout 按行转发，退出上报 code", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    // 平台紧接着 stream.open 就送 stdin，Daemon 必须缓存后回放。
    peer.send({ t: "stream.open", streamId: "s1", preset: "zcode", cwd: CWD })
    peer.send({ t: "stream.stdin", streamId: "s1", data: "hello\n" })
    peer.send({ t: "stream.stdin.end", streamId: "s1" })
    expect(await peer.waitFor("stream.spawned")).toMatchObject({ t: "stream.spawned", streamId: "s1" })
    expect(await peer.waitFor("stream.stdout")).toEqual({ t: "stream.stdout", streamId: "s1", data: "echo:hello" })
    expect(await peer.waitFor("stream.exit")).toMatchObject({ t: "stream.exit", streamId: "s1", code: 0 })
    context.client.stop("stopped")
    await running
  })

  it("stream.open 参数非法时回 stream.failed invalid_params", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "stream.open", streamId: "s2", preset: "unknown", cwd: CWD })
    expect(await peer.waitFor("stream.failed")).toMatchObject({
      t: "stream.failed",
      streamId: "s2",
      error: { code: "invalid_params" },
    })
    context.client.stop("stopped")
    await running
  })

  it("突发打开 32 条流只给本机允许的任务创建进程，负载升高时保留正在使用的流", async () => {
    let limit = 2, launches = 0
    const context = await setup({ maxStreams: 3, loadLimit: async () => limit,
      launch: async preset => { launches++; return launcher(preset) } })
    const running = context.run()
    const peer = await handshake(context)
    const open = (id: number) => peer.send({ t: "stream.open", streamId: "load-" + id, preset: "zcode", cwd: CWD })
    for (let i = 0; i < 32; i++) open(i)
    await peer.waitForWhere(f => f.t === "stream.spawned" && f.streamId === "load-1")
    for (let i = 2; i < 32; i++)
      expect(await peer.waitForWhere(f => f.t === "stream.failed" && f.streamId === "load-" + i))
        .toMatchObject({ error: { code: "too_many_streams" } })
    expect(launches).toBe(2)
    limit = 0
    open(32)
    expect(await peer.waitFor("stream.failed")).toMatchObject({ error: { code: "too_many_streams" } })
    peer.send({ t: "stream.stdin", streamId: "load-0", data: "live\n" })
    expect(await peer.waitFor("stream.stdout")).toMatchObject({ data: "echo:live" })
    limit = 3
    open(33)
    await peer.waitForWhere(f => f.t === "stream.spawned" && f.streamId === "load-33")
    expect(launches).toBe(3)
    context.client.stop("stopped")
    await running
  })

  it("连接断开时结束所有子进程树", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "stream.open", streamId: "s3", preset: "zcode", cwd: CWD })
    await peer.waitFor("stream.spawned")
    peer.send({ t: "stream.stdin", streamId: "s3", data: "child\n" })
    const childLine = await peer.waitForWhere((frame) => frame.t === "stream.stdout" && String(frame.data).startsWith("child:"))
    const grandchild = Number(String(childLine.data).slice("child:".length))
    expect(isProcessAlive(grandchild)).toBe(true)
    peer.closeWith(4003, "shutdown")
    await waitForCondition(() => !isProcessAlive(grandchild), 8000)
    expect(isProcessAlive(grandchild)).toBe(false)
    context.client.stop("stopped")
    await running
  })

  it("未知帧类型只记日志，不断开连接", async () => {
    const context = await setup()
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "future.frame", payload: 1 })
    peer.send({ t: "rpc", id: "r5", method: "nope", params: {} })
    expect(await peer.waitFor("rpc.result")).toMatchObject({ id: "r5", ok: false })
    expect(context.client.isOnline).toBe(true)
    context.client.stop("stopped")
    await running
  })

  it("帧处理抛出未预期异常时记日志并重连，不带走进程", async () => {
    const log = createMemoryLogger()
    const platform = await startFakePlatform()
    platforms.push(platform)
    // 升级管理器注入成会抛错的对象：模拟某个帧处理路径出现未预期异常。
    const brokenUpdate = {
      setUpdateKey: () => {},
      handleOffer: () => {
        throw new Error("boom")
      },
      handleChunk: () => {},
      handleDone: async () => {},
      handleAbort: () => {},
      handleReplaced: () => null,
      pendingRollback: () => null,
      acknowledgeRollback: () => {},
      dispose: () => {},
    } as unknown as UpdateManager
    const context = createClient(platform, { log, createUpdateManager: () => brokenUpdate })
    const running = context.run()
    const first = await handshake(context)
    first.send({ t: "update.offer", version: "9.9.9", size: 1, sha256: "a".repeat(64), signature: "00", chunkSize: 1 })
    // 断开的是当前连接，既有退避逻辑会重连：等到下一条连接完成握手即可。
    const second = await context.platform.nextPeer(5000)
    expect((await second.waitFor("hello")).t).toBe("hello")
    expect(log.lines.some((line) => line.includes("处理帧出错") && line.includes("update.offer"))).toBe(true)
    context.client.stop("stopped")
    expect(await running).toBe("stopped")
  })
})

describe("DaemonClient 运行时定位失败", () => {
  it("找不到运行时时回 spawn_failed", async () => {
    const context = await setup({
      launch: async () => {
        throw new Error("未找到运行 zcode 所需的组件")
      },
    })
    const running = context.run()
    const peer = await handshake(context)
    peer.send({ t: "stream.open", streamId: "s9", preset: "zcode", cwd: CWD })
    const failed = await peer.waitFor("stream.failed")
    expect(failed).toMatchObject({ t: "stream.failed", streamId: "s9", error: { code: "spawn_failed" } })
    expect(String((failed.error as Record<string, unknown>).message)).toContain("zcode")
    context.client.stop("stopped")
    await running
  })
})

it.each([[1, true], [3, true], [1, false], [3, false]] as const)("Mac 上限 %i，Codex 探测标记 %s 时不阻断随后到达的原生任务，且两个进程不重叠", async (maxStreams, probe) => {
  const cwd = makeDir()
  let probePid = 0
  let overlap = false
  let starts = 0
  const context = await setup({
    turns: { home: makeDir(), nodeId: "node-1" }, maxStreams, loadLimit: async () => 1,
    launch: async preset => {
      if (++starts === 1) return launcher(preset)
      overlap = isProcessAlive(probePid)
      return { file: process.execPath, args: ["-e", `
        require("readline").createInterface({input:process.stdin}).on("line", line => {
          const {id,method,params} = JSON.parse(line)
          if (id == null) return
          const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}))
          if (method==="session/prompt") send({method:"session/update",params:{sessionId:params.sessionId,
            update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}})
          send({id,result:method==="initialize"?{protocolVersion:1,agentCapabilities:{loadSession:true}}:
            method==="session/new"?{sessionId:"fresh"}:{stopReason:"end_turn"}})
        })`], env: {} }
    },
  })
  const running = context.run()
  const peer = await handshake(context)
  peer.send({ t: "stream.open", streamId: "catalog", probe, cwd, preset: "codex" })
  probePid = Number((await peer.waitFor("stream.spawned")).pid)
  const id = randomUUID()
  peer.send({ t: "turn.start", id, scope: "a".repeat(64), deadline: Date.now()+30000, cwd,
    preset:"codex", text:"hello", history:"", required:false })
  await new Promise(resolve => setTimeout(resolve, 120))
  peer.send({ t: "stream.stdin.end", streamId: "catalog" })
  const result = await peer.waitForWhere(f => f.id === id && f.status !== "running")
  expect(result).toMatchObject({status:"complete",text:"ok"})
  expect(overlap).toBe(false)
  expect(starts).toBe(2)
  context.client.stop("stopped")
  await running
})

it.each([1, 3])("原生任务按到达顺序共享动态名额，静态上限 %i；排队不拉起进程或重发", async maxStreams => {
  const cwd = makeDir()
  const starts: string[] = []
  let limit = 0
  const context = await setup({
    turns: { home: makeDir(), nodeId: "node-1" }, maxStreams, loadLimit: async () => limit,
    launch: async preset => {
      starts.push(preset)
      return { file: process.execPath, args: ["-e", `
        require("readline").createInterface({input:process.stdin}).on("line", line => {
          const {id,method,params} = JSON.parse(line)
          if (id == null) return
          const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}))
          if (method==="session/new" && process.argv[1]==="zcode") {
            require("fs").writeFileSync(process.env.ZCODE_HOME+"/v2/acp-lazy-sessions.json",
              JSON.stringify({zcode:{cwd:params.cwd,zcodeSid:"fake-backend"}}))
          }
          if (method==="session/prompt") {
            require("fs").appendFileSync("prompts",params.sessionId+"\\n")
            send({method:"session/update",params:{sessionId:params.sessionId,
              update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}})
            return setTimeout(()=>send({id,result:{stopReason:"end_turn"}}),320)
          }
          send({id,result:method==="initialize"?{protocolVersion:1,agentCapabilities:{loadSession:true}}:
            method==="session/new"?{sessionId:process.argv[1]}:{}})
        })`, preset], env: {} }
    },
  })
  const running = context.run()
  const peer = await handshake(context)
  const tasks = ["codex", "deepseek", "zcode", "codex", "codex"].map((preset, i) => ({
    t: "turn.start", id: randomUUID(), scope: String(i).repeat(64), deadline: Date.now() + (i === 4 ? 800 : 25000),
    cwd, preset, text: "hello", history: "", required: false,
  }))
  for (const task of tasks) peer.send(task)
  for (const task of tasks) {
    const state = await peer.waitForWhere(f => f.id === task.id)
    expect(state).toMatchObject({ status: "running", queued: true, text: "" })
    peer.send({ t: "turn.sync", id: task.id, scope: task.scope, seq: state.seq })
  }
  peer.send(tasks[0]!)
  peer.send({ t: "turn.cancel", id: tasks[3]!.id, scope: tasks[3]!.scope })
  expect(await peer.waitForWhere(f => f.id === tasks[4]!.id && f.status !== "running")).toMatchObject({
    status: "interrupted", error: "queue_timeout",
  })
  expect(starts).toEqual([])
  limit = 1
  for (const [i, task] of tasks.slice(0, 3).entries()) {
    const result = await peer.waitForWhere(f => f.id === task.id && f.status !== "running", 9000)
    expect(result).toMatchObject({ status: "complete", text: "ok" })
    expect(starts).toEqual(tasks.slice(0, i+1).map(t => t.preset))
  }
  expect(readFileSync(path.join(cwd, "prompts"), "utf8").trim().split("\n")).toEqual(starts)
  context.client.stop("stopped")
  await running
}, 18000)

it("队列有界，恢复两个名额能并行启动两条，后来的探测不能插队", async () => {
  let limit = 0, starts = 0
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const context = await setup({
    turns: { home: makeDir(), nodeId: "node-1" }, maxStreams: 3, loadLimit: async () => limit,
    launch: async () => { starts++; await held; throw Error("test finished") },
  })
  const running = context.run()
  const peer = await handshake(context)
  const cwd = makeDir()
  try {
    const tasks = Array.from({ length: 33 }, (_, i) => ({
      t: "turn.start", id: randomUUID(), scope: i.toString(16).padStart(64, "0"), deadline: Date.now()+30000,
      cwd, preset: "codex", text: "test", history: "", required: false,
    }))
    for (const t of tasks) peer.send(t)
    for (const t of tasks.slice(0, 32)) {
      const state = await peer.waitForWhere(f => f.id === t.id)
      expect(state.queued).toBe(true)
      peer.send({ t: "turn.sync", id: t.id, scope: t.scope, seq: state.seq })
    }
    expect(await peer.waitForWhere(f => f.id === tasks[32]!.id)).toMatchObject({ error: "acp_host_busy" })
    limit = 2
    await waitForCondition(() => starts >= 2)
    peer.send({ t: "stream.open", streamId: "late", probe: true, cwd, preset: "deepseek" })
    expect(await peer.waitFor("stream.failed")).toMatchObject({ error: { code: "too_many_streams" } })
    expect(starts).toBe(2)
  } finally {
    context.client.stop("stopped")
    release()
    await running
  }
})

it("断线后排队任务必须等当前连接核对原快照，同会话冲突、旧确认与撤销都不启动", async () => {
  let limit = 0, starts = 0
  const context = await setup({
    turns: { home: makeDir(), nodeId: "node-1" }, maxStreams: 1, loadLimit: async () => limit,
    launch: async preset => { starts++; return launcher(preset) },
  })
  const running = context.run()
  const first = await handshake(context)
  const task = { t: "turn.start", id: randomUUID(), scope: "a".repeat(64), deadline: Date.now()+30000,
    cwd: makeDir(), preset: "codex", text: "never run", history: "", required: false }
  first.send(task)
  const state = await first.waitFor("turn.state")
  expect(state.queued).toBe(true)
  const sync = { t: "turn.sync", id: task.id, scope: task.scope, seq: state.seq }
  first.send(sync)
  const conflict = { ...task, id: randomUUID() }
  first.send(conflict)
  expect(await first.waitForWhere(f => f.id === conflict.id)).toMatchObject({ error: "acp_host_busy" })
  first.closeWith(1001, "reconnect")
  const next = await handshake(context)
  expect(await next.waitFor("turn.state")).toMatchObject({ queued: true, id: task.id })
  limit = 1
  next.send({ ...sync, scope: "b".repeat(64) })
  next.send({ ...sync, seq: 0 })
  await new Promise(resolve => setTimeout(resolve, 850))
  next.send({ t: "turn.cancel", id: task.id, scope: task.scope })
  next.send(sync)
  expect(await next.waitForWhere(f => f.status === "missing")).toMatchObject({ id: task.id })
  expect(starts).toBe(0)
  context.client.stop("stopped")
  await running
})

it("单名额旧式 ACP 流也让探测先退出，若等待时整机过载则不启动新进程", async () => {
  let limit = 1, calls = 0, launches = 0
  const context = await setup({
    maxStreams: 1, loadLimit: async () => { calls++; return limit },
    launch: async preset => { launches++; return launcher(preset) },
  })
  const running = context.run()
  const peer = await handshake(context)
  const open = (streamId: string, probe = false) =>
    peer.send({ t: "stream.open", streamId, preset: "codex", cwd: CWD, probe })
  open("catalog", true)
  await peer.waitFor("stream.spawned")
  open("priority")
  await waitForCondition(() => calls > 1, 1500)
  limit = 0
  peer.send({ t: "stream.stdin.end", streamId: "catalog" })
  await peer.waitFor("stream.exit")
  expect(await peer.waitFor("stream.failed")).toMatchObject({ streamId: "priority", error: { code: "too_many_streams" } })
  expect(calls).toBe(3)
  expect(launches).toBe(1)
  context.client.stop("stopped")
  await running
})

it("指令按连接、时限和序号准入；执行中重放不会抢先报错，重启后也不会重复执行", async () => {
  const home = makeDir()
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const id = randomUUID()
  const connect = async () => {
    const context = await setup({ turns: { home, nodeId: "node-1" },
      resources: () => ({pressure:"disk",effectiveSlots:0}),
      runner: async () => { calls++; await gate; throw new Error("private") } })
    const running = context.run()
    const peer = await context.platform.nextPeer()
    expect(await peer.waitFor("hello")).toMatchObject({ controlV1: true })
    const session = randomUUID()
    const issuedAt = Date.now() + 86_400_000
    peer.send({ t: "welcome", protocol: DAEMON_PROTOCOL_VERSION, generation: 1, nodeId: "node-1",
      updateKey: "", serverTime: issuedAt, turns: true, telemetry: true, controlV1: session })
    const data=await peer.waitFor("telemetry")
    expect(data).toMatchObject({ session, seq: 1, running: 0, queued: 0 })
    expect(data).not.toHaveProperty("health")
    const command = { session, seq: 1, issuedAt, expiresAt: issuedAt + 5000 }
    return { peer, context, running, command }
  }
  const { peer, context, running, command } = await connect()
  const frame = { t: "rpc", id, method: "inspect", params: {}, command }
  for (const invalid of [null, { ...command, session: randomUUID() }, { ...command, seq: 1.5 },
    { ...command, expiresAt: command.issuedAt - 1 }, { ...command, expiresAt: command.issuedAt + 900000 }])
    peer.send({ ...frame, id: randomUUID(), command: invalid })
  peer.send(frame)
  peer.send(frame)
  expect(await peer.waitFor("rpc.accepted")).toMatchObject({ id, receipt: { session: command.session, seq: 1 } })
  await waitForCondition(() => calls > 0)
  peer.send({ ...frame, id: randomUUID(), command: { ...command, seq: 2 } })
  expect(await peer.waitFor("rpc.result")).toMatchObject({ ok: false, error: { code: "daemon_host_busy" } })
  release()
  expect(await peer.waitFor("rpc.result")).toMatchObject({ id, ok: false, receipt: { seq: 1 } })
  context.client.stop("stopped")
  await running
  const second = await connect()
  second.peer.send(frame)
  second.peer.send({ ...frame, command: second.command })
  expect(await second.peer.waitFor("rpc.result")).toMatchObject({ id, ok: false, error: { code: "daemon_task_not_allowed" } })
  expect(calls).toBe(1)
})

it("V2 在万次重复投递和超额并发下保持采样可用，恶意查询不产生回执", { timeout: 15000 }, async () => {
  const home = makeDir()
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const context = await setup({ turns: { home, nodeId: "node-1" }, resources:()=>({pressure:"disk",effectiveSlots:0}), runner: async () => {
    calls++
    await gate
    return { code: 0, stdout: "private", timedOut: false, stderrBytes: 0, overflowed: false }
  } })
  const running = context.run()
  const peer = await context.platform.nextPeer()
  expect(await peer.waitFor("hello")).toMatchObject({ controlV2: true,healthV1:true })
  const session = randomUUID(), issuedAt = Date.now(), generation = 3
  peer.send({ t: "welcome", protocol: DAEMON_PROTOCOL_VERSION, generation, nodeId: "node-1", updateKey: "",
    serverTime: issuedAt, turns: true, telemetry: true, controlV1: session, controlV2: true,healthV1:true })
  expect(await peer.waitFor("telemetry")).toMatchObject({health:{effectiveSlots:0,pressure:"disk",open:0}})
  const command = { session, generation, seq: 1, issuedAt, expiresAt: issuedAt + 30000 }
  const id = randomUUID()
  const frame = { t: "rpc", id, method: "install", params: { preset: "deepseek" }, command }
  const query = { t: "rpc.query", session, generation, queryId: randomUUID(), ids: [id] }
  try {
    peer.send(frame)
    await peer.waitFor("rpc.accepted")
    for (let i = 0; i < 10000; i++) peer.send(frame)
    for (const invalid of [{ generation: 4 }, { session: randomUUID() }, { ids: [id, id] },
      { ids: Array.from({ length: 33 }, () => randomUUID()) }, { method: "install" }])
      peer.send({ ...query, ...invalid })
    const blocked = randomUUID()
    peer.send({ ...frame, id: blocked, command: { ...command, seq: 2 }, priority: "control" })
    expect(await peer.waitFor("rpc.result")).toMatchObject({ id: blocked, ok: false, error: { code: "daemon_host_busy" } })
    const sample = randomUUID()
    peer.send({ t: "rpc", id: sample, method: "refreshTelemetry", params: {}, command: { ...command, seq: 3 } })
    expect(await peer.waitFor("rpc.result")).toMatchObject({ id: sample, ok: true, result: { rpcBusy: true } })
    expect(peer.frames.some(f => f.t === "rpc.status")).toBe(false)
    peer.send(query)
    expect(await peer.waitFor("rpc.status")).toEqual({ t: "rpc.status", queryId: query.queryId, session, generation,
      results: [{ id, state: "running" }] })
    release()
    expect(await peer.waitFor("rpc.result")).toMatchObject({ id, ok: true })
    peer.send({ ...query, queryId: randomUUID() })
    expect(await peer.waitFor("rpc.status")).toMatchObject({ results: [{ id, state: "succeeded" }] })
    expect(calls).toBe(1)
  } finally { release(); context.client.stop(); await running }
})
