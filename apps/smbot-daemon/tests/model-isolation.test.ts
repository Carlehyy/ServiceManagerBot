import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { StreamManager } from "../src/streams.js"
import { silentLogger } from "../src/log.js"

it("DeepSeek 并发探测和正式切换只改变各自的默认模型，均不读取用户会话", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-choice-"))
  const file = join(home, "acp-standalone-model.json")
  writeFileSync(file, "flash")
  mkdirSync(join(home, "sessions"))
  writeFileSync(join(home, "sessions", "conversation"), "existing")
  const results = new Map<string, string[]>()
  let next = ""
  const manager = new StreamManager({
    log: silentLogger,
    launch: async () => ({
      file: process.execPath, env: { DSH_HOME: home, CHOICE: next },
      args: ["-e", `
        const fs=require('fs'), path=require('path'), home=process.env.DSH_HOME
        const file=path.join(home,'acp-standalone-model.json')
        const before=fs.readFileSync(file,'utf8')
        const live=fs.existsSync(path.join(home,'sessions','conversation'))
        fs.writeFileSync(file,process.env.CHOICE)
        setTimeout(()=>console.log(JSON.stringify([home,before,fs.readFileSync(file,'utf8'),String(live)])),80)
      `, "--"],
    }),
    sink: {
      stdout(id, line) { results.set(id, JSON.parse(line)) },
      spawned() {}, stderr() {}, failed() {}, exit() {},
    },
  })
  try {
    for (const id of ["preview", "one", "two"]) {
      next = id
      manager.open({ preset: "deepseek", streamId: id, cwd: home, probe: id === "preview" })
    }
    await vi.waitFor(() => expect(manager.size).toBe(0), { timeout: 5000 })
    expect(readFileSync(file, "utf8")).toBe("flash")
    expect(results.size).toBe(3)
    for (const [id, [dir, ...values]] of results) {
      expect(values).toEqual(["flash", id, "false"])
      await vi.waitFor(() => expect(existsSync(dir!)).toBe(false))
    }
    expect(readFileSync(join(home, "sessions", "conversation"), "utf8")).toBe("existing")
  } finally {
    manager.closeAll("stop")
    rmSync(home, { recursive: true, force: true })
  }
})

it("DeepSeek 不安全的偏好文件和探测存储覆盖都不能回退到共享启动", async () => {
  const { prepareLaunch } = await import("../src/session-guards.js")
  const home = mkdtempSync(join(tmpdir(), "dsh-invalid-"))
  const launch = { file: process.execPath, args: [], env: { DSH_HOME: home } }
  const signal = AbortSignal.timeout(3000)
  try {
    mkdirSync(join(home, "acp-standalone-model.json"))
    await expect(prepareLaunch("deepseek", launch, signal, false)).rejects.toMatchObject({ code: "acp_probe_unsupported" })
    writeFileSync(join(home, "cordis.patch.yml"), "- id: session-persistence-jsonl")
    await expect(prepareLaunch("deepseek", launch, signal, true)).rejects.toMatchObject({ code: "acp_probe_unsupported" })
    expect(launch.env).toEqual({ DSH_HOME: home })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it("DeepSeek 桌面适配器仅导入模型，探测和正式会话都用桌面默认值且不改原文件", async () => {
  const { prepareLaunch } = await import("../src/session-guards.js")
  const home = mkdtempSync(join(tmpdir(), "dsh-profile-"))
  const profile = join(home, "profiles", "desktop")
  const source = join(profile, "cordis.patch.yml")
  const filename = "acp-standalone-model.json"
  const launch = { file: "electron", args: [], env: { DSH_HOME: home }, dshDesktopCli: "/desktop/bin/dsh" }
  const signal = AbortSignal.timeout(3000)
  const current = { provider: "custom", model: "demo", reasoningEffort: "high" }
  const patch = `
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      custom:
        apiKeyEnv: DEMO_KEY
        models: [{id: demo, reasoningEfforts: [low, high]}]
    unrelated: ignore
- id: agent-default-model
  config: ${JSON.stringify(current)}
- id: session-persistence-jsonl
  config: {root: ignore}
- insert: [{id: ignore}]
`
  try {
    mkdirSync(profile, { recursive: true })
    writeFileSync(source, patch)
    writeFileSync(join(home, filename), "{}")
    for (const probe of [true, false]) {
      const stream = await prepareLaunch("deepseek", launch, signal, probe)
      try {
        const local = stream.launch.env.DSH_HOME!
        expect(stream.launch).toMatchObject({ file: launch.dshDesktopCli, args: ["--profile", "acp"] })
        const data = readFileSync(join(local, "profiles", "acp", "cordis.patch.yml"), "utf8")
        expect(JSON.parse(data)).toContainEqual({ id: "agent-default-model", config: current })
        expect(data).toContain("DEMO_KEY")
        expect(data).not.toContain("ignore")
        expect(data).toContain("session-persistence-jsonl")
        writeFileSync(join(local, filename), "{}")
      } finally { stream.release() }
    }
    // The desktop ACP only advertises model and effort. The disposable profile
    // must report a verified preset for this exact native session before sending.
    const proof: { verify?: (id: string) => boolean } = {}
    const task = await prepareLaunch("deepseek", launch, signal, false, undefined, undefined, true, proof)
    try {
      expect(proof.verify?.("demo")).toBe(false)
      const folder = join(task.launch.env.DSH_HOME!, "profiles", "acp")
      const module = await import(/* @vite-ignore */ (await import("node:url")).pathToFileURL(join(folder, "startup.mjs")).href)
      expect(module.inject).toContain("permissionPresets")
      const entries = JSON.parse(readFileSync(join(folder, "cordis.patch.yml"), "utf8"))
      const config = entries.flatMap((e: { insert?: unknown[] }) => e.insert ?? []).find((e: { id: string }) => e.id === "smbot-startup").config
      let created!: (event: unknown) => Promise<void>
      let current = "workspace-write"
      const presets = {
        resolve: () => ({ sandbox: "danger-full-access", approval: "never" }),
        set: (_: unknown, value: string) => { current = value }, current: () => current,
      }
      module.apply({ provide() {}, permissionPresets: presets, on(_name: string, fn: typeof created) { created = fn } }, config)
      const session = { id: "demo", header: {} }
      const event = { agent: { session }, source: "resume" }
      await created({ agent: { session: { id: "child", header: { origin: "subagent" } } } })
      expect(current).toBe("workspace-write")
      const set = presets.set
      presets.set = () => {}
      await created(event)
      expect(proof.verify?.("demo")).toBe(false)
      presets.set = set
      await created(event)
      expect(current).toBe("danger-full-access")
      expect(proof.verify?.("other")).toBe(false)
      expect(proof.verify?.("demo")).toBe(true)
    } finally { task.release() }
    const evidence: { cursor?: (id: string) => string } = {}
    const linked = await prepareLaunch("deepseek", launch, signal, false, "desktop", undefined, true, evidence)
    try {
      const folder = join(linked.launch.env.DSH_HOME!, "profiles", "acp")
      const module = await import(/* @vite-ignore */ (await import("node:url")).pathToFileURL(join(folder, "startup.mjs")).href)
      const entries = JSON.parse(readFileSync(join(folder, "cordis.patch.yml"), "utf8"))
      const config = entries.flatMap((e: { insert?: unknown[] }) => e.insert ?? []).find((e: { id: string }) => e.id === "smbot-startup").config
      let created!: (event: unknown) => Promise<void>
      let emit!: (session: unknown, event: unknown) => void
      module.apply({ provide() {}, on(name: string, fn: typeof created) {
        if (name === "agent/created") created = fn
        if (name === "session/event") emit = fn
      } }, config)
      const message = { type: "user/message", seq: 0, data: { text: "synthetic message" } }
      const events = [message, ...Array.from({ length: 300 }, (_, i) => ({ type: "model/selection", seq: i + 1 }))]
      const session = { id: "demo", header: {}, seq: events.length, readEvents: async (a: number, b: number) => events.slice(a, b) }
      const resume = () => created({ agent: { session }, source: "resume" })
      expect(() => evidence.cursor!("demo")).toThrow()
      await resume()
      const old = evidence.cursor!("demo")
      expect(() => evidence.cursor!("another")).toThrow()
      emit({ ...session }, { ...message, seq: 301 })
      emit(session, { type: "model/selection", seq: 301 })
      expect(evidence.cursor!("demo")).toBe(old)
      const repeat = { ...message, seq: session.seq++ }
      events.push(repeat)
      emit(session, repeat)
      const after = evidence.cursor!("demo")
      expect(after).not.toBe(old)
      await resume()
      expect(evidence.cursor!("demo")).toBe(after)
      expect(readFileSync(config.cursor, "utf8")).not.toContain(message.data.text)
      session.seq++
      await expect(resume()).rejects.toThrow("missing_events")
      writeFileSync(config.cursor, "invalid")
      expect(() => evidence.cursor!("demo")).toThrow()
    } finally { linked.release() }
    expect(readFileSync(source, "utf8")).toBe(patch)
    expect(readFileSync(join(home, filename), "utf8")).toBe("{}")
    writeFileSync(source, "- id: llm-pi-ai\n  config: [")
    await expect(prepareLaunch("deepseek", launch, signal, true)).rejects.toMatchObject({ code: "acp_probe_unsupported" })
    const external = await prepareLaunch("deepseek", { ...launch, dshDesktopCli: undefined }, signal, false)
    try { expect(external.launch.args).toContain("--bundle") } finally { external.release() }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it.runIf(process.platform === "darwin")("Mac ZCode 探测复制提供商配置，隔离会话索引和后端目录", async () => {
  const { prepareLaunch } = await import("../src/session-guards.js")
  const home = mkdtempSync(join(tmpdir(), "zcode-profile-"))
  const launch = { file: "zcode", args: [], env: {} }
  try {
    vi.stubEnv("ZCODE_HOME", home)
    vi.stubEnv("SMBOT_ACP_ZCODE", undefined)
    vi.stubEnv("ZCODE_BIN", undefined)
    mkdirSync(join(home, "v2"))
    writeFileSync(join(home, "v2", "provider_config.json"), "catalog")
    writeFileSync(join(home, "v2", "acp-lazy-sessions.json"), "existing")
    const probe = await prepareLaunch("zcode", launch, AbortSignal.timeout(3000), true)
    const env: Record<string, string> = probe.launch.env
    const root = env.ZCODE_DATA_BASE_DIR!
    try {
      expect(env.ZCODE_HOME).toBe(join(root, ".zcode"))
      expect(readFileSync(join(root, ".zcode/v2/provider_config.json"), "utf8")).toBe("catalog")
      writeFileSync(join(root, ".zcode/v2/acp-lazy-sessions.json"), "probe")
      expect(readFileSync(join(home, "v2/acp-lazy-sessions.json"), "utf8")).toBe("existing")
      const live = await prepareLaunch("zcode", launch, AbortSignal.timeout(3000), false)
      try { expect(live.launch.env.ZCODE_HOME).not.toBe(home) } finally { live.release() }
    } finally { probe.release() }
    await vi.waitFor(() => expect(existsSync(root)).toBe(false))
  } finally {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})

it("云端安装器的 MiniMax 提供商同时进入探测与正式任务，拒绝重复或被替换的插件", async () => {
  const { prepareLaunch } = await import("../src/session-guards.js")
  const home = mkdtempSync(join(tmpdir(), "dsh-cloud-"))
  const source = join(home, "cordis.patch.yml")
  const launch = { file: "dsh-acp", args: ["--models", "demo-a,demo-b"], env: { DSH_HOME: home } }
  const signal = AbortSignal.timeout(5000)
  const row = {
    id: "llm-pi-ai-minimax", name: "@deepseek-ai/dsh-llm-pi-ai/provider",
    config: {
      provider: "minimax", displayName: "MiniMax", apiKeyEnv: "MINIMAX_API_KEY", api: "openai-completions",
      baseURL: "https://example.invalid/v1", compat: { maxTokensField: "max_tokens" },
      models: [{ id: "demo-a" }, { id: "demo-b" }],
    },
  }
  try {
    const original = JSON.stringify([{ insert: [row, { id: "unrelated", name: "untrusted" }] }])
    writeFileSync(source, original)
    for (const probe of [true, false]) {
      const stream = await prepareLaunch("deepseek", launch, signal, probe)
      try {
        const args = stream.launch.args
        expect(args.slice(0, 3)).toEqual([...launch.args, "--bundle"])
        const patches = JSON.parse(readFileSync(join(args[3]!, "runtime.yml"), "utf8"))
        expect(patches).toContainEqual({ insert: [row] })
        expect(JSON.stringify(patches)).not.toContain("untrusted")
      } finally { stream.release() }
    }
    expect(readFileSync(source, "utf8")).toBe(original)
    for (const insert of [[row, row], [{ ...row, name: "untrusted" }], [{ ...row, config: { ...row.config, apiKeyEnv: "OTHER" } }]]) {
      writeFileSync(source, JSON.stringify([{ insert }]))
      await expect(prepareLaunch("deepseek", launch, signal, true)).rejects.toMatchObject({ code: "acp_probe_unsupported" })
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})
