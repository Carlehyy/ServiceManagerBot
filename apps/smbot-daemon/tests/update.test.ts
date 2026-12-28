/**
 * 升级：长度/哈希/签名三重校验 + 文件替换 + 回滚。
 * 「新版本」用 `node -e` 的常驻进程模拟，文件目录用临时目录，绝不碰真实安装目录。
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { daemonUpdatePayload, type DaemonFrame } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { silentLogger } from "../src/log.js"
import { readSubsystem } from "../src/gui.js"
import { UpdateManager, HEALTH_CONFIRM_DELAY_MS, RESIDUE_CLEANUP_DELAY_MS } from "../src/update.js"
import { SUBSYSTEM_GUI, syntheticPe } from "./helpers/synthetic-pe.js"

const VERSION = "0.1.0"
const NEXT_VERSION = "0.2.0"
/** 上一次升级可能留在目录里的暂存 / 备份文件（两个 exe 各自的 `.old` 与 `.new`）。 */
const RESIDUE_NAMES = ["smbot-daemon.exe.old", "smbot-daemon.exe.new", "smbot-daemon-run.exe.old", "smbot-daemon-run.exe.new"]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function writeResidue(dir: string): void {
  for (const name of RESIDUE_NAMES) writeFileSync(path.join(dir, name), syntheticPe(0x01))
}

const roots: string[] = []
const children: ChildProcess[] = []

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL")
    } catch {
      // 已退出。
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Setup {
  dir: string
  exe: string
  gui: string
  frames: DaemonFrame[]
  manager: UpdateManager
  privateKey: KeyObject
  updateKey: string
  retire: string[]
  spawnCalls: string[]
}

function setup(options: {
  posix?: boolean
  spawn?: (version: string) => ChildProcess | null
  healthConfirmDelayMs?: number
  rollbackTimeoutMs?: number
  residueCleanupDelayMs?: number
  hasActiveStreams?: () => boolean
  beforeSpawn?: () => Promise<void>
  afterRollback?: (reason: string) => Promise<void> | void
} = {}): Setup {
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-update-"))
  roots.push(dir)
  const exe = path.join(dir, options.posix ? "smbot-daemon.cjs" : "smbot-daemon.exe")
  const gui = path.join(dir, "smbot-daemon-run.exe")
  writeFileSync(exe, syntheticPe(0x11))
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const frames: DaemonFrame[] = []
  const retire: string[] = []
  const spawnCalls: string[] = []
  const manager = new UpdateManager({
    exeDir: dir, posix: !!options.posix,
    currentVersion: VERSION,
    log: silentLogger,
    send: (frame) => frames.push(frame),
    hasActiveStreams: options.hasActiveStreams ?? (() => false),
    healthConfirmDelayMs: options.healthConfirmDelayMs ?? 20,
    rollbackTimeoutMs: options.rollbackTimeoutMs ?? 60,
    ...(options.residueCleanupDelayMs === undefined ? {} : { residueCleanupDelayMs: options.residueCleanupDelayMs }),
    spawnReplacement: (version) => {
      spawnCalls.push(version)
      return options.spawn === undefined ? spawnReplacement() : options.spawn(version)
    },
    ...(options.beforeSpawn === undefined ? {} : { beforeSpawn: options.beforeSpawn }),
    ...(options.afterRollback === undefined ? {} : { afterRollback: options.afterRollback }),
    onRetire: (version) => retire.push(version),
  })
  manager.setUpdateKey(publicKey.export({ format: "der", type: "spki" }).toString("base64"))
  return { dir, exe, gui, frames, manager, privateKey, updateKey: "", retire, spawnCalls }
}

function spawnReplacement(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore", windowsHide: true })
  children.push(child)
  return child
}

interface Offer {
  version: string
  size: number
  sha256: string
  signature: string
  chunkSize: number
}

function offerFor(setup: Setup, payload: Buffer, overrides: Partial<Offer> = {}): Offer {
  const sha256 = createHash("sha256").update(payload).digest("hex")
  const signature = sign(null, daemonUpdatePayload(NEXT_VERSION, sha256, payload.length), setup.privateKey).toString("hex")
  return { version: NEXT_VERSION, size: payload.length, sha256, signature, chunkSize: 128, ...overrides }
}

function feed(setup: Setup, payload: Buffer, chunkSize = 128): void {
  const transferId = "t1"
  for (let offset = 0, seq = 0; offset < payload.length; offset += chunkSize, seq += 1) {
    setup.manager.handleChunk(transferId, seq, payload.subarray(offset, offset + chunkSize).toString("base64"))
  }
}

const traces = (setup: Setup): string[] => setup.frames.map((frame) => String(frame.t))

describe("UpdateManager", () => {
  it.each([true, false])("POSIX 仅替换安装脚本，交接成功=%s", async success => {
    const ctx = setup({ posix: true, ...(success ? {} : { spawn: () => null }) })
    const before = readFileSync(ctx.exe)
    const payload = Buffer.from("console.log('updated')")
    expect(ctx.manager.handleOffer(offerFor(ctx, payload))).toEqual({ t: "accept" })
    feed(ctx, payload)
    await ctx.manager.handleDone("t1")
    if (success) expect(await ctx.manager.handleReplaced()).toBe(true)
    expect(readFileSync(ctx.exe)).toEqual(success ? payload : before)
    expect(existsSync(ctx.gui)).toBe(false)
    expect(existsSync(ctx.exe + ".old")).toBe(false)
    expect(traces(ctx)).toContain(success ? "update.applied" : "update.failed")
  })

  it("版本相同或没有活跃条件时拒绝", () => {
    const current = setup()
    expect(current.manager.handleOffer({ ...(offerFor(current, syntheticPe(0x22))), version: VERSION })).toEqual({ t: "decline", reason: "same_version" })
    expect(current.manager.handleOffer(offerFor(current, syntheticPe(0x22)))).toEqual({ t: "accept" })
    const busy = new UpdateManager({
      exeDir: current.dir,
      currentVersion: VERSION,
      log: silentLogger,
      send: () => {},
      hasActiveStreams: () => true,
      spawnReplacement: () => null,
      onRetire: () => {},
    })
    busy.setUpdateKey(current.updateKey)
    expect(busy.handleOffer(offerFor(current, syntheticPe(0x22)))).toEqual({ t: "decline", reason: "busy" })
  })

  it("SHA-256 不符时回 update.failed，现有文件不动", async () => {
    const context = setup()
    const before = readFileSync(context.exe)
    const payload = syntheticPe(0x33)
    expect(context.manager.handleOffer(offerFor(context, payload))).toEqual({ t: "accept" })
    // 送篡改后的数据：长度不变，哈希变。
    const tampered = Buffer.from(payload)
    tampered[0x100] = 0x00
    feed(context, tampered)
    await context.manager.handleDone("t1")
    expect(traces(context)).toContain("update.failed")
    expect(context.frames.at(-1)).toMatchObject({ t: "update.failed", reason: "sha256_mismatch" })
    expect(readFileSync(context.exe).equals(before)).toBe(true)
    expect(context.spawnCalls).toHaveLength(0)
  })

  it("签名不符时回 update.failed，现有文件不动", async () => {
    const context = setup()
    const before = readFileSync(context.exe)
    const payload = syntheticPe(0x44)
    const offer = offerFor(context, payload, { signature: "00".repeat(64) })
    expect(context.manager.handleOffer(offer)).toEqual({ t: "accept" })
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(context.frames.at(-1)).toMatchObject({ t: "update.failed", reason: "signature_mismatch" })
    expect(readFileSync(context.exe).equals(before)).toBe(true)
  })

  it("校验通过时替换文件、生成 GUI 副本并回 update.applied", async () => {
    const context = setup()
    const payload = syntheticPe(0x55)
    expect(context.manager.handleOffer(offerFor(context, payload))).toEqual({ t: "accept" })
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(context.frames.at(-1)).toEqual({ t: "update.applied", version: NEXT_VERSION })
    expect(readFileSync(context.exe).equals(payload)).toBe(true)
    expect(readSubsystem(readFileSync(context.gui))).toBe(SUBSYSTEM_GUI)
    expect(existsSync(path.join(context.dir, "smbot-daemon.exe.old"))).toBe(true)
    // 健康信号：新进程仍存活 → 删除备份并退休。
    await expect(context.manager.handleReplaced()).resolves.toBe(true)
    expect(context.retire).toEqual([NEXT_VERSION])
    expect(existsSync(path.join(context.dir, "smbot-daemon.exe.old"))).toBe(false)
    expect(context.manager.pendingRollback()).toBeNull()
  })

  it("新版本无法启动时回滚到旧文件", async () => {
    const context = setup({ spawn: () => null })
    const before = readFileSync(context.exe)
    const payload = syntheticPe(0x66)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(context.frames.at(-1)).toMatchObject({ t: "update.failed", reason: "apply_failed" })
    expect(readFileSync(context.exe).equals(before)).toBe(true)
    expect(existsSync(path.join(context.dir, "smbot-daemon.exe.old"))).toBe(false)
  })

  it("拉起新进程前先让出控制管道，顺序是关闭 → 启动", async () => {
    const calls: string[] = []
    const context = setup({
      beforeSpawn: async () => {
        // 异步关闭：必须等它完成才允许拉起新进程。
        await new Promise((resolve) => setTimeout(resolve, 10))
        calls.push("close")
      },
      afterRollback: () => {
        calls.push("relisten")
      },
      spawn: () => {
        calls.push("spawn")
        return spawnReplacement()
      },
    })
    const payload = syntheticPe(0xcd)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(calls).toEqual(["close", "spawn"])
    expect(context.frames.at(-1)).toEqual({ t: "update.applied", version: NEXT_VERSION })
  })

  it("新版本起不来时回滚并重新监听控制管道", async () => {
    const calls: string[] = []
    const context = setup({
      beforeSpawn: async () => {
        calls.push("close")
      },
      afterRollback: (reason) => {
        calls.push(`relisten:${reason}`)
      },
      spawn: () => {
        calls.push("spawn")
        return null
      },
    })
    const before = readFileSync(context.exe)
    const payload = syntheticPe(0xce)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(calls).toEqual(["close", "spawn", "relisten:apply_failed"])
    expect(context.frames.at(-1)).toMatchObject({ t: "update.failed", reason: "apply_failed" })
    expect(readFileSync(context.exe).equals(before)).toBe(true)
  })

  it("健康信号超时回滚后同样重新监听控制管道", async () => {
    const reasons: string[] = []
    const context = setup({
      rollbackTimeoutMs: 40,
      beforeSpawn: async () => {},
      afterRollback: (reason) => { reasons.push(reason) },
    })
    const payload = syntheticPe(0xcf)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(context.frames.at(-1)).toMatchObject({ t: "update.applied" })
    expect(readFileSync(context.exe).equals(payload)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(context.retire).toHaveLength(0)
    // 这里只验证「超时回滚走了、管道拿回来了」；文件恢复由上面无延迟的用例断言。
    expect(reasons).toEqual(["health_timeout"])
  })

  it("传输期间新开了会话时不再替换文件", async () => {
    let busy = false
    const context = setup({ hasActiveStreams: () => busy })
    const before = readFileSync(context.exe)
    const payload = syntheticPe(0xd0)
    expect(context.manager.handleOffer(offerFor(context, payload))).toEqual({ t: "accept" })
    feed(context, payload)
    // 传输开始后平台又开了会话：收齐了也不能替换，否则会打断正在跑的 ACP 进程。
    busy = true
    await context.manager.handleDone("t1")
    expect(context.frames.at(-1)).toMatchObject({ t: "update.failed", reason: "busy" })
    expect(readFileSync(context.exe).equals(before)).toBe(true)
    expect(context.spawnCalls).toHaveLength(0)
    expect(existsSync(path.join(context.dir, "smbot-daemon.exe.old"))).toBe(false)
  })

  it("新进程在确认健康前退出时回滚，并留下要告知平台的回滚记录", async () => {
    const relistens: string[] = []
    const context = setup({ healthConfirmDelayMs: 80, beforeSpawn: async () => {}, afterRollback: (reason) => { relistens.push(reason) } })
    const before = readFileSync(context.exe)
    const payload = syntheticPe(0x88)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    const replaced = context.manager.handleReplaced()
    // 立刻结束「新版本」，模拟起来就崩。
    children.at(-1)?.kill("SIGKILL")
    // resolve(false) 必须晚于回滚做完：调用方据此才回到重连循环，此时文件与控制管道都已恢复。
    await expect(replaced).resolves.toBe(false)
    expect(relistens).toEqual(["replacement_exited"])
    expect(readFileSync(context.exe).equals(before)).toBe(true)
    expect(existsSync(path.join(context.dir, "smbot-daemon.exe.old"))).toBe(false)
    expect(context.retire).toHaveLength(0)
    expect(context.manager.pendingRollback()).toEqual({ version: NEXT_VERSION, reason: "replacement_exited" })
    context.manager.acknowledgeRollback()
    expect(context.manager.pendingRollback()).toBeNull()
  })

  it("没有待确认的升级时，REPLACED 不算本进程发起的交接", () => {
    expect(setup().manager.handleReplaced()).toBeNull()
  })

  it("健康窗口期间有定时器撑住事件循环，旧进程不会提前退出", async () => {
    const context = setup({ healthConfirmDelayMs: 120 })
    const payload = syntheticPe(0x8a)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    const timeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length
    const before = timeouts()
    const replaced = context.manager.handleReplaced()
    // 这一句和上一句之间没有让出事件循环，计数差只能来自新开的窗口定时器；unref 的定时器不在这个列表里。
    // 此时连接已断、控制管道已让出，窗口定时器留不住进程的话，旧进程会在确认健康之前就退出。
    expect(timeouts()).toBe(before + 1)
    await expect(replaced).resolves.toBe(true)
    expect(timeouts()).toBeLessThan(before + 1)
  })

  it("接手的新进程到点清理上次升级的残留，且每条 welcome 只安排一次", async () => {
    // 60s 必须明显大于健康窗口：旧进程收到 REPLACED 后 30s 内一定做出退休或回滚的决定。
    expect(RESIDUE_CLEANUP_DELAY_MS).toBeGreaterThan(HEALTH_CONFIRM_DELAY_MS * 1.5)
    const context = setup({ residueCleanupDelayMs: 100 })
    writeResidue(context.dir)
    // 之后每条 welcome 都会再调一次 setUpdateKey：只有第一条才安排清理。
    context.manager.setUpdateKey("second-welcome")
    context.manager.setUpdateKey("third-welcome")
    await sleep(350)
    for (const name of RESIDUE_NAMES) expect(existsSync(path.join(context.dir, name))).toBe(false)
    expect(context.manager.cleanupResidue()).toBe(true)
    // 清理只做一次：之后再出现的残留留给下次升级 apply() 开头或卸载。
    writeResidue(context.dir)
    context.manager.setUpdateKey("fourth-welcome")
    await sleep(250)
    for (const name of RESIDUE_NAMES) expect(existsSync(path.join(context.dir, name))).toBe(true)
  })

  it("有待回滚的备份时定时器到点也不动残留", async () => {
    const context = setup({ residueCleanupDelayMs: 100, healthConfirmDelayMs: 40, rollbackTimeoutMs: 10_000 })
    // 真实安装里 GUI 副本本来就在：apply() 会把它备份成 `.old`。
    writeFileSync(context.gui, syntheticPe(0x12))
    const payload = syntheticPe(0x71)
    context.manager.handleOffer(offerFor(context, payload))
    feed(context, payload)
    await context.manager.handleDone("t1")
    expect(context.frames.at(-1)).toEqual({ t: "update.applied", version: NEXT_VERSION })
    const exeBackup = path.join(context.dir, "smbot-daemon.exe.old")
    const guiBackup = path.join(context.dir, "smbot-daemon-run.exe.old")
    expect(existsSync(exeBackup)).toBe(true)
    expect(existsSync(guiBackup)).toBe(true)
    // 定时器在等 REPLACED 的窗口里到点：备份还要用来回滚，守卫拦住清理。
    await sleep(300)
    expect(existsSync(exeBackup)).toBe(true)
    expect(existsSync(guiBackup)).toBe(true)
    // 守卫只挡住清理：REPLACED 之后照常退休并删备份。
    await expect(context.manager.handleReplaced()).resolves.toBe(true)
    expect(context.retire).toEqual([NEXT_VERSION])
    expect(existsSync(exeBackup)).toBe(false)
    expect(existsSync(guiBackup)).toBe(false)
  })

  it("正在接收升级包时定时器到点也不动残留", async () => {
    const context = setup({ residueCleanupDelayMs: 100 })
    writeResidue(context.dir)
    const payload = syntheticPe(0x72)
    expect(context.manager.handleOffer(offerFor(context, payload))).toEqual({ t: "accept" })
    context.manager.handleChunk("t1", 0, payload.subarray(0, 16).toString("base64"))
    await sleep(300)
    for (const name of RESIDUE_NAMES) expect(existsSync(path.join(context.dir, name))).toBe(true)
  })

  it("dispose 后定时器不再清理残留", async () => {
    const context = setup({ residueCleanupDelayMs: 100 })
    writeResidue(context.dir)
    context.manager.dispose()
    await sleep(300)
    for (const name of RESIDUE_NAMES) expect(existsSync(path.join(context.dir, name))).toBe(true)
  })

  it("拒绝超过声明长度的分片", () => {
    const context = setup()
    const payload = syntheticPe(0x99)
    // chunkSize 足够大，所以先命中「累计长度超过声明 size」这条分支。
    context.manager.handleOffer(offerFor(context, payload, { size: 100, chunkSize: 4096 }))
    expect(context.manager.handleChunk("t1", 0, Buffer.alloc(200, 1).toString("base64"))).toBe(false)
    expect(context.frames.at(-1)).toMatchObject({ t: "update.failed", reason: "size_mismatch" })
  })

  it("abort 后不再接收分片", () => {
    const context = setup()
    const payload = syntheticPe(0xaa)
    context.manager.handleOffer(offerFor(context, payload))
    context.manager.handleChunk("t1", 0, payload.subarray(0, 16).toString("base64"))
    context.manager.handleAbort("t1")
    expect(context.manager.handleChunk("t1", 1, payload.subarray(16, 32).toString("base64"))).toBe(false)
  })
})

it.each([true,false])("HTTP 下载与本次升级绑定，拒绝错包和无效签名，切换前复查忙碌状态 (posix=%s)", async posix=>{
  let busy=false
  const ctx=setup({posix,hasActiveStreams:()=>busy})
  const initial=readFileSync(ctx.exe)
  const body=syntheticPe(0x44)
  const offer=offerFor(ctx,body)
  ctx.manager.handleOffer({...offer,signature:"11".repeat(64)})
  expect(ctx.manager.downloadSize("first")).toBeUndefined()
  expect(ctx.manager.handleOffer(offer).t).toBe("accept")
  expect(ctx.manager.downloadSize("live")).toBe(body.length)
  expect(ctx.manager.supplyDownload("first",body)).toBe(false)
  expect(ctx.manager.supplyDownload("live",Buffer.alloc(body.length))).toBe(false)
  expect(ctx.manager.supplyDownload("live",body.subarray(1))).toBe(false)
  expect(ctx.manager.supplyDownload("live",body)).toBe(true)
  busy=true
  await ctx.manager.handleDone("live")
  expect(ctx.frames.at(-1)).toMatchObject({t:"update.failed",reason:"busy"})
  expect(readFileSync(ctx.exe)).toEqual(initial)
  expect(ctx.spawnCalls).toEqual([])
})
