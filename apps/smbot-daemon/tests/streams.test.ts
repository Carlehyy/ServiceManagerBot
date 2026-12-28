/**
 * ACP 流：用合成「假 ACP」进程（`tests/fixtures/fake-acp.mjs`）验证行级搬运、启动前输入缓存、
 * 超长行断路、以及结束进程树。全部打在本机回环，不启动真实 Agent。
 */
import { fileURLToPath } from "node:url"
import os from "node:os"
import { afterEach, describe, expect, it } from "vitest"
import "./fixtures/private-env.js"
import { silentLogger } from "../src/log.js"
import { StreamManager, STREAM_MAX_LINE_BYTES, type StreamLaunch, type StreamSink } from "../src/streams.js"
import { isProcessAlive, waitForCondition } from "./helpers/fake-platform.js"

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url))
const CWD = os.tmpdir()

interface Event extends Record<string, unknown> {
  t: string
  streamId: string
}

function createSink(): { sink: StreamSink; events: Event[]; waitFor: (predicate: (event: Event) => boolean, timeoutMs?: number) => Promise<Event> } {
  const events: Event[] = []
  const push = (event: Event): void => {
    events.push(event)
  }
  const sink: StreamSink = {
    spawned: (streamId, pid) => push({ t: "spawned", streamId, pid }),
    stdout: (streamId, data) => push({ t: "stdout", streamId, data }),
    stderr: (streamId, bytes) => push({ t: "stderr", streamId, bytes }),
    exit: (streamId, code, signal) => push({ t: "exit", streamId, code, signal }),
    failed: (streamId, code, message) => push({ t: "failed", streamId, code, message }),
  }
  const waitFor = async (predicate: (event: Event) => boolean, timeoutMs = 5000): Promise<Event> => {
    await waitForCondition(() => events.some(predicate), timeoutMs)
    return events.find(predicate)!
  }
  return { sink, events, waitFor }
}

/** 假启动器：直接跑 node + 假 ACP 脚本，可注入延迟模拟「定位运行时」。 */
function launcher(delayMs = 0): (preset: string) => Promise<StreamLaunch> {
  return async () => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
    return { file: process.execPath, args: [FIXTURE], env: {} }
  }
}

const managers: StreamManager[] = []

function createManager(overrides: Partial<{ delayMs: number; maxStreams: number }> = {}): { manager: StreamManager; events: Event[]; waitFor: (p: (e: Event) => boolean, t?: number) => Promise<Event> } {
  const { sink, events, waitFor } = createSink()
  const manager = new StreamManager({
    launch: launcher(overrides.delayMs ?? 0),
    sink,
    log: silentLogger,
    ...(overrides.maxStreams === undefined ? {} : { maxStreams: overrides.maxStreams }),
    stderrReportIntervalMs: 0,
  })
  managers.push(manager)
  return { manager, events, waitFor }
}

afterEach(() => {
  for (const manager of managers.splice(0)) manager.closeAll("测试结束")
})

const frame = (streamId: string, preset = "zcode", cwd = CWD) => ({ streamId, preset, cwd })

describe("StreamManager", () => {
  it.skipIf(process.platform === "win32")("适配器先退出时回收同组孙进程，其他会话继续工作", async () => {
    const { sink, waitFor } = createSink()
    const script = `
      const sub = require('node:child_process').spawn(process.execPath,
        ['-e','setTimeout(()=>{},15000)'], {stdio:['ignore','inherit','inherit']})
      console.log('child:'+sub.pid)
      process.stdin.once('data', () => process.exit(0))
    `
    const manager = new StreamManager({
      launch: async () => ({ file: process.execPath, args: ["-e", script], env: {} }),
      sink, log: silentLogger,
    })
    managers.push(manager)
    const children: number[] = []
    try {
      for (const id of ["a", "b"]) {
        manager.open(frame(id))
        const line = await waitFor(event => event.t === "stdout" && event.streamId === id)
        children.push(Number(String(line.data).slice(6)))
      }
      manager.write("a", "stop\n")
      await waitFor(event => event.t === "exit" && event.streamId === "a")
      await waitForCondition(() => !isProcessAlive(children[0]!), 1500)
      expect(isProcessAlive(children[1]!)).toBe(true)
    } finally {
      manager.closeAll("test")
      for (const pid of children) if (pid > 1 && isProcessAlive(pid)) {
        try { process.kill(pid, "SIGKILL") } catch { /* The stream already closed. */ }
      }
    }
  })

  it("转发完整行、透传 stdin、上报退出码", async () => {
    const { manager, events, waitFor } = createManager()
    manager.open(frame("s1"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s1", "hello\n")
    manager.write("s1", "world\n")
    manager.write("s1", "end\n")
    const exit = await waitFor((event) => event.t === "exit")
    expect(exit.code).toBe(0)
    const outputs = events.filter((event) => event.t === "stdout").map((event) => event.data)
    expect(outputs).toEqual(["echo:hello", "echo:world", "bye"])
    // 流结束后再写不再有任何效果。
    manager.write("s1", "ignored\n")
    expect(events.filter((event) => event.t === "stdout")).toHaveLength(3)
  })

  it("stdout 按 \\n 分行，且行尾 \\r 被去掉", async () => {
    const { manager, events, waitFor } = createManager()
    manager.open(frame("s2"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s2", "one\r\n")
    await waitFor((event) => event.t === "stdout" && event.data === "echo:one")
    manager.write("s2", "end\n")
    await waitFor((event) => event.t === "exit")
    const outputs = events.filter((event) => event.t === "stdout").map((event) => event.data)
    expect(outputs).toEqual(["echo:one", "bye"])
  })

  it("启动完成前到达的 stdin 命令按顺序缓存并回放", async () => {
    const { manager, events, waitFor } = createManager({ delayMs: 150 })
    manager.open(frame("s3"))
    // 立刻送（平台不等 stream.spawned），此时进程还没起来。
    manager.write("s3", "first\n")
    manager.write("s3", "second\n")
    manager.endInput("s3")
    await waitFor((event) => event.t === "exit")
    const outputs = events.filter((event) => event.t === "stdout").map((event) => event.data)
    // stdin.end 早于进程启动：起来后先回放数据，再关 stdin，进程按 EOF 正常退出。
    expect(outputs).toEqual(["echo:first", "echo:second"])
    expect(events.find((event) => event.t === "exit")!.code).toBe(0)
  })

  it("未启动就被 kill：不启动进程，直接回 exit{code:null,signal:SIGKILL}", async () => {
    const { manager, events, waitFor } = createManager({ delayMs: 100 })
    manager.open(frame("s-kill"))
    manager.kill("s-kill", true)
    const exit = await waitFor((event) => event.t === "exit")
    expect(exit).toMatchObject({ t: "exit", streamId: "s-kill", code: null, signal: "SIGKILL" })
    expect(events.some((event) => event.t === "spawned")).toBe(false)
    // 启动器稍后仍会返回，但不能真的起进程。
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(events.some((event) => event.t === "spawned")).toBe(false)
    expect(manager.size).toBe(0)
  })

  it("流结束时没有换行的残行直接丢弃", async () => {
    const { manager, events, waitFor } = createManager()
    manager.open(frame("s4"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s4", "partial-exit\n")
    const exit = await waitFor((event) => event.t === "exit")
    expect(exit.code).toBe(0)
    expect(events.filter((event) => event.t === "stdout")).toHaveLength(0)
  })

  it("单行超过 1 MiB 回 frame_too_large 并结束整棵进程树", async () => {
    const { manager, events, waitFor } = createManager()
    manager.open(frame("s5"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s5", "big\n")
    const childLine = await waitFor((event) => event.t === "stdout" && String(event.data).startsWith("child:"))
    const grandchild = Number(String(childLine.data).slice("child:".length))
    const failed = await waitFor((event) => event.t === "failed")
    expect(failed.code).toBe("frame_too_large")
    // 直接子进程由父进程持有句柄，进程对象在句柄释放前仍然存在，所以用孙进程判断整棵树是否结束。
    await waitForCondition(() => !isProcessAlive(grandchild), 8000)
    expect(isProcessAlive(grandchild)).toBe(false)
    // 失败是终态：不再上报 exit。
    expect(events.some((event) => event.t === "exit")).toBe(false)
  })

  it("stream.kill force 结束整棵进程树（含孙进程）", async () => {
    const { manager, waitFor } = createManager()
    manager.open(frame("s6"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s6", "child\n")
    const childLine = await waitFor((event) => event.t === "stdout" && String(event.data).startsWith("child:"))
    const grandchild = Number(String(childLine.data).slice("child:".length))
    expect(isProcessAlive(grandchild)).toBe(true)
    manager.kill("s6", true)
    await waitForCondition(() => !isProcessAlive(grandchild), 8000)
    expect(isProcessAlive(grandchild)).toBe(false)
  })

  it("断线时 closeAll 结束所有子进程", async () => {
    const { manager, waitFor } = createManager()
    manager.open(frame("s7"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s7", "child\n")
    const childLine = await waitFor((event) => event.t === "stdout" && String(event.data).startsWith("child:"))
    const grandchild = Number(String(childLine.data).slice("child:".length))
    manager.open(frame("s8"))
    await waitFor((event) => event.streamId === "s8" && event.t === "spawned")
    expect(manager.size).toBe(2)
    manager.closeAll("测试断线")
    expect(manager.size).toBe(0)
    await waitForCondition(() => !isProcessAlive(grandchild), 8000)
    expect(isProcessAlive(grandchild)).toBe(false)
  })

  it("参数非法时回 invalid_params，且不启动进程", async () => {
    const { manager, events } = createManager()
    manager.open(frame("s9", "unknown-preset"))
    manager.open(frame("s10", "zcode", "relative/dir"))
    manager.open(frame("s11", "zcode", "C:\\no-such-directory-smbot\\missing"))
    manager.open({ streamId: "", preset: "zcode", cwd: CWD })
    const codes = events.filter((event) => event.t === "failed").map((event) => event.code)
    expect(codes).toEqual(["invalid_params", "invalid_params", "invalid_params", "invalid_params"])
    expect(manager.size).toBe(0)
  })

  it("同一个 streamId 不能重复打开", async () => {
    const { manager, events, waitFor } = createManager()
    manager.open(frame("s12"))
    await waitFor((event) => event.t === "spawned")
    manager.open(frame("s12"))
    expect(events.some((event) => event.t === "failed" && event.code === "invalid_params")).toBe(true)
  })

  it("超过并发上限回 too_many_streams", async () => {
    const { manager, events, waitFor } = createManager({ maxStreams: 1 })
    manager.open(frame("s13"))
    await waitFor((event) => event.t === "spawned")
    manager.open(frame("s14"))
    expect(events.some((event) => event.t === "failed" && event.code === "too_many_streams")).toBe(true)
  })

  it("stderr 只累计字节数，不保留内容", async () => {
    const { manager, events, waitFor } = createManager()
    manager.open(frame("s15"))
    await waitFor((event) => event.t === "spawned")
    manager.write("s15", "stderr\n")
    manager.write("s15", "end\n")
    await waitFor((event) => event.t === "exit")
    const stderr = events.filter((event) => event.t === "stderr")
    expect(stderr).toHaveLength(1)
    expect(stderr[0]!.bytes).toBe(1234)
    expect(JSON.stringify(stderr)).not.toContain("yyy")
  })

  it("单行上限与 ACP 保持一致", () => {
    expect(STREAM_MAX_LINE_BYTES).toBe(1024 * 1024)
  })
})

it("等待名额可取消，超时只结束未退出的探测，不终止正在工作的任务", async () => {
  const { manager, events, waitFor } = createManager()
  manager.open(frame("task"))
  manager.open({ ...frame("catalog"), probe: true })
  await waitFor(e => e.t === "spawned" && e.streamId === "task")
  await waitFor(e => e.t === "spawned" && e.streamId === "catalog")
  const cancel = new AbortController()
  const pending = manager.yieldProbes(0, cancel.signal)
  cancel.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(manager.size).toBe(2)
  expect(await manager.yieldProbes(0, AbortSignal.timeout(4000), false, 10)).toBe(true)
  expect(manager.has("catalog")).toBe(false)
  manager.write("task","still here\n")
  await waitFor(e => e.t === "stdout" && e.streamId === "task" && e.data === "echo:still here")
  expect(events.filter(e => e.streamId === "catalog" && (e.t === "failed" || e.t === "exit")))
    .toMatchObject([{ t: "failed", code: "too_many_streams" }])
})

it("让出名额的待启动探测可恢复，手动终止的探测仍按正常退出处理", async () => {
  const { manager, events } = createManager({ delayMs: 200 })
  manager.open({ ...frame("cancelled"), probe: true })
  manager.kill("cancelled", true)
  manager.open({ ...frame("deferred"), probe: true })
  expect(await manager.yieldProbes(0, AbortSignal.timeout(4000), true, 0)).toBe(true)
  expect(events).toMatchObject([
    { t: "exit", streamId: "cancelled", signal: "SIGKILL" },
    { t: "failed", streamId: "deferred", code: "too_many_streams" },
  ])
  expect(manager.size).toBe(0)
})
