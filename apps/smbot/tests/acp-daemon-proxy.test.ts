import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it } from "vitest"
import { daemonProxyClient, resolveDaemonProxy } from "../src/agent/acp/daemon-proxy.js"
import { startDaemonHarness } from "./fixtures/daemon-harness.js"
import { FakeDaemon } from "./fixtures/fake-daemon.js"
import { DAEMON_CLOSE } from "../src/agent/acp/daemon-protocol.js"

const env = {
  SMBOT_WEKNORA_HTTPS_PROXY_IP: "127.0.0.1",
  SMBOT_WEKNORA_HTTPS_PROXY_ORIGIN: "https://site.example",
}
const headers = { host: "site.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.17" }

it("只信任完整配置的代理，不用请求头构造安装地址，客户端按代理写入的最后一跳区分", () => {
  expect(resolveDaemonProxy({})).toBeNull()
  expect(resolveDaemonProxy({ ...env, SMBOT_DAEMON_HTTPS_PROXY_IP: "127.0.0.1" })).toBeNull()
  for (const origin of ["http://site.example", "https://site.example/path", "https://x@site.example", "https://bad'host"]) {
    expect(resolveDaemonProxy({ ...env, SMBOT_WEKNORA_HTTPS_PROXY_ORIGIN: origin })).toBeNull()
  }
  const proxy = resolveDaemonProxy(env)
  const client = (peer: string, overrides = {}) => daemonProxyClient(proxy, {
    socket: { remoteAddress: peer }, headers: { ...headers, ...overrides },
  })
  expect(client("192.0.2.8")).toBeNull()
  expect(client("127.0.0.1", { "x-forwarded-for": "spoofed" })).toBeNull()
  expect(client("127.0.0.1", { "x-forwarded-for": "192.0.2.33, 192.0.2.17" })).toBe("192.0.2.17")
})

it("同域下载与接入，拒绝伪造代理、浏览器和重放，跨入口重连共享节点归属与撤销", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-proxy-"))
  const h = await startDaemonHarness({ configDir: path.join(dir, "eabot_config"), proxy: resolveDaemonProxy(env)! })
  const ui = createServer()
  ui.on("upgrade", h.service.proxyUpgrade)
  const clients: FakeDaemon[] = []
  try {
    writeFileSync(path.join(h.releaseDir, "smbot-daemon.cjs"), "process.exit(0)")
    await new Promise<void>(resolve => ui.listen(0, "127.0.0.1", resolve))
    const address = ui.address()
    if (!address || typeof address === "string") throw Error("listener")
    const url = "ws://127.0.0.1:" + address.port + "/api/daemon/ws"
    const pair = h.service.createPairing(1, { name: "测试电脑" })
    expect(pair.serverUrl).toBe("wss://site.example")
    expect(pair.pin).toBeNull()
    for (const command of [pair.installCommand, pair.posixCommand]) {
      expect(command).toContain("https://site.example/api/daemon/download")
      expect(command).toContain("--server 'wss://site.example'")
      expect(command).toContain("--public-tls")
      expect(command).not.toContain("--pin")
    }
    const badHeaders: Record<string, string>[] = [{ host: "untrusted.example" }, { "x-forwarded-proto": "http" }, { origin: "https://site.example" }, { cookie: "test" }]
    for (const bad of badHeaders) {
      await expect(FakeDaemon.connect({ url, pairCode: pair.pairingCode, proxyHeaders: { ...headers, ...bad } })).rejects.toThrow()
    }
    const concurrent = Array.from({ length: 12 }, (_, i) => h.service.createPairing(i + 2, { name: "电脑" + i }))
    await Promise.all(concurrent.map(async (item, i) => {
      const peer = await FakeDaemon.connect({ url, pairCode: item.pairingCode,
        proxyHeaders: { ...headers, "x-forwarded-for": "192.0.2." + (i + 30) } })
      clients.push(peer)
      await peer.waitFor(f => f.t === "welcome")
      expect(h.registry.workspace.read().hosts.find(host => host.id === item.hostId)?.ownerId).toBe(i + 2)
    }))
    expect(new Set(clients.map(c => c.welcome?.nodeId)).size).toBe(concurrent.length)
    const first = await FakeDaemon.connect({ url, pairCode: pair.pairingCode, proxyHeaders: headers })
    clients.push(first)
    await first.waitFor(f => f.t === "welcome")
    const replay = await FakeDaemon.connect({ url, pairCode: pair.pairingCode, proxyHeaders: headers })
    clients.push(replay)
    expect((await replay.waitClosed()).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
    const second = await FakeDaemon.connect({ url: h.url, token: first.paired!.token })
    clients.push(second)
    await second.waitFor(f => f.t === "welcome")
    expect((await first.waitClosed()).code).toBe(DAEMON_CLOSE.REPLACED)
    expect(second.welcome!.nodeId).toBe(first.welcome!.nodeId)
    h.service.revoke(pair.hostId)
    await second.waitClosed()
    const revoked = await FakeDaemon.connect({ url, token: first.paired!.token, proxyHeaders: headers })
    clients.push(revoked)
    expect((await revoked.waitClosed()).code).toBe(DAEMON_CLOSE.UNAUTHORIZED)
  } finally {
    for (const c of clients) c.close()
    await h.close()
    ui.close()
    rmSync(dir, { force: true, recursive: true })
  }
})
