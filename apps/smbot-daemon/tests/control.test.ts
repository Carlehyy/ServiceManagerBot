/**
 * 控制管道：令牌校验、stop/status 指令、单实例锁。
 * 管道名用临时目录 + 随机后缀，不碰真实的 `smbot-daemon-<hash>` 管道。
 */
import { randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ControlServer, createControlToken, isNotRunning, requestControl } from "../src/control.js"
import { silentLogger } from "../src/log.js"

const servers: ControlServer[] = []
const TOKEN = createControlToken()

function pipeName(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\smbot-daemon-test-${randomBytes(6).toString("hex")}`
    : path.join(os.tmpdir(), `smbot-daemon-test-${randomBytes(6).toString("hex")}.sock`)
}

async function start(overrides: { token?: string; onStop?: () => void } = {}): Promise<{ server: ControlServer; name: string; stopped: string[] }> {
  const name = pipeName()
  const stopped: string[] = []
  const server = new ControlServer({
    pipeName: name,
    token: overrides.token ?? TOKEN,
    log: silentLogger,
    status: () => ({ paired: true, running: true }),
    onStop: () => {
      stopped.push("stop")
      overrides.onStop?.()
    },
  })
  await server.listen()
  servers.push(server)
  return { server, name, stopped }
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

describe("ControlServer", () => {
  it("status 返回注入的状态", async () => {
    const { name } = await start()
    const result = await requestControl(name, TOKEN, "status")
    expect(result).toEqual({ ok: true, data: { paired: true, running: true } })
  })

  it("ping 返回 pong", async () => {
    const { name } = await start()
    expect(await requestControl(name, TOKEN, "ping")).toEqual({ ok: true, data: { pong: true } })
  })

  it("stop 先回响应再触发退出", async () => {
    const { name, stopped } = await start()
    expect(await requestControl(name, TOKEN, "stop")).toEqual({ ok: true })
    // 响应写完后才触发退出，所以回调晚于 requestControl 的 resolve。
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(stopped).toEqual(["stop"])
  })

  it("令牌不匹配时拒绝", async () => {
    const { name, stopped } = await start()
    const result = await requestControl(name, "0".repeat(64), "stop")
    expect(result.ok).toBe(false)
    expect(result.error).toContain("令牌")
    expect(stopped).toHaveLength(0)
  })

  it("未运行的管道被识别为 daemon_not_running", async () => {
    const result = await requestControl(pipeName(), TOKEN, "status", 1000)
    expect(isNotRunning(result)).toBe(true)
  })

  it("同一名字第二次监听失败（单实例锁）", async () => {
    const { name } = await start()
    const second = new ControlServer({
      pipeName: name,
      token: TOKEN,
      log: silentLogger,
      status: () => ({}),
      onStop: () => {},
    })
    await expect(second.listen()).rejects.toMatchObject({ code: "EADDRINUSE" })
  })
})

describe("createControlToken", () => {
  it("是 32 字节随机十六进制", () => {
    const token = createControlToken()
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(createControlToken()).not.toBe(token)
  })
})
