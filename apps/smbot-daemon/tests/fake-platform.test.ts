/**
 * 假平台自己的回归：close() 不能被「没有人接管的升级连接」卡住。
 * close() 里 wss.close() 会先摘掉 ws 的 upgrade 监听；此后才被处理的升级请求只交给记录鉴权头的监听，
 * 而Node 在交出升级请求时会摘掉自己在 socket 上的 end/close/timeout 监听。对端接着关掉发送侧，这条连接就成了
 * 半开状态，没有任何超时，server.close() 会一直等它。
 */
import { randomInt } from "node:crypto"
import net from "node:net"
import { it } from "vitest"
import { DAEMON_PROTOCOL_VERSION } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { DaemonClient } from "../src/client.js"
import { silentLogger } from "../src/log.js"
import type { CommandRunner } from "../src/rpc.js"
import { parseServerAddress } from "../src/transport.js"
import { startFakePlatform } from "./helpers/fake-platform.js"

/** 真卡住时是无限等待；这里只拦「明显挂住」。 */
const HANG_MS = 5_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等关闭完成；超时抛错而不是让用例挂到全局超时，报错里带上说明。 */
async function closeWithin(promise: Promise<void>, message: string): Promise<void> {
  let watchdog: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error(message)), HANG_MS)
      }),
    ])
  } finally {
    clearTimeout(watchdog)
  }
}

it("ws 监听摘掉之后才到达的升级请求不会被留成半开连接", { timeout: 30_000 }, async () => {
  const platform = await startFakePlatform()
  const raw = net.connect(platform.port, "127.0.0.1")
  // 服务端收尾时会断开这条连接；对端表现为连接被重置，这里不让它变成未捕获异常。
  raw.on("error", () => {})
  await new Promise<void>((resolve, reject) => {
    raw.once("connect", () => resolve())
    raw.once("error", reject)
  })
  // 等服务端把这条连接接进来（回环上随后几轮事件循环内就会 accept）。
  await sleep(50)

  // 同一同步段里先开始关闭（此刻 ws 的 upgrade 监听已经摘掉），再发出升级请求并关掉发送侧。
  const closing = platform.close()
  raw.end(
    "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
  )
  await closeWithin(closing, "关闭时仍在途的升级请求把 platform.close() 卡住了")
})

it("Daemon 重连请求在途时关闭假平台，重复足够多次都不会卡住", { timeout: 60_000 }, async () => {
  // 不开任何流：这一用例只关心连接层的收尾。
  const runner: CommandRunner = async () => ({ code: 0, stdout: "", stderrBytes: 0, timedOut: false, overflowed: false })
  for (let round = 0; round < 150; round++) {
    const platform = await startFakePlatform()
    const client = new DaemonClient({
      endpoint: parseServerAddress(platform.url),
      authorization: "Bearer test-token",
      pin: "0".repeat(64),
      version: "0.1.0",
      computerName: "TEST-PC",
      log: silentLogger,
      runner,
      launch: async () => ({ file: process.execPath, args: [process.execPath], env: {} }),
      reconnect: { initialDelayMs: 5, maxDelayMs: 20, jitter: 0 },
    })
    const running = client.run()
    const peer = await platform.nextPeer()
    await peer.waitFor("hello")
    peer.send({ t: "welcome", protocol: DAEMON_PROTOCOL_VERSION, nodeId: "node-1", generation: 1, serverTime: Date.now(), updateKey: "", release: null })
    const deadline = Date.now() + HANG_MS
    while (!client.isOnline) {
      if (Date.now() > deadline) throw new Error(`第 ${round} 轮没有上线`)
      await sleep(2)
    }

    // 平台关掉连接后 Daemon 按退避重连；紧接着 stop()，重连的升级请求可能已经发出、还没被处理。
    peer.closeWith(4003, "shutdown")
    await sleep(randomInt(0, 24))
    client.stop("stopped")
    await running
    await closeWithin(platform.close(), `第 ${round} 轮 platform.close() ${HANG_MS / 1000} 秒内没有完成`)
  }
})
