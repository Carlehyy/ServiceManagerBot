/**
 * 受保护配置：信封格式、原子写、损坏与保护方式不符时都要求重新配对。
 * 测试统一用 `platform: "linux"` 走明文保护，不碰真实 DPAPI 与 `%LOCALAPPDATA%`。
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ConfigError, ConfigStore, parseConfig, type DaemonConfig } from "../src/config.js"

const roots: string[] = []

function tempFile(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-config-"))
  roots.push(root)
  return path.join(root, "config.json")
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function sample(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  return {
    server: "wss://platform.example.com:8443",
    nodeId: "node-1",
    token: "token-value",
    pin: "3d46a49c48430f4bb60b206d48bc00e08db96a72600335705439476952693ebb",
    controlToken: "control-token",
    pairedAt: "2026-12-17T00:00:00.000Z",
    computerName: "TEST-PC",
    ...overrides,
  }
}

/** 手工写一份旧版本落下的明文信封：`data` 里带着已经删除的 `certPem` 字段。 */
function writeLegacyPlain(file: string, data: Record<string, unknown>): void {
  const envelope = { version: 1, protection: "plain", note: "非 Windows 测试环境", data: Buffer.from(JSON.stringify(data), "utf8").toString("base64") }
  writeFileSync(file, JSON.stringify(envelope))
}

describe("ConfigStore", () => {
  it("未配对时返回 null", () => {
    expect(new ConfigStore({ file: tempFile(), platform: "linux" }).load()).toBeNull()
  })

  it("保存后能读回，落盘是带标注的明文信封", () => {
    const file = tempFile()
    const store = new ConfigStore({ file, platform: "linux" })
    store.save(sample())
    expect(store.load()).toEqual(sample())
    const envelope = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    expect(envelope.version).toBe(1)
    expect(envelope.protection).toBe("plain")
    expect(String(envelope.note)).toContain("非 Windows")
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
  })

  it("不再写出证书 PEM", () => {
    const file = tempFile()
    const store = new ConfigStore({ file, platform: "linux" })
    // 旧版本调用方可能仍传 certPem：落盘时必须被丢掉。
    store.save({ ...sample(), certPem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" } as unknown as DaemonConfig)
    const envelope = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    const plain = JSON.parse(Buffer.from(String(envelope.data), "base64").toString("utf8")) as Record<string, unknown>
    expect(plain).not.toHaveProperty("certPem")
    expect(plain).toMatchObject({ pin: sample().pin, server: sample().server })
  })

  it("带旧 certPem 字段的配置仍能加载，该字段被忽略", () => {
    const file = tempFile()
    writeLegacyPlain(file, { ...sample(), certPem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" })
    const loaded = new ConfigStore({ file, platform: "linux" }).load()
    expect(loaded).toEqual(sample())
    expect(loaded).not.toHaveProperty("certPem")
  })

  it("数据被篡改时报配置损坏", () => {
    const file = tempFile()
    const store = new ConfigStore({ file, platform: "linux" })
    store.save(sample())
    const envelope = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    envelope.data = Buffer.from("{\"server\":\"wss://evil\"}", "utf8").toString("base64")
    writeFileSync(file, JSON.stringify(envelope))
    expect(() => store.load()).toThrow(ConfigError)
  })

  it("保护方式与当前环境不符时要求重新配对", () => {
    const file = tempFile()
    new ConfigStore({ file, platform: "linux" }).save(sample())
    const envelope = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    envelope.protection = "dpapi"
    writeFileSync(file, JSON.stringify(envelope))
    expect(() => new ConfigStore({ file, platform: "linux" }).load()).toThrow(/保护方式/)
  })

  it("文件不是 JSON 时报配置损坏", () => {
    const file = tempFile()
    writeFileSync(file, "not json")
    expect(() => new ConfigStore({ file, platform: "linux" }).load()).toThrow(/损坏/)
  })
})

describe("parseConfig", () => {
  it("字段缺失、类型不符或指纹非法都拒绝", () => {
    expect(() => parseConfig(null)).toThrow(ConfigError)
    expect(() => parseConfig([])).toThrow(ConfigError)
    expect(() => parseConfig({ ...sample(), server: "http://x" })).toThrow(/服务器地址/)
    expect(() => parseConfig({ ...sample(), pin: "abc" })).toThrow(/公钥指纹/)
    expect(() => parseConfig({ ...sample(), token: "" })).toThrow(/token/)
  })

  it("旧配置里的 certPem 直接忽略，不再参与校验", () => {
    // 旧版本要求 wss 配置必须有 PEM、回环配置必须没有：这两条约束现在都不再存在。
    const secure = parseConfig({ ...sample(), certPem: "garbage" })
    expect(secure).not.toHaveProperty("certPem")
    expect(parseConfig({ ...sample(), server: "ws://127.0.0.1:3111", certPem: "" }).server).toBe("ws://127.0.0.1:3111")
  })
})

it("重启后保留公网证书模式，拒绝在明文地址上使用", () => {
  const store = new ConfigStore({ file: tempFile(), platform: "linux" })
  const config = sample({ pin: "web-pki" })
  store.save(config)
  expect(store.load()).toEqual(config)
  expect(() => parseConfig({ ...config, server: "ws://localhost" })).toThrow()
})
