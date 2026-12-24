/**
 * Daemon 通道端到端冒烟：真实接入监听 + 假 Daemon（回环 WebSocket）+ 本机假 ACP agent，
 * 验证配对、工作区落盘、经流启动 agent 并完成一次 ACP 会话。
 */
import { mkdtempSync, readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { FakeDaemon } from "./fixtures/fake-daemon.js"
import { FAKE_AGENT_SCRIPT } from "./fixtures/fake-daemon.js"
import { startDaemonHarness, writeWorkspace, type DaemonHarness } from "./fixtures/daemon-harness.js"

describe("Daemon 通道冒烟", () => {
  let dir: string
  let h: DaemonHarness
  let daemon: FakeDaemon
  const system = { name: process.platform === "win32" ? "windows" as const : process.platform === "darwin" ? "macos" as const : "linux" as const, release: "1.2.3", arch: process.arch }

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-smoke-"))
    h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config") })
  })

  afterAll(async () => {
    daemon?.close()
    await h?.close()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it("配对后主机进入工作区，并能经流完成 ACP 会话", { timeout: 30_000 }, async () => {
    const pairing = h.service.createPairing(1, { name: "我的工作电脑" })
    expect(pairing.installCommand).toContain(`--pair '${pairing.pairingCode}'`)
    expect(pairing.pin).toBeNull()
    daemon = await FakeDaemon.connect({ url: h.url, os: system, pairCode: pairing.pairingCode, computerName: "SMOKE-PC" })
    await daemon.waitFor((frame) => frame.t === "welcome")
    expect(daemon.paired?.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(h.service.pairingStatus(pairing.pairingCode).state).toBe("paired")
    const saved = JSON.parse(readFileSync(path.join(h.registry.configDir, "acp-workspace.json"), "utf8"))
    expect(saved.version).toBe(3)
    expect(saved.hosts).toEqual([expect.objectContaining({ id: pairing.hostId, ownerId: 1, name: "我的工作电脑", kind: "daemon", os: system.name })])
    expect(h.service.nodeViews(h.registry.workspace.read().hosts)[pairing.hostId]).toMatchObject({ state: "online", computerName: "SMOKE-PC", os: expect.stringContaining("1.2.3") })

    const revision = h.registry.workspace.read().revision
    writeWorkspace(h.registry.configDir, {
      version: 3,
      hosts: [{ id: pairing.hostId, ownerId: 1, name: "我的工作电脑", kind: "daemon", os: system.name }],
      profiles: [{ id: "helper", ownerId: 1, name: "合成助手", preset: "zcode", hostId: pairing.hostId, cwd: dir }],
    })
    const agent = h.registry.catalog().agents.get("helper")!
    expect(agent.nodeGeneration).toBe(1)
    const connection = h.registry.open(agent)
    expect(connection).not.toBeNull()
    const signal = AbortSignal.timeout(20_000)
    await connection!.initialize(signal)
    const sessionId = await connection!.newSession(signal)
    const result = await connection!.prompt(sessionId, "你好", signal)
    expect(JSON.stringify(result)).toContain("你好")
    connection!.close()
    expect(revision).not.toBe(h.registry.workspace.read().revision)
  })

  it("同一令牌重连后仍是同一节点，旧连接被替代", { timeout: 30_000 }, async () => {
    const token = daemon.paired!.token
    const second = await FakeDaemon.connect({ url: h.url, os: system, token })
    await second.waitFor((frame) => frame.t === "welcome")
    expect((await daemon.waitClosed()).code).toBe(4002)
    expect(second.welcome?.nodeId).toBe(daemon.welcome?.nodeId)
    second.close()
  })
})
