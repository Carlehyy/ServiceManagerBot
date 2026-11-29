/**
 * 装配安全边界：data_files.tasks_system 解析到运行基目录之外时，
 * 必须拒绝加载该文件并回退默认 data/tasks.json，调度器照常可用（不读基目录外文件）。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { FakeAgent } from "../src/agent/index.js"
import { assembleBot } from "../src/bot/assemble.js"
import { OutboxTransport } from "../src/chat/sender.js"
import { ConfigLoader } from "../src/config/loader.js"
import { FakeCodeHub } from "../src/features/mr-review/codehub.js"
import { BASE_CONFIG, REPO_ROOT } from "./helpers.js"

const task = (id: string) => ({ id, cron: "0 9 * * *", action: "ping" })
const newBase = () => mkdtempSync(path.join(os.tmpdir(), "smbot-assemble-"))

function assembleAt(baseDir: string, dataFiles: Record<string, string>) {
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  writeFileSync(path.join(baseDir, "eabot_config", "config.json"), JSON.stringify({
    ...BASE_CONFIG, data_files: dataFiles,
  }), "utf8")
  const loader = new ConfigLoader(baseDir)
  loader.load()
  return assembleBot({
    baseDir, loader, transport: new OutboxTransport(null), callbackPort: 4181,
    env: { SMBOT_DATA_MODE: "shared" }, agent: new FakeAgent(() => "回答"), codehub: new FakeCodeHub(),
    dataMode: "shared", templateRoot: REPO_ROOT, chunkGapMs: 0, batchDebounceMs: 20,
  })
}

describe("assemble 系统任务表路径边界", () => {
  it("相对路径越界：拒绝加载基目录外文件，回退默认 data/tasks.json", () => {
    const baseDir = newBase()
    const outside = mkdtempSync(path.join(os.tmpdir(), "smbot-outside-"))
    const outsideFile = path.join(outside, "tasks.json")
    writeFileSync(outsideFile, JSON.stringify({ timezone: "UTC", tasks: [task("outside")] }), "utf8")
    // 基目录内的默认系统任务表（回退目标）
    mkdirSync(path.join(baseDir, "data"), { recursive: true })
    writeFileSync(path.join(baseDir, "data", "tasks.json"), JSON.stringify({ tasks: [task("sys-in")] }), "utf8")

    const bot = assembleAt(baseDir, { tasks_system: path.relative(baseDir, outsideFile) })
    const ids = bot.makeScheduler().tasks.map((t) => t.id)
    expect(ids).toContain("sys-in")
    expect(ids).not.toContain("outside")
    expect(bot.mode).toBe("shared")
    bot.close()
  })

  it("绝对路径越界：同样拒绝，不因配置写坏而启动失败", () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "smbot-outside-"))
    const outsideFile = path.join(outside, "tasks.json")
    writeFileSync(outsideFile, JSON.stringify({ tasks: [task("outside-abs")] }), "utf8")

    const bot = assembleAt(newBase(), { tasks_system: outsideFile })
    expect(bot.makeScheduler().tasks.map((t) => t.id)).not.toContain("outside-abs")
    bot.close()
  })

  it("基目录内的自定义系统任务表路径照旧生效", () => {
    const baseDir = newBase()
    mkdirSync(path.join(baseDir, "data"), { recursive: true })
    writeFileSync(path.join(baseDir, "data", "custom-tasks.json"), JSON.stringify({ tasks: [task("custom")] }), "utf8")
    const bot = assembleAt(baseDir, { tasks_system: "data/custom-tasks.json" })
    expect(bot.makeScheduler().tasks.map((t) => t.id)).toContain("custom")
    bot.close()
  })

  it("tasks_system 不是字符串：忽略并回退默认 data/tasks.json，不影响启动与调度", () => {
    for (const bad of [123, { path: "data/custom-tasks.json" }, ["data/custom-tasks.json"], true, null]) {
      const baseDir = newBase()
      mkdirSync(path.join(baseDir, "data"), { recursive: true })
      writeFileSync(path.join(baseDir, "data", "tasks.json"), JSON.stringify({ tasks: [task("sys-default")] }), "utf8")
      // 不再抛 TypeError：坏配置按缺省路径处理，默认系统任务表照常加载。
      const bot = assembleAt(baseDir, { tasks_system: bad } as unknown as Record<string, string>)
      const ids = bot.makeScheduler().tasks.map((t) => t.id)
      expect(ids).toContain("sys-default")
      bot.close()
    }
  })
})
