import { spawnSync } from "node:child_process"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { fileURLToPath } from "node:url"
import { assertSafePorts, isProductionWsUrl, resolvePorts, PRODUCTION_PORTS, allowProductionPorts } from "../src/config/ports.js"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

describe("dev ports must not collide with production", () => {
  it("defaults are 4181/4182/3111", () => {
    const p = resolvePorts({})
    expect(p.callback).toBe(4181)
    expect(p.admin).toBe(4182)
    expect(p.ui).toBe(3111)
    expect(p.connectGateway).toBe(false)
    expect(isProductionWsUrl(p.wsUrl)).toBe(false)
    expect(allowProductionPorts({})).toBe(false)
  })

  it("rejects binding 4080/4081/4082 by default", () => {
    expect(() => resolvePorts({ SMBOT_CALLBACK_PORT: "4081" })).toThrow(/现网端口/)
    expect(() => resolvePorts({ SMBOT_ADMIN_PORT: "4082" })).toThrow(/现网端口/)
    expect(() => resolvePorts({ SMBOT_UI_PORT: "4080" })).toThrow(/4080/)
  })

  it("rejects connecting to production gateway by default", () => {
    expect(isProductionWsUrl("ws://127.0.0.1:4080")).toBe(true)
    expect(isProductionWsUrl("ws://localhost:4080")).toBe(true)
    expect(isProductionWsUrl("ws://127.0.0.1:4180")).toBe(false)
    expect(() => resolvePorts({
      SMBOT_CONNECT_GATEWAY: "1",
      SMBOT_WS_URL: "ws://127.0.0.1:4080",
    })).toThrow(/4080/)
    expect(PRODUCTION_PORTS.ws).toBe(4080)
  })

  it("SMBOT_ALLOW_PROD_PORTS=1 允许占用 4081/4082 并连接 4080，但仍拒绝监听 4080", () => {
    const env = {
      SMBOT_ALLOW_PROD_PORTS: "1",
      SMBOT_CALLBACK_PORT: "4081",
      SMBOT_ADMIN_PORT: "4082",
      SMBOT_UI_PORT: "3111",
      SMBOT_CONNECT_GATEWAY: "1",
      SMBOT_WS_URL: "ws://127.0.0.1:4080",
    }
    const p = resolvePorts(env)
    expect(p.callback).toBe(4081)
    expect(p.admin).toBe(4082)
    expect(p.connectGateway).toBe(true)
    expect(isProductionWsUrl(p.wsUrl)).toBe(true)
    expect(() => resolvePorts({ ...env, SMBOT_CALLBACK_PORT: "4080" })).toThrow(/4080/)
  })
})

describe("smbot_send.py 回调保护", () => {
  it("SMBOT_CALLBACK_PORT=4081 时拒绝发送", () => {
    const script = path.join(REPO_ROOT, "scripts", "smbot_send.py")
    const r = spawnSync("python", [script, "h00914276", "ping"], {
      env: { ...process.env, SMBOT_CALLBACK_PORT: "4081" },
      encoding: "utf8",
    })
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}${r.stderr}`).toMatch(/拒绝发送/)
  })
})
