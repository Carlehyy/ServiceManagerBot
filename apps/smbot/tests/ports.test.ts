import { describe, expect, it } from "vitest"
import { assertSafePorts, isProductionWsUrl, resolvePorts, PRODUCTION_PORTS } from "../src/config/ports.js"

describe("dev ports must not collide with production", () => {
  it("defaults are 4181/4182/3111", () => {
    const p = resolvePorts({})
    expect(p.callback).toBe(4181)
    expect(p.admin).toBe(4182)
    expect(p.ui).toBe(3111)
    expect(p.connectGateway).toBe(false)
    expect(isProductionWsUrl(p.wsUrl)).toBe(false)
  })

  it("rejects binding 4080/4081/4082", () => {
    expect(() => resolvePorts({ SMBOT_CALLBACK_PORT: "4081" })).toThrow(/现网端口/)
    expect(() => resolvePorts({ SMBOT_ADMIN_PORT: "4082" })).toThrow(/现网端口/)
    expect(() => resolvePorts({ SMBOT_UI_PORT: "4080" })).toThrow(/现网端口/)
  })

  it("rejects connecting to production gateway", () => {
    expect(isProductionWsUrl("ws://127.0.0.1:4080")).toBe(true)
    expect(isProductionWsUrl("ws://localhost:4080")).toBe(true)
    expect(isProductionWsUrl("ws://127.0.0.1:4180")).toBe(false)
    expect(() => resolvePorts({
      SMBOT_CONNECT_GATEWAY: "1",
      SMBOT_WS_URL: "ws://127.0.0.1:4080",
    })).toThrow(/4080/)
    expect(PRODUCTION_PORTS.ws).toBe(4080)
  })
})
