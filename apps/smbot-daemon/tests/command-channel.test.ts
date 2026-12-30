import { randomUUID } from "node:crypto"
import { it, expect, vi } from "vitest"
import { CommandChannel } from "../src/command-channel.js"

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

it("V2 要求代次准确匹配，错误代次不能推进已接收序号", () => {
  const session = randomUUID()
  const channel = new CommandChannel(session, 10000, 3)
  const id = randomUUID()
  const frame = { session, seq: 1, issuedAt: 10000, expiresAt: 15000 }
  for (const generation of [undefined, null, 0, -1, "3", 3.5, 2, 4])
    expect(channel.admit(id, { ...frame, generation })).toBeUndefined()
  expect(channel.admit(id, { ...frame, generation: 3 })).toMatchObject({ expired: false, receipt: { generation: 3 } })
})
