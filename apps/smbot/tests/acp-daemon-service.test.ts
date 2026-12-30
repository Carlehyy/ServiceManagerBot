/**
 * Daemon 服务层测试：真实回环接入监听 + 假 Daemon + 真实工作区/节点登记，全部落在临时目录。
 * 覆盖配对与重新配对、撤销/离线、默认主机、清理、环境 RPC、打开连接与升级。
 */
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  AcpDaemonError, DAEMON_DOWNLOAD_UNAVAILABLE, DAEMON_UNAVAILABLE_INFO, AcpDaemonService, type AcpPairingView, osText,
} from "../src/agent/acp/daemon-service.js"
import { DAEMON_RPC_ERROR, type PlatformFrame } from "../src/agent/acp/daemon-protocol.js"
import { DAEMON_RELEASE_FILE } from "../src/agent/acp/daemon-release.js"
import { AcpEnvironmentError, ACP_ENV_ERROR, createAcpEnvironments } from "../src/agent/acp/environments.js"
import { AcpError, ACP_ERROR } from "../src/agent/acp/stdio.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { AcpSecretStore } from "../src/agent/acp/secrets.js"
import type { AcpHost } from "../src/agent/acp/workspace.js"
import { FakeDaemon, windowsFixturePath, type FakeDaemonOptions } from "./fixtures/fake-daemon.js"
import { startDaemonHarness, writeWorkspace, plainProtector, TEST_MASTER_KEY, type DaemonHarness } from "./fixtures/daemon-harness.js"

const DOWNLOAD_ORIGIN = "http://127.0.0.1:3111"

/** 统计整包读取次数：验证校验通过的字节只读一次盘。 */
const releaseReads = vi.hoisted(() => ({ count: 0 }))
vi.mock("../src/agent/acp/daemon-release.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/acp/daemon-release.js")>()
  return {
    ...actual,
    readDaemonExe: (...args: Parameters<typeof actual.readDaemonExe>) => {
      releaseReads.count += 1
      return actual.readDaemonExe(...args)
    },
  }
})

function tempDir(tag: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `acp-daemon-service-${tag}-`))
}

async function waitUntil(check: () => boolean, ms = 5_000, label = "条件"): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待${label}超时`)
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("期望 Promise 被拒绝")
}

function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("期望同步抛出错误")
}

function expectDaemonError(error: unknown, status: number, code: string): void {
  expect(error).toBeInstanceOf(AcpDaemonError)
  expect(error).toMatchObject({ status, code })
}

function hostRow(h: DaemonHarness, hostId: string): AcpHost {
  const host = h.registry.workspace.read().hosts.find((item) => item.id === hostId)
  if (host === undefined) throw new Error(`工作区里没有主机 ${hostId}`)
  return host
}

function addProfile(h: DaemonHarness, hostId: string, id: string, cwd = windowsFixturePath(h.registry.configDir)): void {
  const current = h.registry.workspace.read()
  const host = current.hosts.find((item) => item.id === hostId)
  if (host === undefined) throw new Error(`工作区里没有主机 ${hostId}`)
  writeWorkspace(h.registry.configDir, {
    version: 3,
    hosts: current.hosts,
    profiles: [
      ...current.profiles,
      { id, ownerId: host.ownerId, name: `助手 ${id}`, preset: "zcode", hostId, cwd },
    ],
  })
}

async function pairNew(h: DaemonHarness, ownerId: number, name: string, options: Partial<FakeDaemonOptions> = {}): Promise<{ pairing: AcpPairingView; daemon: FakeDaemon }> {
  const pairing = h.service.createPairing(ownerId, { name })
  const daemon = await FakeDaemon.connect({ url: h.url, pairCode: pairing.pairingCode, ...options })
  await daemon.waitFor((frame) => frame.t === "welcome")
  return { pairing, daemon }
}

async function rePair(h: DaemonHarness, ownerId: number, hostId: string, options: Partial<FakeDaemonOptions> = {}): Promise<{ pairing: AcpPairingView; daemon: FakeDaemon }> {
  const pairing = h.service.createPairing(ownerId, { hostId })
  expect(pairing.hostId).toBe(hostId)
  const daemon = await FakeDaemon.connect({ url: h.url, pairCode: pairing.pairingCode, ...options })
  await daemon.waitFor((frame) => frame.t === "welcome")
  return { pairing, daemon }
}

function viewsOf(h: DaemonHarness): ReturnType<AcpDaemonService["nodeViews"]> {
  return h.service.nodeViews(h.registry.workspace.read().hosts)
}

describe("服务信息与配对命令", () => {
  let dir: string
  let h: DaemonHarness

  beforeAll(async () => {
    dir = tempDir("info")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })
  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("info 如实反映地址、启用状态与安装包元数据", () => {
    const bytes = readFileSync(path.join(h.releaseDir, "smbot-daemon.exe"))
    expect(h.service.info()).toEqual({
      enabled: true,
      pairingEnabled: true,
      serverUrl: `ws://127.0.0.1:${h.port}`,
      release: { version: h.release!.version, sha256: h.release!.sha256, size: bytes.length },
      disabledReason: null,
    })
    expect(h.service.releaseBytes()?.equals(bytes)).toBe(true)
  })

  it("新电脑的安装命令包含下载地址、哈希、服务器与配对码，明文时没有 --pin", () => {
    const pairing = h.service.createPairing(1, { name: "我的工作电脑" })
    expect(pairing.pairingCode).toMatch(/^[A-Z2-9]{6}-[A-Z2-9]{6}$/)
    expect(pairing.hostId).toMatch(/^h[0-9a-f]{12}$/)
    expect(pairing.expiresAt).toBeGreaterThan(Date.now())
    expect(pairing.pin).toBeNull()
    expect(pairing.serverUrl).toBe(`ws://127.0.0.1:${h.port}`)
    expect(pairing.releaseVersion).toBe(h.release!.version)

    const command = pairing.installCommand
    expect(command).toContain(`${DOWNLOAD_ORIGIN}/api/daemon/download`)
    expect(command).toContain(h.release!.sha256.toUpperCase())
    expect(command).toContain(`--server 'ws://127.0.0.1:${h.port}'`)
    expect(command).toContain(`--pair '${pairing.pairingCode}'`)
    expect(command).not.toContain("--pin")
    expect(command).toContain("$ErrorActionPreference='Stop'")

    expect(h.service.pairingStatus(pairing.pairingCode)).toEqual({
      state: "pending", hostId: pairing.hostId, expiresAt: pairing.expiresAt,
    })
    expect(h.service.pairingStatus("AAAAAA-BBBBBB")).toEqual({ state: "unknown", hostId: null, expiresAt: 0 })
    expect(h.service.pairingStatus("not-a-code")).toEqual({ state: "unknown", hostId: null, expiresAt: 0 })
  })

  it("下载来源可覆盖，安装命令随之变化", async () => {
    const otherDir = tempDir("origin")
    const other = await startDaemonHarness({
      configDir: path.join(otherDir, "eabot_config"), downloadOrigin: "https://pc.example:8443",
    })
    try {
      const pairing = other.service.createPairing(1, { name: "另外一台" })
      expect(pairing.installCommand).toContain("https://pc.example:8443/api/daemon/download")
    } finally {
      await other.close()
      rmSync(otherDir, { recursive: true, force: true })
    }
  })

  it("没有安装包时不提供配对，但服务仍是启用状态并说明原因", async () => {
    const noReleaseDir = tempDir("no-release")
    const noRelease = await startDaemonHarness({ configDir: path.join(noReleaseDir, "eabot_config"), release: null })
    try {
      expect(noRelease.service.info()).toMatchObject({
        enabled: true, pairingEnabled: false, release: null, disabledReason: expect.stringContaining("安装包"),
      })
      expect(noRelease.service.releaseBytes()).toBeNull()
      const error = thrown(() => noRelease.service.createPairing(1, { name: "电脑" }))
      expectDaemonError(error, 503, "daemon_release_unavailable")
    } finally {
      await noRelease.close()
      rmSync(noReleaseDir, { recursive: true, force: true })
    }
  })
})

describe("配对请求上限", () => {
  let dir: string
  let h: DaemonHarness

  beforeAll(async () => {
    dir = tempDir("limits")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })
  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("每人最多 3 个待配对；配对完成后可以再生成", async () => {
    const ownerId = 7
    const codes = [0, 1, 2].map((index) => h.service.createPairing(ownerId, { name: `电脑 ${index}` }))
    const busy = thrown(() => h.service.createPairing(ownerId, { name: "第四台" }))
    expectDaemonError(busy, 429, "daemon_pairing_busy")
    expect((busy as Error).message).toContain("待配对请求过多")

    const daemon = await FakeDaemon.connect({ url: h.url, pairCode: codes[0]!.pairingCode })
    await daemon.waitFor((frame) => frame.t === "welcome")
    expect(h.service.pairingStatus(codes[0]!.pairingCode).state).toBe("paired")
    // 已配对的条目不再占用待配对名额。
    const next = h.service.createPairing(ownerId, { name: "配对后新增" })
    expect(next.pairingCode).toMatch(/^[A-Z2-9]{6}-[A-Z2-9]{6}$/)
    daemon.close()
  })

  it("全局最多 20 个待配对", async () => {
    const globalDir = tempDir("limits-global")
    const global = await startDaemonHarness({ configDir: path.join(globalDir, "eabot_config") })
    try {
      for (let index = 0; index < 20; index += 1) {
        expect(global.service.createPairing(1_000 + index, { name: `全局 ${index}` }).pairingCode).toBeTruthy()
      }
      const busy = thrown(() => global.service.createPairing(2_000, { name: "第 21 台" }))
      expectDaemonError(busy, 429, "daemon_pairing_busy")
    } finally {
      await global.close()
      rmSync(globalDir, { recursive: true, force: true })
    }
  })
})

describe("配对完成、重新配对与撤销", () => {
  let dir: string
  let h: DaemonHarness
  let hostId = ""
  let first: FakeDaemon
  let second: FakeDaemon | null = null

  beforeAll(async () => {
    dir = tempDir("pair")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })
  afterAll(async () => {
    first?.close()
    second?.close()
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("首次配对写入 v3 工作区、登记节点，并在 nodeViews 里显示在线与计算机名", { timeout: 30_000 }, async () => {
    const paired = await pairNew(h, 1, "工作电脑", { computerName: "WORK-PC" })
    first = paired.daemon
    hostId = paired.pairing.hostId

    const saved = JSON.parse(readFileSync(path.join(h.registry.configDir, "acp-workspace.json"), "utf8")) as {
      version: number
      hosts: AcpHost[]
      profiles: unknown[]
    }
    expect(saved.version).toBe(3)
    expect(saved.hosts).toEqual([
      { id: hostId, ownerId: 1, name: "工作电脑", kind: "daemon", os: "windows" },
    ])
    expect(saved.profiles).toEqual([])

    const record = h.service.nodes.byHost(hostId)!
    expect(record).toMatchObject({ ownerId: 1, hostId, generation: 1, revoked: false })
    expect(record.tokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(record.tokenHash).toBe(createHash("sha256").update(first.paired!.token, "utf8").digest("hex"))
    expect(h.service.generation(hostId)).toBe(1)
    expect(h.service.pairingStatus(paired.pairing.pairingCode).state).toBe("paired")

    const views = viewsOf(h)
    expect(views[hostId]).toMatchObject({
      state: "online", lastSeenAt: expect.any(Number), daemonVersion: "0.1.0", computerName: "WORK-PC",
      os: "Windows 11（10.0.22631）", update: null,
    })
  })

  it("重新配对沿用主机、代次 +1、旧令牌失效，助手指纹随之变化", { timeout: 30_000 }, async () => {
    addProfile(h, hostId, "helper")
    const before = h.registry.catalog().agents.get("helper")!
    expect(before.nodeGeneration).toBe(1)
    const oldToken = first.paired!.token

    const paired = await rePair(h, 1, hostId, { computerName: "WORK-PC-2" })
    second = paired.daemon
    // 重新配对生效时旧连接以 4002 关闭，同一节点只保留新连接。
    expect((await first.waitClosed()).code).toBe(4002)
    expect(h.service.hub!.nodeStatus(h.service.nodes.byHost(hostId)!.nodeId))
      .toMatchObject({ online: true, hello: { computerName: "WORK-PC-2" } })
    expect(paired.pairing.hostId).toBe(hostId)
    expect(h.service.generation(hostId)).toBe(2)
    expect(h.service.nodes.byHost(hostId)?.generation).toBe(2)
    expect(h.registry.workspace.read().hosts).toHaveLength(1)

    const after = h.registry.catalog().agents.get("helper")!
    expect(after.nodeGeneration).toBe(2)
    expect(after.fingerprint).not.toBe(before.fingerprint)

    const stale = await FakeDaemon.connect({ url: h.url, token: oldToken })
    expect((await stale.waitClosed()).code).toBe(4000)
  })

  it("撤销后节点标记 revoked、连接以 4000 断开、打开助手报 acp_host_revoked", { timeout: 30_000 }, async () => {
    expect(h.service.generation(hostId)).toBe(2)
    h.service.revoke(hostId)
    expect(h.service.nodes.byHost(hostId)).toMatchObject({ revoked: true, generation: 3 })
    expect((await second!.waitClosed()).code).toBe(4000)
    expect(viewsOf(h)[hostId]).toMatchObject({ state: "revoked", computerName: null, daemonVersion: null })

    const agent = h.registry.catalog().agents.get("helper")!
    const error = thrown(() => h.registry.open(agent))
    expect(error).toBeInstanceOf(AcpError)
    expect((error as AcpError).code).toBe(ACP_ERROR.HOST_REVOKED)
    expect(h.service.generation(hostId)).toBe(3)
  })
})

describe("离线、默认主机与清理", () => {
  let dir: string
  let h: DaemonHarness
  let clock = new Date("2026-06-01T08:00:00.000Z")

  beforeAll(async () => {
    dir = tempDir("offline")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config"), now: () => clock })
  })
  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("节点离线后 lastSeenAt 取最后心跳，打开助手报 acp_host_offline", { timeout: 30_000 }, async () => {
    const { pairing, daemon } = await pairNew(h, 1, "离线电脑", { computerName: "OFFLINE-PC" })
    addProfile(h, pairing.hostId, "offline-helper")
    clock = new Date("2026-06-01T09:30:00.000Z")
    daemon.close()
    await waitUntil(() => h.service.nodes.byHost(pairing.hostId)?.lastSeenAt === clock.toISOString(), 5_000, "lastSeenAt")
    expect(viewsOf(h)[pairing.hostId]).toMatchObject({ state: "offline", lastSeenAt: clock.getTime() })

    const agent = h.registry.catalog().agents.get("offline-helper")!
    const error = thrown(() => h.registry.open(agent))
    expect((error as AcpError).code).toBe(ACP_ERROR.HOST_OFFLINE)
  })

  it("setDefault：同一用户第二台默认会替换第一台，助手指纹不变；版本过期返回 409", { timeout: 30_000 }, async () => {
    const a = await pairNew(h, 2, "默认 A", { computerName: "PC-A" })
    const b = await pairNew(h, 2, "默认 B", { computerName: "PC-B" })
    const c = await pairNew(h, 3, "默认 C", { computerName: "PC-C" })
    addProfile(h, b.pairing.hostId, "default-helper")
    const before = h.registry.catalog().agents.get("default-helper")!

    const revision = h.registry.workspace.read().revision
    const firstSet = h.service.setDefault(a.pairing.hostId, true, revision)
    expect(firstSet.ok).toBe(true)
    if (!firstSet.ok) throw new Error("setDefault 失败")
    expect(firstSet.revision).not.toBe(revision)
    expect(firstSet.hosts.find((host) => host.id === a.pairing.hostId)?.default).toBe(true)

    const stale = h.service.setDefault(b.pairing.hostId, true, revision)
    expect(stale).toMatchObject({ ok: false, status: 409, code: "acp_workspace_changed" })

    const secondSet = h.service.setDefault(b.pairing.hostId, true, firstSet.revision)
    expect(secondSet.ok).toBe(true)
    if (!secondSet.ok) throw new Error("setDefault 失败")
    expect(secondSet.hosts.find((host) => host.id === b.pairing.hostId)?.default).toBe(true)
    expect(secondSet.hosts.find((host) => host.id === a.pairing.hostId)?.default).toBeUndefined()

    const after = h.registry.catalog().agents.get("default-helper")!
    expect(after.fingerprint).toBe(before.fingerprint)
    expect(after.nodeGeneration).toBe(before.nodeGeneration)

    const otherSet = h.service.setDefault(c.pairing.hostId, true, secondSet.revision)
    expect(otherSet.ok).toBe(true)
    if (!otherSet.ok) throw new Error("setDefault 失败")
    // 其他用户的默认主机不受影响。
    expect(otherSet.hosts.find((host) => host.id === b.pairing.hostId)?.default).toBe(true)

    const clear = h.service.setDefault(b.pairing.hostId, false, otherSet.revision)
    expect(clear.ok).toBe(true)
    if (!clear.ok) throw new Error("setDefault 失败")
    expect(clear.hosts.find((host) => host.id === b.pairing.hostId)?.default).toBeUndefined()

    const missing = h.service.setDefault("hffffffffffff", true, clear.revision)
    expect(missing).toMatchObject({ ok: false, status: 404, code: "acp_host_not_found" })

    a.daemon.close()
    b.daemon.close()
    c.daemon.close()
  })

  it("pruneHosts 删除不在清单里的节点并断开连接", { timeout: 30_000 }, async () => {
    const keep = await pairNew(h, 4, "保留", { computerName: "KEEP" })
    const orphan = await pairNew(h, 5, "删除", { computerName: "ORPHAN" })
    const keepHost = hostRow(h, keep.pairing.hostId)
    const orphanHost = hostRow(h, orphan.pairing.hostId)
    // 工作区里只留下保留的主机，再让服务层按清单清理。
    writeWorkspace(h.registry.configDir, { version: 3, hosts: [keepHost], profiles: [] })
    h.service.pruneHosts([keep.pairing.hostId])
    expect(h.service.nodes.byHost(orphan.pairing.hostId)).toBeUndefined()
    expect(h.service.nodes.byHost(keep.pairing.hostId)).toBeDefined()
    expect((await orphan.daemon.waitClosed()).code).toBe(4000)
    expect(h.service.nodeViews([orphanHost])[orphan.pairing.hostId]).toMatchObject({ state: "revoked", computerName: null })
    keep.daemon.close()
  })
})

describe("节点视图里的握手事实", () => {
  let dir: string
  let h: DaemonHarness
  let clock = new Date("2026-06-01T08:00:00.000Z")
  let hostId = ""
  let daemon: FakeDaemon | null = null

  beforeAll(async () => {
    dir = tempDir("node-facts")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config"), now: () => clock })
  })
  afterAll(async () => {
    daemon?.close()
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("在线时 lastSeenAt 来自连接的活动时间，计算机名/Daemon 版本/系统来自本次 hello", { timeout: 30_000 }, async () => {
    const paired = await pairNew(h, 1, "在线电脑", {
      computerName: "ONLINE-PC", daemonVersion: "0.3.0", os: { name: "windows", release: "10.0.19045", arch: "x64" },
    })
    hostId = paired.pairing.hostId
    daemon = paired.daemon
    // 在线时是连接最近一次活动的时间（不是 null，也不取登记里的旧值）。
    const view = viewsOf(h)[hostId]
    expect(view).toMatchObject({
      state: "online", computerName: "ONLINE-PC", daemonVersion: "0.3.0", os: "Windows 10（10.0.19045）",
    })
    expect(view?.lastSeenAt).toBeTypeOf("number")
    expect(Date.now() - (view?.lastSeenAt ?? 0)).toBeLessThan(5_000)
    // hello 同时落进登记：离线后仍然能读到这台电脑的事实。
    expect(h.service.nodes.byHost(hostId)).toMatchObject({
      computerName: "ONLINE-PC", daemonVersion: "0.3.0", os: "Windows 10（10.0.19045）", lastSeenAt: clock.toISOString(),
    })
  })

  it("离线后仍显示最近一次 hello 上报的计算机名、Daemon 版本、系统，lastSeenAt 为离线时刻", { timeout: 30_000 }, async () => {
    clock = new Date("2026-06-01T09:30:00.000Z")
    daemon!.close()
    await waitUntil(() => h.service.nodes.byHost(hostId)?.lastSeenAt === clock.toISOString(), 5_000, "离线时间")
    expect(viewsOf(h)[hostId]).toMatchObject({
      state: "offline", lastSeenAt: clock.getTime(), computerName: "ONLINE-PC", daemonVersion: "0.3.0", os: "Windows 10（10.0.19045）",
    })
  })

  it("从未上线的节点：计算机名、Daemon 版本、系统与最近在线时间都为 null", () => {
    const freshHostId = "h0123456789ab"
    h.service.nodes.create({ ownerId: 2, hostId: freshHostId })
    expect(h.service.nodeViews([{ id: freshHostId, ownerId: 2, name: "从未上线", kind: "daemon", os: "windows" }])[freshHostId])
      .toMatchObject({ state: "offline", lastSeenAt: null, daemonVersion: null, computerName: null, os: null })
  })
})

describe("系统显示名", () => {
  it("Windows 按内部版本号区分 10 与 11，并保留原始版本号", () => {
    // os.release() 在 Windows 10 与 11 上都是 10.0.<内部版本号>，只看主次版本号分不出来。
    for (const build of ["22000", "22621", "22631", "26100", "26200"]) {
      expect(osText({ name: "windows", release: `10.0.${build}` })).toBe(`Windows 11（10.0.${build}）`)
    }
    for (const build of ["10240", "14393", "17763", "19045"]) {
      expect(osText({ name: "windows", release: `10.0.${build}` })).toBe(`Windows 10（10.0.${build}）`)
    }
  })

  it("认不出的 Windows 版本号与其它系统原样拼接", () => {
    expect(osText({ name: "windows", release: "10.0.9841" })).toBe("Windows 10.0.9841")
    expect(osText({ name: "linux", release: "5.15.0-91-generic" })).toBe("Linux 5.15.0-91-generic")
    expect(osText({ name: "macos", release: "23.1.0" })).toBe("macOS 23.1.0")
  })
})

describe("环境检测与安装", () => {
  let dir: string
  let h: DaemonHarness
  let hostId = ""
  let daemon: FakeDaemon
  const rpcCalls: Array<{ method: string; params: unknown }> = []

  beforeAll(async () => {
    dir = tempDir("env")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
    const paired = await pairNew(h, 1, "环境电脑", {
      onRpc: (method, params) => {
        rpcCalls.push({ method, params })
        if (method === "inspect") {
          return { ok: true, result: { home: "C:\\Users\\Test", installed: ["zcode"], missing: [{ id: "deepseek", code: "desktop" }] } }
        }
        if (method === "install") return { ok: true, result: { tail: "installed ok" } }
        return { ok: false, code: DAEMON_RPC_ERROR.NOT_SUPPORTED }
      },
    })
    hostId = paired.pairing.hostId
    daemon = paired.daemon
  })
  afterAll(async () => {
    daemon?.close()
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("inspect 透传 Daemon 的原始事实，环境层映射成四种预设的安装状态", { timeout: 30_000 }, async () => {
    expect(await h.service.inspect(hostId)).toEqual({
      home: "C:\\Users\\Test", installed: ["zcode"], missing: [{ id: "deepseek", code: "desktop" }],
    })
    const environments = await createAcpEnvironments(h.service).inspect(hostId)
    expect(environments.defaultCwd).toBe("C:\\Users\\Test")
    expect(environments.environments.map((item) => [item.id, item.installed])).toEqual([
      ["zcode", true], ["codeagent", false], ["deepseek", false], ["codex", false],
    ])
    expect(environments.environments.find((item) => item.id === "deepseek")?.missing).toContain("DeepSeek Harness 桌面端")
    expect(rpcCalls.at(-1)).toEqual({ method: "inspect", params: {} })
  })

  it("install 把预设原样交给 Daemon；非法预设直接拒绝", { timeout: 30_000 }, async () => {
    expect(await h.service.install(hostId, "deepseek")).toEqual({ tail: "installed ok" })
    expect(rpcCalls.at(-1)).toEqual({ method: "install", params: { preset: "deepseek" } })
    await expect(createAcpEnvironments(h.service).install(hostId, "deepseek")).resolves.toBeUndefined()
    expect(rpcCalls.at(-1)).toEqual({ method: "install", params: { preset: "deepseek" } })

    const error = await rejection(h.service.install(hostId, "claude"))
    expectDaemonError(error, 400, "invalid_preset")
    const calls = rpcCalls.length
    expect(await rejection(createAcpEnvironments(h.service).install(hostId, "claude")))
      .toMatchObject({ code: ACP_ENV_ERROR.UNKNOWN })
    expect(rpcCalls).toHaveLength(calls)
    expect(await rejection(createAcpEnvironments(h.service).install(hostId, "zcode")))
      .toMatchObject({ code: ACP_ENV_ERROR.NOT_INSTALLABLE })
  })

  it("Daemon 的 RPC 错误码经环境层映射为固定 ACP_ENV_ERROR", { timeout: 30_000 }, async () => {
    const denied = await pairNew(h, 2, "拒绝电脑", {
      onRpc: () => ({ ok: false, code: DAEMON_RPC_ERROR.NOT_ALLOWED }),
    })
    const serviceError = await rejection(h.service.inspect(denied.pairing.hostId))
    expect(serviceError).toMatchObject({ code: DAEMON_RPC_ERROR.NOT_ALLOWED })

    const inspectError = await rejection(createAcpEnvironments(h.service).inspect(denied.pairing.hostId))
    expect(inspectError).toBeInstanceOf(AcpEnvironmentError)
    expect((inspectError as AcpEnvironmentError).code).toBe(ACP_ENV_ERROR.NOT_ALLOWED)
    const installError = await rejection(createAcpEnvironments(h.service).install(denied.pairing.hostId, "deepseek"))
    expect((installError as AcpEnvironmentError).code).toBe(ACP_ENV_ERROR.NOT_ALLOWED)
    denied.daemon.close()
  })

  it("节点离线时 inspect 报 daemon_host_offline", { timeout: 30_000 }, async () => {
    daemon.close()
    await waitUntil(() => !h.service.hub!.isOnline(h.service.nodes.byHost(hostId)!.nodeId), 5_000, "节点离线")
    const error = await rejection(h.service.inspect(hostId))
    expectDaemonError(error, 409, "daemon_host_offline")
  })
})

describe("打开连接", () => {
  let dir: string
  let h: DaemonHarness

  beforeAll(async () => {
    dir = tempDir("open")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })
  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("Daemon 启动失败映射为 acp_spawn_failed，帧超限映射为 acp_frame_too_large", { timeout: 30_000 }, async () => {
    const failed = await pairNew(h, 1, "启动失败", { streamMode: "fail" })
    addProfile(h, failed.pairing.hostId, "spawn-fail")
    const failedConnection = h.registry.open(h.registry.catalog().agents.get("spawn-fail")!)!
    expect(failedConnection).not.toBeNull()
    const spawnError = await rejection(failedConnection.initialize(AbortSignal.timeout(10_000)))
    expect((spawnError as AcpError).code).toBe(ACP_ERROR.SPAWN_FAILED)
    failedConnection.close()

    const large = await pairNew(h, 1, "帧超限", { streamMode: "frame-too-large" })
    addProfile(h, large.pairing.hostId, "frame-large")
    const largeConnection = h.registry.open(h.registry.catalog().agents.get("frame-large")!)!
    const largeError = await rejection(largeConnection.initialize(AbortSignal.timeout(10_000)))
    expect((largeError as AcpError).code).toBe(ACP_ERROR.FRAME_TOO_LARGE)
    largeConnection.close()

    failed.daemon.close()
    large.daemon.close()
  })

  it("主机未登记节点按撤销处理；节点离线报 acp_host_offline", { timeout: 30_000 }, async () => {
    // 工作区里有主机但没有节点登记。
    writeWorkspace(h.registry.configDir, {
      version: 3,
      hosts: [{ id: "hunregistered", ownerId: 1, name: "未登记", kind: "daemon", os: "windows" }],
      profiles: [{ id: "no-node", ownerId: 1, name: "无节点助手", preset: "zcode", hostId: "hunregistered", cwd: windowsFixturePath(h.registry.configDir) }],
    })
    const noNodeError = thrown(() => h.registry.open(h.registry.catalog().agents.get("no-node")!))
    expect((noNodeError as AcpError).code).toBe(ACP_ERROR.HOST_REVOKED)

    const offline = await pairNew(h, 2, "离线主机")
    addProfile(h, offline.pairing.hostId, "offline-open")
    offline.daemon.close()
    await waitUntil(() => !h.service.hub!.isOnline(h.service.nodes.byHost(offline.pairing.hostId)!.nodeId), 5_000, "节点离线")
    const offlineError = thrown(() => h.registry.open(h.registry.catalog().agents.get("offline-open")!))
    expect((offlineError as AcpError).code).toBe(ACP_ERROR.HOST_OFFLINE)

    h.service.revoke(offline.pairing.hostId)
    const revokedError = thrown(() => h.registry.open(h.registry.catalog().agents.get("offline-open")!))
    expect((revokedError as AcpError).code).toBe(ACP_ERROR.HOST_REVOKED)
  })
})

describe("升级", () => {
  let dir: string
  let h: DaemonHarness
  let hostId = ""
  let daemon: FakeDaemon

  beforeAll(async () => {
    dir = tempDir("upgrade")
    h = await startDaemonHarness({
      configDir: path.join(dir, "eabot_config"),
      release: { version: "0.2.0", bytes: Buffer.alloc(600 * 1024, 3) },
    })
  })
  afterAll(async () => {
    daemon?.close()
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("在线节点发起升级时推迟模型探测，新版本连上后恢复探测", { timeout: 30_000 }, async () => {
    const paired = await pairNew(h, 1, "升级电脑", { autoPong: false })
    hostId = paired.pairing.hostId
    daemon = paired.daemon
    expect(viewsOf(h)[hostId]?.update).toBeNull()
    expect(viewsOf(h)[hostId]?.upgrade).toBeNull()

    addProfile(h, hostId, "catalog-helper")
    const probe = () => h.registry.open(h.registry.catalog().agents.get("catalog-helper")!, { probe: true })
    const markers: Buffer[] = []
    daemon.ws.on("ping", data => { if (data.length) markers.push(data) })
    h.service.upgrade(hostId)
    const offer = await daemon.waitFor<Extract<PlatformFrame, { t: "update.offer" }>>((frame) => frame.t === "update.offer")
    expect(offer.version).toBe("0.2.0")
    const busy = thrown(() => h.service.upgrade(hostId))
    expectDaemonError(busy, 409, "daemon_busy")

    daemon.send({ t: "update.accept", version: offer.version })
    // 模型目录恰好在最后一块到达时同步，不能让探测占用升级所需的空闲窗口。
    for (let i = 0; i < 3; i++) {
      await waitUntil(() => markers.length > i)
      if (i === 2) expect(thrown(probe)).toMatchObject({ code: ACP_ERROR.HOST_BUSY })
      daemon.ws.pong(markers[i]!)
    }
    await daemon.waitFor((frame) => frame.t === "update.done")
    expect(daemon.frames.some(frame => frame.t === "stream.open")).toBe(false)
    daemon.send({ t: "update.applied", version: offer.version })
    // update.applied 只表示文件已替换：状态停在 applying，等新版本进程连上来确认。
    await waitUntil(() => viewsOf(h)[hostId]?.upgrade?.state === "applying", 5_000, "等待新连接确认")
    expect(viewsOf(h)[hostId]?.update).toMatchObject({ state: "applying", version: "0.2.0" })
    expect(viewsOf(h)[hostId]?.upgrade).toMatchObject({ state: "applying", version: "0.2.0", reason: null })

    const upgraded = await FakeDaemon.connect({ url: h.url, token: daemon.paired!.token, daemonVersion: "0.2.0", streamMode: "fail" })
    await upgraded.waitFor((frame) => frame.t === "welcome")
    await waitUntil(() => viewsOf(h)[hostId]?.upgrade?.state === "succeeded", 5_000, "升级完成")
    expect(viewsOf(h)[hostId]?.upgrade).toMatchObject({ state: "succeeded", version: "0.2.0", reason: null })
    // 让新进程回报启动失败，确定探测已到达目标机且测试没有遗留活动流。
    const resumed = probe()!
    await expect(resumed.initialize(AbortSignal.timeout(5_000))).rejects.toMatchObject({ code: ACP_ERROR.SPAWN_FAILED })
    resumed.close()
    upgraded.close()
  })

  it("未连接/未知主机返回 daemon_host_offline", () => {
    const error = thrown(() => h.service.upgrade("hffffffffffff"))
    expectDaemonError(error, 409, "daemon_host_offline")
  })

  it("安装包被移除后升级返回 daemon_release_unavailable", { timeout: 30_000 }, async () => {
    unlinkSync(path.join(h.releaseDir, DAEMON_RELEASE_FILE))
    expect(h.service.info().release).toBeNull()
    const error = thrown(() => h.service.upgrade(hostId))
    expectDaemonError(error, 409, "daemon_release_unavailable")
  })
})

describe("升级：已是最新版本", () => {
  let dir: string
  let h: DaemonHarness

  beforeAll(async () => {
    dir = tempDir("up-to-date")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })
  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("Daemon 版本等于平台安装包版本时报 daemon_up_to_date", { timeout: 30_000 }, async () => {
    const paired = await pairNew(h, 1, "最新电脑", { daemonVersion: "0.1.0" })
    const error = thrown(() => h.service.upgrade(paired.pairing.hostId))
    expectDaemonError(error, 409, "daemon_up_to_date")
    paired.daemon.close()
  })
})

describe("未启用 Daemon 接入", () => {
  let dir: string

  beforeAll(() => { dir = tempDir("disabled") })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  function disabledService(): AcpDaemonService {
    const registry = new AcpRegistry(path.join(dir, "eabot_config"))
    const secrets = new AcpSecretStore(path.join(dir, "eabot_config"), { key: TEST_MASTER_KEY })
    return new AcpDaemonService({
      registry, listen: null, downloadOrigin: DOWNLOAD_ORIGIN, secrets, protector: plainProtector,
    })
  }

  it("info 与固定不可用信息一致，配对与升级明确不可用", () => {
    const service = disabledService()
    expect(service.hub).toBeNull()
    expect(service.info()).toEqual(DAEMON_UNAVAILABLE_INFO)
    expect(service.releaseBytes()).toBeNull()
    const error = thrown(() => service.createPairing(1, { name: "电脑" }))
    expectDaemonError(error, 503, "daemon_disabled")
    expect((error as Error).message).toContain("电脑接入")
  })

  it("未开通、缺安装包与证书不可用的说明都指向平台部署负责人，而不是后台的管理员账号", () => {
    // 开通接入、构建安装包、检查证书是平台所在主机的部署事项；管理员账号只管平台账号和用户反馈，改不了这些。
    const service = disabledService()
    const reason = service.info().disabledReason
    expect(reason).toBe("平台尚未开通电脑接入，需由平台部署负责人配置 Daemon 接入并重启服务")
    expect((thrown(() => service.createPairing(1, { name: "电脑" })) as Error).message).toBe(reason)
    expect(DAEMON_DOWNLOAD_UNAVAILABLE).toBe("Daemon 安装包不可用，请联系平台部署负责人")
    for (const text of [reason, DAEMON_DOWNLOAD_UNAVAILABLE]) {
      expect(text).toContain("平台部署负责人")
      expect(text).not.toContain("管理员")
    }
    // 守卫整份源码：以后再给电脑接入加提示，也不能把普通成员支去帮不上的「管理员」那里。
    for (const file of ["agent/acp/daemon-service.ts", "admin/acp-daemon.ts"]) {
      const source = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", file), "utf8")
      expect(source, file).not.toContain("联系管理员")
    }
  })

  it("setDefault 在工作区缺失时返回 409 acp_workspace_stale", () => {
    const service = disabledService()
    expect(service.setDefault("habcdef01234", true, "rev")).toMatchObject({
      ok: false, status: 409, code: "acp_workspace_stale",
    })
  })
})

describe("安装包字节缓存与下载准入", () => {
  let dir: string
  let h: DaemonHarness
  let clock: Date

  beforeAll(async () => {
    dir = tempDir("download")
    clock = new Date("2026-06-01T00:00:00.000Z")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config"), now: () => clock })
  })
  afterAll(async () => {
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("校验通过的字节只读一次盘：同一次发布反复取字节不再整包读取", () => {
    const first = h.service.releaseBytes()
    expect(first).not.toBeNull()
    const reads = releaseReads.count
    expect(h.service.releaseBytes()?.equals(first!)).toBe(true)
    expect(h.service.releaseBytes()?.equals(first!)).toBe(true)
    expect(releaseReads.count).toBe(reads)
  })

  it("安装包被换成同长度坏文件后 release 与字节都不可用，换回正确文件后恢复", () => {
    const exe = path.join(h.releaseDir, "smbot-daemon.exe")
    const original = readFileSync(exe)
    writeFileSync(exe, randomBytes(original.length))
    const tampered = new Date(clock.getTime() + 60_000)
    utimesSync(exe, tampered, tampered)
    expect(h.service.info().release).toBeNull()
    expect(h.service.releaseBytes()).toBeNull()

    writeFileSync(exe, original)
    const restored = new Date(clock.getTime() + 120_000)
    utimesSync(exe, restored, restored)
    expect(h.service.releaseBytes()?.equals(original)).toBe(true)
  })

  it("同时进行的下载超过上限返回 429，释放后恢复", () => {
    const admissions = Array.from({ length: 8 }, () => h.service.beginDownload("10.0.0.1"))
    expect(admissions.every((admission) => admission.ok)).toBe(true)
    const busy = h.service.beginDownload("10.0.0.2")
    expect(busy.ok).toBe(false)
    expect(busy.ok ? null : busy.status).toBe(429)
    expect(busy.ok ? "" : busy.error).toContain("请求过多")
    for (const admission of admissions) if (admission.ok) admission.release()
    const next = h.service.beginDownload("10.0.0.2")
    expect(next.ok).toBe(true)
    if (next.ok) next.release()
  })

  it("同一来源一分钟内超过 10 次返回 429，窗口过后恢复", () => {
    for (let index = 0; index < 10; index += 1) {
      const admission = h.service.beginDownload("10.0.0.9")
      expect(admission.ok).toBe(true)
      if (admission.ok) admission.release()
    }
    const limited = h.service.beginDownload("10.0.0.9")
    expect(limited.ok).toBe(false)
    expect(limited.ok ? "" : limited.error).toContain("过于频繁")

    clock = new Date(clock.getTime() + 60_001)
    const next = h.service.beginDownload("10.0.0.9")
    expect(next.ok).toBe(true)
    if (next.ok) next.release()
  })
})

describe("节点登记文件损坏", () => {
  it("服务可构造、info 给出原因、助手按离线处理、配对与升级返回 daemon_disabled", async () => {
    const dir = tempDir("corrupt-nodes")
    const configDir = path.join(dir, "eabot_config")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(path.join(configDir, "acp-nodes.json"), "{broken", "utf8")
    const h = await startDaemonHarness({ configDir })
    try {
      const info = h.service.info()
      expect(info).toMatchObject({ enabled: false, pairingEnabled: false })
      expect(info.disabledReason).toContain("acp-nodes.json")
      expect(info.disabledReason).toContain("重新配对")
      expect(h.service.nodes.corruptReason).not.toBeNull()
      expect(h.service.nodes.list()).toEqual([])
      expect(h.service.nodes.signingAvailable()).toBe(false)

      const pairing = thrown(() => h.service.createPairing(1, { name: "电脑" }))
      expectDaemonError(pairing, 503, "daemon_disabled")
      const upgrade = thrown(() => h.service.upgrade("habcdef01234"))
      expectDaemonError(upgrade, 503, "daemon_disabled")
      // 损坏文件不得被空登记覆盖，保留给管理员恢复或重新配对。
      expect(readFileSync(path.join(configDir, "acp-nodes.json"), "utf8")).toBe("{broken")

      writeWorkspace(configDir, {
        version: 3,
        hosts: [{ id: "hunpaired", ownerId: 1, name: "未登记电脑", kind: "daemon", os: "windows" }],
        profiles: [{ id: "corrupt-helper", ownerId: 1, name: "助手", preset: "zcode", hostId: "hunpaired", cwd: windowsFixturePath(configDir) }],
      })
      const agent = h.registry.catalog().agents.get("corrupt-helper")!
      const error = thrown(() => h.registry.open(agent))
      expect((error as AcpError).code).toBe(ACP_ERROR.HOST_OFFLINE)
    } finally {
      await h.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("升级：有活动流时拒绝", () => {
  let dir: string
  let h: DaemonHarness
  let daemon: FakeDaemon | null = null

  beforeAll(async () => {
    dir = tempDir("upgrade-busy")
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })
  afterAll(async () => {
    daemon?.close()
    await h?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("有助手流在运行时升级返回 daemon_busy", { timeout: 30_000 }, async () => {
    const paired = await pairNew(h, 1, "忙碌电脑", { streamMode: "hold" })
    daemon = paired.daemon
    addProfile(h, paired.pairing.hostId, "busy-helper")
    const connection = h.registry.open(h.registry.catalog().agents.get("busy-helper")!)!
    const error = thrown(() => h.service.upgrade(paired.pairing.hostId))
    expectDaemonError(error, 409, "daemon_busy")
    expect((error as Error).message).toContain("正忙")
    connection.close()
  })
})

it("同时刷新多级工作空间时按节点串行，单个目录失败不影响后续读取", async () => {
  const dir = tempDir("workspace")
  const h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  try {
    const seen: string[] = []
    const { pairing, daemon } = await pairNew(h, 1, "文件电脑", {
      onRpc: (_, params) => {
        const name = (params as { path: string }).path
        seen.push(name)
        return name === "bad" ? { ok: false, code: DAEMON_RPC_ERROR.FAILED } : { ok: true, result: { entries: [] } }
      },
    })
    try {
      const results = await Promise.allSettled(["", "bad", "docs", "docs/sub"].map(path =>
        h.service.workspace(pairing.hostId, { root: "C:\\project", path, action: "list", offset: 0 })))
      expect(seen).toEqual(["", "bad", "docs", "docs/sub"])
      expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"])
    } finally { daemon.close() }
  } finally {
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it("工作区队列和迟到结果都不能穿过重新配对的代次边界", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "acp-queue-"))
  const h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  try {
    const { pairing } = await pairNew(h, 1, "旧电脑")
    const host = pairing.hostId
    const input = { root: "C:\\demo", path: "a", action: "read" as const, offset: 0 }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const rpc = vi.spyOn(h.service.hub!, "rpc").mockImplementationOnce(async () => {
      await gate
      return { size: 100 }
    })
    const results = Promise.allSettled([h.service.workspace(host, input),
      h.service.workspace(host, { ...input, action: "save" })])
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
    await rePair(h, 1, host, { onRpc: () => ({ ok: true, result: { size: 100 } }) })
    release()
    expect((await results).map(r => r.status)).toEqual(["rejected", "rejected"])
    expect(rpc).toHaveBeenCalledTimes(1)
    await expect(h.service.workspace(host, input)).resolves.toMatchObject({ size: 100 })
  } finally {
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it("V2 工作区同时读两项，写入按到达顺序独占，后来的读不能插队", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "acp-fair-"))
  const h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  const gates: Array<() => void> = []
  try {
    const { pairing } = await pairNew(h, 1, "队列测试")
    const hub = h.service.hub!
    const status = hub.nodeStatus(h.service.nodes.byHost(pairing.hostId)!.nodeId)
    vi.spyOn(hub, "nodeStatus").mockReturnValue({ ...status, hello: { ...status.hello!, controlV2: true } })
    const started: string[] = []
    vi.spyOn(hub, "rpc").mockImplementation(async (_, _method, params) => {
      started.push(String("path" in params && params.path))
      await new Promise<void>(resolve => { gates.push(resolve) })
      return { size: 10 }
    })
    const tasks = ["a","b","write","c","d"].map(name => h.service.workspace(pairing.hostId, {
      root: "C:\\synthetic", path: name, action: name === "write" ? "upload" : "read", offset: 0,
    }))
    await vi.waitFor(() => expect(started).toEqual(["a","b"]))
    gates[1]!()
    await tasks[1]
    expect(started).toEqual(["a","b"])
    gates[0]!()
    await vi.waitFor(() => expect(started).toEqual(["a","b","write"]))
    gates[2]!()
    await vi.waitFor(() => expect(started).toEqual(["a","b","write","c","d"]))
    gates[3]!()
    gates[4]!()
    expect(await Promise.all(tasks)).toHaveLength(5)
  } finally {
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
