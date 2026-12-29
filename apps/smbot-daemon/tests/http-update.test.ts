import "./fixtures/private-env.js"
import { createHash } from "node:crypto"
import { createServer } from "node:https"
import { once } from "node:events"
import { DaemonClient } from "../src/client.js"
import { UpdateManager } from "../src/update.js"
import { silentLogger } from "../src/log.js"
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { it, expect } from "vitest"
import { startDaemonHarness } from "../../smbot/tests/fixtures/daemon-harness.js"
import { FakeDaemon } from "../../smbot/tests/fixtures/fake-daemon.js"
import { HttpUpdate, staticProxy } from "../src/http-update.js"
import { parseServerAddress } from "../src/transport.js"

it.each(["windows", "macos", "linux"] as const)(
  "%s 离线升级只接受本机本次签名发布，停用或撤销后不能安装",
  async (name) => {
    const dir = mkdtempSync(path.join(tmpdir(), "http-upgrade-"))
    const windows = Buffer.alloc(1617, 8)
    const posix = Buffer.alloc(2459, 17)
    const version = "0.30.0"
    const h = await startDaemonHarness({
      secure: true,
      configDir: path.join(dir, "config"),
      release: { version, bytes: windows },
    })
    try {
      writeFileSync(path.join(h.releaseDir, "smbot-daemon.cjs"), posix)
      writeFileSync(
        path.join(h.releaseDir, "release-posix.json"),
        JSON.stringify({
          version,
          size: posix.length,
          sha256: createHash("sha256").update(posix).digest("hex"),
        }),
      )
      const pairing = h.service.createPairing(1, { name: "合成升级节点" })
      const d = await FakeDaemon.connect({
        url: h.url,
        pairCode: pairing.pairingCode,
        tls: { ca: h.tls!.cert },
        os: { name, arch: "x64", release: "1" },
        daemonVersion: "0.29.0",
      })
      await d.waitFor((f) => f.t === "welcome")
      const args = {
        endpoint: parseServerAddress(pairing.serverUrl),
        authorization: "Bearer " + d.paired!.token,
        pin: pairing.pin!,
        version: "0.29.0",
      }
      const signal = AbortSignal.timeout(12000)
      const http = await HttpUpdate.connect(args, name)
      expect((await http.control("check", signal)).offer).toBeUndefined()
      d.close()
      await d.waitClosed()
      const views = () => h.service.nodeViews(h.registry.workspace.read().hosts)[pairing.hostId]!
      const wrongOs = await HttpUpdate.connect(args, name === "windows" ? "linux" : "windows")
      await expect(wrongOs.control("check", signal)).rejects.toThrow()
      await expect(HttpUpdate.connect({ ...args, pin: "0".repeat(64) }, name)).rejects.toThrow()
      const newer = await HttpUpdate.connect({ ...args, version: "0.31.0" }, name)
      expect((await newer.control("check", signal)).offer).toBeUndefined()
      const manifest = await http.control("check", signal)
      expect(views().state).toBe("offline")
      const lastSeenAt = views().lastSeenAt
      const id = String(manifest.transferId)
      const bytes = name === "windows" ? windows : posix
      expect(manifest.offer).toMatchObject({
        version,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      })
      await expect(http.download("wrong", bytes.length, signal, () => {})).rejects.toThrow()
      await expect(http.control("install", signal, id, bytes.length)).rejects.toThrow()
      const downloaded = await http.download(id, bytes.length, signal, () => {})
      expect(downloaded.equals(bytes)).toBe(true)
      await http.control("progress", signal, id, 1024)
      expect(views()).toMatchObject({ state: "offline", update: { received: 1024, total: bytes.length } })
      await expect(http.control("install", signal, id, bytes.length - 1)).rejects.toThrow()
      const auto = (value: boolean) =>
        expect(
          h.service.setPreference(pairing.hostId, value, h.registry.workspace.read().revision, "autoUpgrade").ok,
        ).toBe(true)
      auto(false)
      expect((await http.control("check", signal)).offer).toBeUndefined()
      await expect(http.control("install", signal, id, bytes.length)).rejects.toThrow()
      auto(true)
      const next = (await http.control("check", signal)).transferId as string
      await expect(http.control("install", signal, id, bytes.length)).rejects.toThrow()
      await http.download(next, bytes.length, signal, () => {})
      await http.control("install", signal, next, bytes.length)
      await expect(http.control("complete", signal, next, bytes.length, "0.29.0")).rejects.toThrow()
      await http.control("complete", signal, next, bytes.length, version)
      expect(views()).toMatchObject({ state: "offline", daemonVersion: version, upgrade: { state: "succeeded" } })
      expect(views().lastSeenAt).toBe(lastSeenAt)
      h.service.revoke(pairing.hostId)
      await expect(http.control("check", signal)).rejects.toThrow()
    } finally {
      await h.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it("已配对电脑始终收不到 WebSocket 握手时，独立检查、替换并在健康确认后报告成功", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "blocked-ws-"))
  const bytes = Buffer.alloc(64000, 7)
  const h = await startDaemonHarness({
    configDir: path.join(dir, "config"),
    secure: true,
    release: { version: "0.30.0", bytes },
  })
  const phases: string[] = []
  const server = createServer({ key: h.tls!.key, cert: h.tls!.cert }, (req, res) => {
    if (req.url === "/api/daemon/poll") return res.writeHead(404).end() // Legacy platform
    phases.push(String(req.headers["x-smbot-phase"]))
    h.service.httpUpdate(req, res, true)
  })
  server.on("upgrade", (_req, socket) => {
    phases.push("blocked")
    socket.end("HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n")
  })
  let client: DaemonClient | undefined
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const addr = server.address()
    if (!addr || typeof addr === "string") throw Error("unavailable")
    const pairing = h.service.createPairing(1, { name: "合成离线节点" })
    const d = await FakeDaemon.connect({ url: h.url, tls: { ca: h.tls!.cert }, pairCode: pairing.pairingCode })
    await d.waitFor((f) => f.t === "welcome")
    d.close()
    await d.waitClosed()
    const file = path.join(dir, "smbot-daemon.cjs")
    writeFileSync(file, "old")
    client = new DaemonClient({
      platform: "win32",
      version: "0.29.0",
      computerName: "test",
      log: silentLogger,
      endpoint: parseServerAddress("wss://127.0.0.1:" + addr.port),
      pin: pairing.pin!,
      authorization: "Bearer " + d.paired!.token,
      turns: { home: dir, nodeId: d.welcome!.nodeId },
      launch: async () => {
        throw Error("unexpected launch")
      },
      runner: async () => {
        throw Error("unexpected command")
      },
      replacementReady: async (version) => version === "0.30.0" && readFileSync(file).equals(bytes),
      // Use the script installer in a temp directory, never spawn a real binary.
      createUpdateManager: (send, hasActiveStreams, onRetire) =>
        new UpdateManager({
          posix: true,
          exeDir: dir,
          currentVersion: "0.29.0",
          log: silentLogger,
          send,
          hasActiveStreams,
          onRetire,
          healthConfirmDelayMs: 20,
          rollbackTimeoutMs: 800,
          spawnReplacement: () => ({ exitCode: null, signalCode: null, kill: () => true }),
        }),
    })
    const timeout = setTimeout(() => client?.stop(), 4000)
    try {
      expect(await client.run()).toBe("replaced")
    } finally {
      clearTimeout(timeout)
    }
    expect(phases.filter((p) => p !== "progress")).toEqual(["blocked", "check", "download", "install", "complete"])
    const views = h.service.nodeViews(h.registry.workspace.read().hosts)
    expect(views[pairing.hostId]).toMatchObject({
      state: "offline",
      daemonVersion: "0.30.0",
      upgrade: { state: "succeeded" },
    })
  } finally {
    client?.stop()
    server.close()
    server.closeAllConnections()
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it("系统代理遵守通配符和端口排除列表", () => {
  const url = new URL("https://updates.example.test/")
  const env = { HTTPS_PROXY: "http://127.0.0.1:50001" }
  expect(staticProxy(url, { ...env, NO_PROXY: "*.example.test:443" })).toBe("")
  expect(staticProxy(url, { ...env, NO_PROXY: "updates.example.test:8443" })).toBe(env.HTTPS_PROXY)
  expect(staticProxy(url, { ...env, no_proxy: "*" })).toBe("")
})
