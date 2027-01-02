import { expect, it } from "vitest"
import { AcpConnection, type AcpTransportSink } from "../src/agent/acp/stdio.js"
import { employeeMode } from "../src/agent/acp/presets.js"

const select = (id: string, category: string, currentValue: string, values: string[]) =>
  ({ id, category, currentValue, type: "select", options: values.map(value => ({ value })) })
type Option = ReturnType<typeof select>
type Preset = "codex" | "zcode" | "deepseek"
const presets: Preset[] = ["codex", "zcode", "deepseek"]

async function session(preset: Preset, plan = false, mutate?: (options: Option[], id: string) => Option[], level = "high") {
  const signal = AbortSignal.timeout(5000)
  const mode = employeeMode(preset)!
  const sid = "thread"
  const writes: string[] = []
  let prompts = 0, promptId = 0
  let deliver!: (msg: object) => void
  const options = [
    select("model", "model", "a", ["a", "b"]),
    select(preset === "codex" ? "reasoning_effort" : preset === "zcode" ? "thought" : "effort", "thought_level", level, level === "enabled" ? ["disabled","enabled"] : ["high", "low"]),
    select("mode", "mode", preset === "zcode" && plan ? "plan" : "default", ["default", "plan", mode]),
  ]
  if (preset !== "zcode") options.push(select("collaboration_mode", preset === "codex" ? "collaboration_mode" : "",
    plan ? "plan" : "default", ["plan","default"]))
  const conn = new AcpConnection((sink: AcpTransportSink) => {
    deliver = msg => sink.data(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
    return { stderrBytes:0, endInput() { sink.exit(0,null) }, terminate() {}, kill() {}, write(data) {
      const { method, id, params } = JSON.parse(data)
      if (method === "session/prompt") { prompts++; promptId = id; return true }
      if (method === "session/set_config_option") {
        writes.push(params.configId+"="+params.value)
        const item = options.find(o => o.id === params.configId)!
        item.currentValue = params.value
      }
      const result = method === "initialize" ? {protocolVersion:1,agentCapabilities:{loadSession:true}} :
        { sessionId:sid, configOptions: params.configId && mutate ? mutate(structuredClone(options), params.configId) : options }
      queueMicrotask(() => deliver({id,result}))
      return true
    } }
  }, {preset, model:"a", sessionCwd:"/synthetic"})
  await conn.initialize(signal)
  if (plan) await conn.loadSession(sid, signal)
  else await conn.newSession(signal)
  await conn.applyThought(sid, level, signal)
  return {
    conn, writes, options, deliver, finish: () => deliver({id:promptId,result:{stopReason:"end_turn"}}), sent: () => prompts,
    prepare: (planOnly = false) => conn.prepareEmployeeTurn(sid, signal, undefined, planOnly),
    send: () => conn.prompt(sid,"test",signal,{autonomous:true,finalOnly:true}),
    update: (configOptions: unknown[], sessionId = sid) => deliver({method:"session/update",
      params:{sessionId,update:{sessionUpdate:"config_option_update",configOptions}}}),
  }
}

it.each(presets)("%s 新建或恢复时核对最终模型、档位和计划状态", async preset => {
  for (const [index, value, code] of [[0,"b","acp_selection_mismatch"],[1,"low","thought_unavailable"]] as const) {
    const s = await session(preset, false, opts => { opts[index]!.currentValue = value; return opts })
    try {
      await expect(s.prepare()).rejects.toMatchObject({code})
      expect(s.sent()).toBe(0)
    } finally { s.conn.close() }
  }
})

it.each(presets)("%s 恢复旧计划时正常任务回到执行，明确的计划任务保持计划", async preset => {
  for (const planOnly of [true,false]) {
    const s = await session(preset, true)
    try {
      await s.prepare(planOnly)
      const mode = s.options.find(o=>o.id==="mode")!
      const plan = s.options.find(o=>o.id==="collaboration_mode")
      expect(mode.currentValue).toBe(preset==="zcode" && planOnly ? "plan" : employeeMode(preset))
      if (plan) expect(plan.currentValue).toBe(planOnly?"plan":"default")
    } finally { s.conn.close() }
  }
})

it.each(presets)("%s 完整快照丢失权限、撤回选项或重名时不发送", async preset => {
  for (const change of ["missing","withdrawn","duplicate"]) {
    const s = await session(preset)
    try {
      await s.prepare()
      const options = structuredClone(s.options)
      if (change==="missing") options.splice(2,1)
      if (change==="withdrawn") options[2]!.options.pop()
      if (change==="duplicate") options.push(options[2]!)
      s.update(options)
      await expect(s.send()).rejects.toMatchObject({code:"employee_mode_unavailable"})
      expect(s.sent()).toBe(0)
    } finally { s.conn.close() }
  }
})

it.each(presets)("%s 局部档位更新与其他会话互不干扰，运行中降权拒绝交付", async preset => {
  const s = await session(preset)
  try {
    await s.prepare()
    s.update([s.options[1]])
    s.update([], "unrelated")
    const result = s.send()
    expect(s.sent()).toBe(1)
    s.update(s.options.filter(o => o.id !== "mode"))
    await expect(result).rejects.toMatchObject({code:"employee_permission_required"})
  } finally { s.conn.close() }
})

it.each(["codex","deepseek"] as const)("%s 协作模式丢失或回读不一致不发送", async preset => {
  for (const drop of [false,true]) {
    const s = await session(preset, true, opts => {
      if (drop) opts.pop()
      else opts.at(-1)!.currentValue = "plan"
      return opts
    })
    try {
      await expect(s.prepare()).rejects.toMatchObject({code:"employee_plan_unavailable"})
      expect(s.sent()).toBe(0)
    } finally { s.conn.close() }
  }
})

it.each(["codex","zcode"] as const)("%s 仅交付本轮计划正文，不批准实施，不接受其他操作", async preset => {
  for (const valid of [true,false]) {
    const s = await session(preset)
    try {
      await s.prepare(true)
      const answer = s.send()
      const codex = preset === "codex"
      s.deliver({method:"session/request_permission",id:47,params:{sessionId:"thread",
        toolCall: { kind:valid && codex ? "switch_mode" : "other", name:valid && !codex ? "ExitPlanMode" : "tool",
          rawInput:{plan:"方案正文",other:"internal"} },
        options:[{kind:"allow_once",optionId:codex?"implement_plan":"approve"},{kind:"reject_once",optionId:codex?"revise_plan":"reject"}]}})
      s.finish()
      if (valid) await expect(answer).resolves.toMatchObject({text:"方案正文"})
      else await expect(answer).rejects.toMatchObject({code:"employee_permission_required"})
    } finally { s.conn.close() }
  }
})

it.each(presets)("%s 发出后模型或思考档位改变时不交付", async preset => {
  for (const index of [0,1]) {
    const s = await session(preset)
    try {
      await s.prepare()
      const result = s.send()
      s.options[index]!.currentValue = index ? "low" : "b"
      s.update(index ? [s.options[index]] : s.options)
      await expect(result).rejects.toMatchObject({code:"employee_configuration_changed"})
    } finally { s.conn.close() }
  }
})

it.each([true,false])("ZCode 切换计划状态 %s 时重置档位，只补写一次并核对完整结果", async planOnly => {
  for (const change of ["ok","mode","model","level"]) {
    const s = await session("zcode", !planOnly, (opts, id) => {
      if (id === "mode" || change === "level") opts[1]!.currentValue = "low"
      if (id === "thought" && change === "mode") opts.splice(2,1)
      if (id === "thought" && change === "model") opts[0]!.currentValue = "b"
      return opts
    })
    try {
      const prepared = s.prepare(planOnly)
      if (change === "ok") await expect(prepared).resolves.toBeUndefined()
      else await expect(prepared).rejects.toMatchObject({code: change === "mode" ? "employee_mode_unavailable" :
        change === "model" ? "acp_selection_mismatch" : "thought_unavailable"})
      expect(s.writes).toEqual(["mode=" + (planOnly ? "plan" : "yolo"), "thought=high"])
      expect(s.sent()).toBe(0)
    } finally { s.conn.close() }
  }
})

it("ZCode 交接时等同会话完整配置纠正模式切换的临时档位，不改写档位或提前发消息", async () => {
  const s = await session("zcode", true, opts => {
    opts[1] = select("thought", "thought_level", "max", ["low","high","max"])
    return opts
  }, "enabled")
  try {
    const ready = s.prepare()
    s.update(s.options, "other")
    setTimeout(() => s.update(s.options), 30)
    await expect(ready).resolves.toBeUndefined()
    expect(s.writes).toEqual(["mode=yolo"])
    expect(s.conn.sessionSelection).toEqual({ model:"a", thought:"enabled" })
    const answer = s.send()
    s.finish()
    await answer
    expect(s.sent()).toBe(1)
  } finally { s.conn.close() }
})

it.each(["partial","revoked","wrong","missing"])("ZCode 交接回读 %s 时保留拒绝，不降级执行", async change => {
  const s = await session("zcode", true, opts => {
    opts[1] = select("thought", "thought_level", "max", ["low","high","max"])
    return opts
  }, "enabled")
  try {
    const ready = s.prepare()
    setTimeout(() => {
      const opts = structuredClone(s.options)
      if (change === "revoked") opts[2]!.currentValue = "build"
      if (change === "wrong") opts[0]!.currentValue = "b"
      s.update(change === "partial" ? [opts[1]] : opts, change === "missing" ? "other" : "thread")
    }, 15)
    await expect(ready).rejects.toMatchObject({ code: expect.any(String) })
    expect(s.writes).toEqual(["mode=yolo"])
    expect(s.sent()).toBe(0)
  } finally { s.conn.close() }
})
