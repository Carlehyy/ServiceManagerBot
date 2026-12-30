import { randomUUID } from "node:crypto"
import { it, expect, vi } from "vitest"
import { CommandChannel } from "../src/command-channel.js"
import { CommandHistory } from "../../smbot/src/agent/acp/daemon-telemetry.js"

it("旧序号在 512 个新指令之后仍然无效，断线前的指令不能被新连接接受", () => {
  const session = randomUUID()
  const channel = new CommandChannel(session, 100000)
  const first = { session, seq: 1, issuedAt: 100000, expiresAt: 110000 }
  const id = randomUUID()
  for (let seq = 1; seq <= 1200; seq++) {
    expect(channel.admit(seq === 1 ? id : randomUUID(), { ...first, seq })).toMatchObject({ expired: false })
  }
  expect(channel.admit(id, first)).toBeUndefined()
  expect(channel.admit(randomUUID(), first)).toBeUndefined()
  expect(new CommandChannel(randomUUID(), 100000).admit(id, first)).toBeUndefined()
})

it("过期、未来和休眠后时钟不一致的命令都不能执行", () => {
  const session = randomUUID()
  const channel = new CommandChannel(session, 100000)
  expect(channel.admit(randomUUID(), { session, seq: 1, issuedAt: 80000, expiresAt: 100000 })).toMatchObject({ expired: true })
  expect(channel.admit(randomUUID(), { session, seq: 2, issuedAt: 110000, expiresAt: 120000 })).toMatchObject({ expired: true })
  const wall = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30000)
  try {
    expect(channel.admit(randomUUID(), { session, seq: 3, issuedAt: 100000, expiresAt: 110000 })).toBe("resync")
  } finally { wall.mockRestore() }
})

it("指令摘要有节点和时间上限；挤出采样记录不能绕过频率限制", () => {
  const history = new CommandHistory()
  history.begin("a", 1, "refreshTelemetry", 1000)
  for (let i = 0; i < 40; i++) history.begin("a", 1, "inspect", 1000 + i)
  expect(history.list("a", 1, 2000)).toHaveLength(8)
  expect(history.cooling("a", 1, 3999)).toBe(true)
  expect(history.cooling("a", 1, 4000)).toBe(false)
  expect(history.list("a", 2, 2000)).toEqual([])
  for (let i = 0; i < 512; i++) history.begin(String(i), 1, "install", 1000)
  expect(history.list("a", 1, 2000)).toEqual([])
  history.sweep(1801000)
  expect(history.list("511", 1, 2000)).toEqual([])
})

it("合并周期性 OpenBot 查询，保留失败、写操作和人工采样", () => {
  const history = new CommandHistory()
  history.begin("a", 1, "refreshTelemetry", 1000).state = "succeeded"
  history.begin("a", 1, "openbot", 1001).state = "succeeded"
  history.begin("a", 1, "openbot", 1002, true).state = "failed"
  for (let i = 0; i < 30; i++) history.begin("a", 1, "openbot", 1010 + i, true).state = "succeeded"
  expect(history.list("a", 1, 2000).map(row => row.sentAt)).toEqual([1039, 1002, 1001, 1000])
})
