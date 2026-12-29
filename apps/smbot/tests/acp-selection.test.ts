import { expect, it } from "vitest"
import { AcpConnection } from "../src/agent/acp/stdio.js"
const signal = AbortSignal.timeout(30000)
const account = "account:bigmodel-individual-coding-plan\\GLM-5.3"
const builtin = "builtin:bigmodel-coding-plan\\GLM-5.3"

function fixture(preset: string, model: string, choices: string[], drift = false, configId = "model",
  modelOptions: unknown[] = choices.map(value => ({ value }))) {
  const calls: string[] = []
  let notify!: (sessionId: string, current: string) => void
  let active = choices[0]!
  let level = "high"
  function options() {
    return [
      { category: "model", type: "select", id: configId, currentValue: active, options: modelOptions },
      { category: "thought_level", type: "select", id: "effort", currentValue: level, options: [{ value: "high" }, { value: "low" }] },
    ]
  }
  const conn = new AcpConnection(sink => {
    notify = (sessionId, current) => {
      const configOptions = options()
      configOptions[1]!.currentValue = current
      const update = { sessionUpdate: "config_option_update", configOptions }
      sink.data(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }) + "\n")
    }
    return {
      stderrBytes: 0, endInput() {}, terminate() {}, kill() {},
      write(data) {
        const { id, method, params } = JSON.parse(data)
        calls.push(method)
        if (params.configId === "model") active = params.value
        if (params.configId === "effort") {
          level = params.value
          if (drift) active = "other"
        }
        const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: { loadSession: true } } :
          method === "session/prompt" ? { stopReason: "end_turn" } : { sessionId: "id", configOptions: options() }
        queueMicrotask(() => sink.data(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"))
        return true
      },
    }
  }, { sessionCwd: "/work", preset, model })
  return { conn, calls, notify, selected: () => [active, level] }
}

it.each([
  ["zcode", "account:plan-a\\same", "custom-b\\same", "account:plan-a", "custom-b"],
  ["deepseek", "source-a::same", "source-b::same", "source-a", "source-b"],
])("%s 同名模型按完整 ID 区分来源，切换后仍可还原", async (preset, a, b, first, second) => {
  const { conn, selected } = fixture(preset, b, [a, b])
  try {
    await conn.initialize(signal)
    await conn.newSession(signal)
    expect(conn.modelProviders).toEqual({ [a]: first, [b]: second })
    expect(selected()[0]).toBe(b)
  } finally { conn.close() }
})

it("Codex 仅显示明确的来源或分组，不回传描述、路径或不安全分组", async () => {
  const { conn } = fixture("codex", "b", ["a"], false, "model", [
    { group: "服务 A", options: [{ value: "a" }] },
    { value: "b", providerId: "cloud-b", description: "/private/file" },
    { value: "vendor/model", name: "unrelated name" },
    { group: "/private/file", options: [{ value: "c" }] },
    { group: "Bearer private", options: [{ value: "d" }] },
  ])
  try {
    await conn.initialize(signal)
    await conn.newSession(signal)
    expect(conn.modelProviders).toEqual({ a: "服务 A", b: "cloud-b" })
    expect(conn.models).toEqual(["a", "b", "vendor/model", "c", "d"])
  } finally { conn.close() }
})

it.each(["codex", "zcode", "deepseek"])("%s 来源冲突的同一 ID 不展示也不允许显式选取，当前值相同也要拒绝", async preset => {
  const { conn, calls } = fixture(preset, "same", ["same"], false, "model", [
    { group: "a", options: [{ value: "same" }, { value: "available" }] },
    { group: "b", options: [{ value: "same" }] },
  ])
  try {
    await conn.initialize(signal)
    await expect(conn.newSession(signal)).rejects.toMatchObject({ code: "acp_model_unavailable" })
    expect(conn.models).toEqual(["available"])
    expect(conn.modelProviders).toEqual({ available: "a" })
    expect(calls).toEqual(["initialize", "session/new"])
  } finally { conn.close() }
})

it("同值选项缺少来源无法区分时不按顺序猜测", async () => {
  const { conn, calls } = fixture("codex", "same", ["default", "same", "same"])
  try {
    await conn.initialize(signal)
    await expect(conn.newSession(signal)).rejects.toMatchObject({ code: "acp_model_unavailable" })
    expect(conn.models).toEqual(["default"])
    expect(calls).toEqual(["initialize", "session/new"])
  } finally { conn.close() }
})

it("Codex 已选项从可用目录消失后，即使回显当前值也不能继续提交", async () => {
  const choices = [{ value: "selected", providerId: "cloud" }]
  const { conn, calls, notify } = fixture("codex", "selected", ["selected"], false, "model", choices)
  try {
    await conn.initialize(signal)
    const session = await conn.newSession(signal)
    choices.pop()
    notify(session, "high")
    await expect(conn.prompt(session, "test", signal)).rejects.toMatchObject({ code: "acp_model_unavailable" })
    expect(conn.models).toEqual([])
    expect(conn.modelProviders).toBeUndefined()
    expect(calls).not.toContain("session/prompt")
  } finally { conn.close() }
})

it("ZCode 仅匹配同一计划的 account 与 builtin 标识，并用运行时 ID 设置模型和深度", async () => {
  const { conn, calls, selected } = fixture("zcode", account, ["other", builtin])
  try {
    await conn.initialize(signal)
    await conn.loadSession("id", signal)
    await conn.applyThought("id", "low", signal)
    await conn.prompt("id", "test", signal)
    expect(selected()).toEqual([builtin, "low"])
    expect(calls.slice(-3)).toEqual(["session/set_config_option", "session/set_config_option", "session/prompt"])
  } finally { conn.close() }
})

it("不按模型短名或跨计划、跨预设匹配", async () => {
  for (const [preset, other] of [["zcode", "builtin:bigmodel-team-coding-plan\\GLM-5.3"], ["zcode", "custom\\GLM-5.3"], ["deepseek", builtin]] as const) {
    const { conn, calls } = fixture(preset, account, [other])
    try {
      await conn.initialize(signal)
      await expect(conn.loadSession("id", signal)).rejects.toMatchObject({ code: "acp_model_unavailable" })
      expect(calls).toEqual(["initialize", "session/load"])
    } finally { conn.close() }
  }
})

it("设置深度后模型回读不一致时拒绝发送", async () => {
  const { conn, calls } = fixture("deepseek", "pro", ["flash", "pro", "other"], true)
  try {
    await conn.initialize(signal)
    await conn.newSession(signal)
    await expect(conn.applyThought("id", "low", signal)).rejects.toMatchObject({ code: "acp_selection_mismatch" })
    expect(calls).not.toContain("session/prompt")
  } finally { conn.close() }
})

it("ZCode 不猜测冲突的计划别名", async () => {
  const { conn } = fixture("zcode", builtin, [account, account.replace("individual-", "")])
  try {
    await conn.initialize(signal)
    await expect(conn.newSession(signal)).rejects.toMatchObject({ code: "acp_model_unavailable" })
  } finally { conn.close() }
})

it.each(["zcode", "deepseek"])("%s 测试连接实际回读配置，发送前只接受本会话的档位", async preset => {
  const { conn, calls, notify } = fixture(preset, "one", ["one", "two"])
  try {
    await conn.initialize(signal)
    const session = await conn.newSession(signal)
    expect(await conn.verifySelection(session, signal)).toBe(true)
    expect(calls).toEqual(["initialize", "session/new", "session/set_config_option"])
    await conn.applyThought(session, "low", signal)
    notify("other", "high")
    await conn.prompt(session, "first", signal)
    notify(session, "high")
    await expect(conn.prompt(session, "second", signal)).rejects.toMatchObject({ code: "thought_unavailable" })
    expect(calls.filter(method => method === "session/prompt")).toHaveLength(1)
  } finally { conn.close() }
})

it.each(["mode", "permission", "effort"])("拒绝会覆盖其他配置的模型选择器 %s", async configId => {
  const { conn, calls } = fixture("deepseek", "two", ["one", "two"], false, configId)
  try {
    await conn.initialize(signal)
    await expect(conn.newSession(signal)).rejects.toMatchObject({ code: "acp_protocol_error" })
    expect(calls).toEqual(["initialize", "session/new"])
  } finally { conn.close() }
})

it("DeepSeek 原生 ACP 用 resume 恢复原会话并往返分组模型与提供商默认深度", async () => {
  const encode = (model: string) => JSON.stringify(["team", model])
  const calls: unknown[] = []
  let model = encode("a")
  let effort = "high"
  const connection = new AcpConnection(sink => ({
    stderrBytes: 0, endInput() {}, terminate() {}, kill() {},
    write(data) {
      const { id, method, params } = JSON.parse(data)
      calls.push([method, params.sessionId, params.value])
      if (params.configId === "model") model = params.value
      if (params.configId === "reasoning_effort") effort = params.value
      const result = method === "initialize" ? {
        protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp" },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      } : { configOptions: [
        { category: "model", type: "select", id: "model", currentValue: model,
          options: [{ group: "team", options: ["a", "b"].map(m => ({ value: encode(m) })) }] },
        { category: "thought_level", type: "select", id: "reasoning_effort", currentValue: effort,
          options: [{ value: "" }, { value: "high" }] },
      ] }
      queueMicrotask(() => sink.data(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"))
      return true
    },
  }), { sessionCwd: "/work", preset: "deepseek", model: "team::b" })
  try {
    await connection.initialize(signal)
    await connection.loadSession("session-a", signal)
    expect(connection.models).toEqual(["team::a", "team::b"])
    expect(connection.modelProviders).toEqual({ "team::a": "team", "team::b": "team" })
    expect(connection.initialModel).toBe("team::a")
    await connection.applyThought("session-a", "default", signal)
    expect(connection.thought?.current).toBe("default")
    await expect(connection.prepareEmployeeTurn("session-a", signal)).rejects.toMatchObject({ code: "employee_mode_unavailable" })
    const verified = (id: string) => id === "session-a"
    await expect(connection.prepareEmployeeTurn("session-b", signal, verified)).rejects.toMatchObject({ code: "employee_mode_unavailable" })
    await expect(connection.prepareEmployeeTurn("session-a", signal, verified)).resolves.toBeUndefined()
    expect(calls.slice(1)).toEqual([
      ["session/resume", "session-a", undefined],
      ["session/set_config_option", "session-a", encode("b")],
      ["session/set_config_option", "session-a", ""],
    ])
  } finally { connection.close() }
})

it("ZCode 只在隔离探测中加载新占位会话，完整目录可含首屏没有的模型", async () => {
  const methods: string[] = []
  const conn = new AcpConnection(sink => ({
    stderrBytes: 0, endInput() {}, terminate() {}, kill() {},
    write(data) {
      const { id, method, params } = JSON.parse(data)
      methods.push(method)
      const choices = method === "session/new" ? ["a"] : ["a", "custom"]
      const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: { loadSession: true } } :
        { sessionId: "temp", configOptions: [{ id: "model", category: "model", type: "select",
          currentValue: params.value ?? "a", options: choices.map(value => ({ value })) }] }
      queueMicrotask(() => sink.data(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"))
      return true
    },
  }), { sessionCwd: "/work", probe: true, isolatedZcodeProbe: true, preset: "zcode", model: "custom" })
  try {
    await conn.initialize(signal)
    await conn.newSession(signal)
    expect(methods).toEqual(["initialize", "session/new", "session/load", "session/set_config_option"])
    expect(conn.models).toEqual(["a", "custom"])
  } finally { conn.close() }
})

it("DeepSeek 原生 resume 的写锁冲突只报占用，不重建或发送", async () => {
  const calls: string[] = []
  const conn = new AcpConnection(sink => ({
    stderrBytes: 0, endInput() {}, terminate() {}, kill() {},
    write(data) {
      const { id, method } = JSON.parse(data)
      calls.push(method)
      const result = { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp" },
        agentCapabilities: { sessionCapabilities: { resume: {} } } }
      const error = { code: -32600, message: "session already owned by an active write handle" }
      queueMicrotask(() => sink.data(JSON.stringify({ jsonrpc: "2.0", id, ...(method === "initialize" ? { result } : { error }) }) + "\n"))
      return true
    },
  }), { sessionCwd: "/work", preset: "deepseek" })
  try {
    await conn.initialize(signal)
    await expect(conn.loadSession("session-a", signal)).rejects.toMatchObject({ code: "acp_session_busy" })
    expect(calls).toEqual(["initialize", "session/resume"])
  } finally { conn.close() }
})
