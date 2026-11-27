import { describe, expect, it } from "vitest"
import { GatewayClient } from "../src/gateway/client.js"

describe("GatewayClient production guard", () => {
  it("connect=false 时不连接 4080", async () => {
    const c = new GatewayClient({ url: "ws://127.0.0.1:4080", secret: "", connect: false })
    await expect(c.connect()).resolves.toBeUndefined()
    expect(c.connected).toBe(false)
  })

  it("未允许生产端口时拒绝连接 4080", async () => {
    const c = new GatewayClient({ url: "ws://127.0.0.1:4080", secret: "", connect: true, allowProductionWs: false })
    await expect(c.connect()).rejects.toThrow(/拒绝连接现网 4080/)
    expect(c.connected).toBe(false)
  })
})
