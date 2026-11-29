import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  PRESET_DEFAULT_MODEL,
  PRESET_PROVIDER,
  modelConfigPath,
  normalizeModelConfig,
  saveModelConfig,
  startModelSync,
  type ModelConfig,
} from "../src/agent/pi/index.js"

const temps: string[] = []
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "smbot-model-sync-"))
  temps.push(d)
  return d
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

function customCfg(): ModelConfig {
  return normalizeModelConfig({
    providers: [{
      id: "corp", name: "公司", baseUrl: "https://llm.example/v1", api: "openai-completions", apiKey: "sk-corp-secret",
      models: [{ id: "corp-1", contextWindow: 200_000, maxInput: 180_000, maxOutput: 20_000 }],
    }],
    defaultModel: { provider: "corp", model: "corp-1" },
  })
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"))
}

describe("平台→Pi 模型文件同步器", () => {
  it("首 tick：缺配置自动预置并投影到 Pi（12 个模型 + 默认模型）；第二次 tick 不再写入", () => {
    const base = tmp()
    const agentDir = path.join(base, "pi-agent")
    const h = startModelSync({ baseDir: base, agentDir: () => agentDir })
    const first = h.last()!
    expect(first).toMatchObject({ seeded: true, changed: true, error: null, configPath: modelConfigPath(base) })

    // 平台文件：预置已落盘
    const onDisk = readJson(modelConfigPath(base))
    expect(onDisk.providers).toHaveLength(1)
    expect(onDisk.providers[0]).toMatchObject({ id: PRESET_PROVIDER.id, name: PRESET_PROVIDER.name, baseUrl: PRESET_PROVIDER.baseUrl })
    expect(onDisk.providers[0].models).toHaveLength(12)
    expect(onDisk.defaultModel).toEqual(PRESET_DEFAULT_MODEL)

    // Pi 目录：models.json 只含环境变量引用，不含明文密钥；settings.json 指向预置默认模型
    const piText = readFileSync(path.join(agentDir, "models.json"), "utf8")
    const pi = JSON.parse(piText)
    expect(Object.keys(pi.providers)).toEqual([PRESET_PROVIDER.id])
    expect(pi.providers[PRESET_PROVIDER.id].models).toHaveLength(12)
    expect(pi.providers[PRESET_PROVIDER.id].apiKey).toBe(`\${SMBOT_PI_KEY_${PRESET_PROVIDER.id.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}}`)
    expect(piText).not.toMatch(/sk-[A-Za-z0-9]/u)
    expect(readJson(path.join(agentDir, "settings.json"))).toMatchObject({ defaultProvider: PRESET_DEFAULT_MODEL.provider, defaultModel: PRESET_DEFAULT_MODEL.model })

    // 第二次 tick：内容一致 → 不写
    const second = h.tick()
    expect(second).toMatchObject({ seeded: false, changed: false, error: null })
    expect(readFileSync(path.join(agentDir, "models.json"), "utf8")).toBe(piText)
    h.stop()
  })

  it("平台配置被外部修改：下一个 tick 投影到 Pi（changed=true、密钥走环境变量）", () => {
    const base = tmp()
    const agentDir = path.join(base, "pi-agent")
    const h = startModelSync({ baseDir: base, agentDir: () => agentDir })
    h.tick()

    saveModelConfig(base, customCfg())
    const r = h.tick()
    expect(r).toMatchObject({ seeded: false, changed: true, error: null })
    const piText = readFileSync(path.join(agentDir, "models.json"), "utf8")
    const pi = JSON.parse(piText)
    expect(Object.keys(pi.providers)).toEqual(["corp"])
    expect(pi.providers.corp.apiKey).toBe("${SMBOT_PI_KEY_CORP}")
    expect(piText).not.toContain("sk-corp-secret")
    expect(readJson(path.join(agentDir, "settings.json"))).toMatchObject({ defaultProvider: "corp", defaultModel: "corp-1" })
    h.stop()
  })

  it("Pi 侧手工改动会在下一个 tick 被平台配置覆盖回来（单向同步，其它 settings 键保留）", () => {
    const base = tmp()
    const agentDir = path.join(base, "pi-agent")
    const h = startModelSync({ baseDir: base, agentDir: () => agentDir })
    h.tick()
    const modelsPath = path.join(agentDir, "models.json")
    const settingsPath = path.join(agentDir, "settings.json")
    const expectedModels = readFileSync(modelsPath, "utf8")

    // 手工篡改 Pi 受控文件（models.json 指向不存在的 provider；settings 指到别的模型）
    writeFileSync(modelsPath, JSON.stringify({ providers: { manual: { models: [] } } }) + "\n")
    writeFileSync(settingsPath, JSON.stringify({ keep: 1, defaultProvider: "manual", defaultModel: "nope" }) + "\n")

    const r = h.tick()
    expect(r).toMatchObject({ seeded: false, changed: true, error: null })
    expect(readFileSync(modelsPath, "utf8")).toBe(expectedModels)
    expect(readJson(settingsPath)).toEqual({ keep: 1, defaultProvider: PRESET_DEFAULT_MODEL.provider, defaultModel: PRESET_DEFAULT_MODEL.model })
    h.stop()
  })

  it("平台 JSON 损坏：tick 返回 error、平台与 Pi 文件都保持原样；修好后自愈", () => {
    const base = tmp()
    const agentDir = path.join(base, "pi-agent")
    const h = startModelSync({ baseDir: base, agentDir: () => agentDir })
    h.tick()
    const configFile = modelConfigPath(base)
    const piModels = readFileSync(path.join(agentDir, "models.json"))
    const piSettings = readFileSync(path.join(agentDir, "settings.json"))

    const bad = '{ "providers": ['
    writeFileSync(configFile, bad)
    const r = h.tick()
    expect(r.error).toBeTruthy()
    expect(r.error).toContain("不是合法 JSON")
    expect(r.seeded).toBe(false)
    expect(r.changed).toBe(false)
    expect(readFileSync(configFile, "utf8")).toBe(bad)
    expect(readFileSync(path.join(agentDir, "models.json")).equals(piModels)).toBe(true)
    expect(readFileSync(path.join(agentDir, "settings.json")).equals(piSettings)).toBe(true)

    // 修好（空 providers → 自动预置）后恢复；Pi 侧本就等于预置内容，故 changed=false
    writeFileSync(configFile, JSON.stringify({ providers: [] }))
    const fixed = h.tick()
    expect(fixed).toMatchObject({ seeded: true, changed: false, error: null })
    expect(readJson(configFile).providers[0].models).toHaveLength(12)
    expect(Object.keys(readJson(path.join(agentDir, "models.json")).providers)).toEqual([PRESET_PROVIDER.id])
    h.stop()
  })

  it("平台顶层结构非法（providers 非数组/顶层非对象/字段拼错）：tick 返回 error，平台与 Pi 文件均不被覆盖", () => {
    const base = tmp()
    const agentDir = path.join(base, "pi-agent")
    const h = startModelSync({ baseDir: base, agentDir: () => agentDir })
    h.tick()
    const configFile = modelConfigPath(base)
    const piModels = readFileSync(path.join(agentDir, "models.json"))
    const piSettings = readFileSync(path.join(agentDir, "settings.json"))
    const badList = [
      JSON.stringify({ providers: "garbage" }),
      JSON.stringify([{ id: "corp" }]),
      JSON.stringify({ provider: [{ id: "corp" }] }),
      "null",
    ]
    for (const bad of badList) {
      writeFileSync(configFile, bad)
      const r = h.tick()
      expect(r.error, bad).toBeTruthy()
      expect(r.seeded, bad).toBe(false)
      expect(r.changed, bad).toBe(false)
      expect(readFileSync(configFile, "utf8"), bad).toBe(bad)
      expect(readFileSync(path.join(agentDir, "models.json")).equals(piModels), bad).toBe(true)
      expect(readFileSync(path.join(agentDir, "settings.json")).equals(piSettings), bad).toBe(true)
    }
    h.stop()
  })

  it("stop 幂等；intervalMs<=0 不注册定时器；>0 注册且 unref（不阻塞进程退出）", () => {
    const base = tmp()
    const h0 = startModelSync({ baseDir: base, agentDir: () => path.join(base, "pi-agent"), intervalMs: 0 })
    h0.stop()
    h0.stop()
    expect(h0.last()?.seeded).toBe(true)

    const base2 = tmp()
    const timers: NodeJS.Timeout[] = []
    const real = globalThis.setInterval.bind(globalThis)
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      const t = real(fn, ms, ...args)
      timers.push(t)
      return t
    })
    try {
      const h = startModelSync({ baseDir: base2, agentDir: () => path.join(base2, "pi-agent"), intervalMs: 5000 })
      expect(timers).toHaveLength(1)
      expect(timers[0]!.hasRef()).toBe(false)
      h.stop()
      h.stop()
    } finally {
      spy.mockRestore()
    }
  })

  it("日志只在状态跃迁时输出，不刷屏", () => {
    const base = tmp()
    const agentDir = path.join(base, "pi-agent")
    const logs: string[] = []
    const h = startModelSync({ baseDir: base, agentDir: () => agentDir, intervalMs: 0, log: (m) => logs.push(m) })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("已写入预置模型配置")
    expect(logs[0]).toContain(modelConfigPath(base))

    h.tick()
    h.tick()
    expect(logs).toHaveLength(1)

    saveModelConfig(base, customCfg())
    h.tick()
    expect(logs).toHaveLength(2)
    expect(logs[1]).toContain("模型配置已更新并同步到 Pi")
    h.tick()
    expect(logs).toHaveLength(2)

    writeFileSync(modelConfigPath(base), "{bad")
    h.tick()
    expect(logs).toHaveLength(3)
    expect(logs[2]).toContain("同步失败")
    h.tick()
    expect(logs).toHaveLength(3)

    writeFileSync(modelConfigPath(base), JSON.stringify({ providers: [] }))
    h.tick()
    expect(logs).toHaveLength(5)
    expect(logs[3]).toBe("同步已恢复")
    expect(logs[4]).toContain("已写入预置模型配置")
    h.stop()
    h.stop()
  })
})
