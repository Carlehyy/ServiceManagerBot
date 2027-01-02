import { createHash, randomUUID } from "node:crypto"
import { realpathSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, expect, vi } from "vitest"
import "./fixtures/private-env.js"
import { silentLogger } from "../src/log.js"
import { TurnRunner } from "../src/turns.js"
import type { TurnState, TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

const child = `
const fs=require('fs'),exists=fs.existsSync
let loads=0,index=false
require('readline').createInterface({input:process.stdin}).on('line',line=>{
const {method,params:p,id}=JSON.parse(line)
if(!method)return
const send=data=>console.log(JSON.stringify({jsonrpc:"2.0",...data}))
const result=v=>send({id,result:v})
const error=()=>send({id,error:{code:-32600,message:"busy",data:{reason:"thread_active_writer"}}})
const mode=value=>({id:"mode",category:"mode",type:"select",currentValue:value,options:[{group:"sandbox",options:[{value:"agent-full-access"}]}]})
const effort="max"
const depth={id:"effort",category:"thought_level",type:"select",currentValue:effort,options:["max","high","low"].map(value=>({value}))}
if(method==="initialize"){
 index=p.clientCapabilities?._meta?.jetbrains?.air?.capabilities?.includes("sessionIndex")&&!exists("legacy")
 return result({protocolVersion:1,agentCapabilities:{loadSession:true},...(index?{
  _meta:{jetbrains:{air:{version:1,capabilities:["sessionIndex","sessionBatchGet","sessionArchive"]}}}
 }:{})})
}
fs.appendFileSync("calls",JSON.stringify({method,s:p.sessionId??p.sessionIds?.[0],v:p.value,option:p.configId})+"\\n")
if(method==="_session/batch_get")return result({sessions:[{sessionId:p.sessionIds[0],cwd:exists("wrong-cwd")?"/other":process.cwd(),
 _meta:{jetbrains:{air:{version:1,archived:exists("archived")}}}}]})
if(method==="_session/unarchive"){
 if(!exists("stuck"))fs.unlinkSync("archived")
 if(exists("lost-ack"))return process.exit(0)
 return result({})
}
if(method==="session/new")return result({sessionId:require("crypto").randomUUID(),configOptions:[mode("agent"),depth]})
if(method==="session/set_title")return result({title:p.title})
if(method==="session/load"){
 send({method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[{name:"compact"}]}}})
 if(exists("archived"))return send({id,error:{code:-32600,message:"unavailable",
  data:{reason:index&&!exists("missing")?"archived":"not_found",sessionId:exists("wrong-id")?"other":p.sessionId}}})
 const replay=text=>{for(const [sessionUpdate,chunk] of [["user_message_chunk",text.slice(0,1)],["user_message_chunk",text.slice(1)],["agent_message_chunk","ok"]])
 send({method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate,content:{type:"text",text:chunk}}}})}
 if(exists(p.sessionId)&&!exists("silent"))for(const text of JSON.parse(fs.readFileSync(p.sessionId)))replay(text)
 if(exists("repeat"))replay("hi")
 if(exists("manual"))send({method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"user_message_chunk",content:{type:"text",text:"local"}}}})
 if(exists("busy")||exists("once")&&loads++===0)return error()
 return result({configOptions:[mode("agent"),depth]})
}
if(method==="session/set_config_option"&&p.configId==="effort")
 return result({configOptions:[{...depth,currentValue:exists("wrong-depth")?"max":p.value}]})
if(method==="session/set_config_option")return result({configOptions:[mode(exists("wrong")?"agent":p.value),depth]})
if(method==="session/prompt"){
 const update=u=>send({method:"session/update",params:{sessionId:p.sessionId,update:u}})
 if(p.prompt[0].text==="/status"){
  update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"status"}})
  return result({stopReason:"end_turn"})
 }
 if(p.prompt[0].text==="/compact"){
  update({sessionUpdate:"tool_call",toolCallId:"id1",title:"Compact conversation",kind:"think",status:"in_progress"})
  update({sessionUpdate:"tool_call_update",toolCallId:exists("mismatch")?"id2":"id1",status:"completed"})
  return result({stopReason:"end_turn"})
 }
 const history=exists(p.sessionId)?JSON.parse(fs.readFileSync(p.sessionId)):[]
 fs.writeFileSync(p.sessionId,JSON.stringify([...history,p.prompt[0].text]))
 if(exists("dropped"))return process.exit(1)
 if(exists("rejectPrompt"))return error()
 send({method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}})
 return result({stopReason:"end_turn"})
}
})`

function setup(desktop?: ConstructorParameters<typeof TurnRunner>[0]["desktop"], mode: () => "off" | "sync" | "collaborate" | "auto" = () => desktop ? "collaborate" : "off", free = false, connected = () => true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-owner-")))
  const policy = {
    nodeId: "peer",
    ownerId: 41,
    hostId: "mac",
    generation: 2,
    agentId: "pm",
    agentName: "PM",
    cwd: home,
  }
  const file = join(home, "codex-owner.json")
  writeFileSync(file, JSON.stringify(policy), { mode: 0o600 })
  const out: TurnState[] = []
  const create = () => new TurnRunner({
    desktop, mode, codexConnected: async () => connected(),
    inspectWriter: async () => free ? "free" : ({ socket: "synthetic" }),
    home,
    nodeId: policy.nodeId,
    pairingGeneration: () => policy.generation,
    log: silentLogger,
    capacity: () => 16,
    launch: async () => ({ file: process.execPath, args: ["-e", child], env: {} }),
    send: (s) => out.push(s),
  })
  let runner = create()
  function start(owner = 41, agent = "pm", generation = 2): TurnStart {
    const cid = randomUUID()
    const scope = createHash("sha256")
      .update(JSON.stringify([cid, owner, 41, agent, "mac", generation, "codex", home]))
      .digest("hex")
    return {
      t: "turn.start",
      id: randomUUID(),
      scope,
      preset: "codex",
      cwd: home,
      deadline: Date.now() + 30000,
      text: "hi",
      history: "",
      required: false,
      codexOwner: { conversationId: cid, agentName: "PM" },
    }
  }
  async function run(cmd: TurnStart) {
    const id = randomUUID()
    runner.handle({ ...cmd, id })
    await vi.waitFor(() => expect(out.some((s) => s.id === id && s.status !== "running")).toBe(true), { timeout: 5000 })
    return out.filter((s) => s.id === id).at(-1)!
  }
  const calls = () =>
    readFileSync(join(home, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  return {
    start,
    run,
    get runner() { return runner },
    restart() { runner.close(); runner = create() },
    home,
    file,
    calls,
    async done() {
      runner.close()
      await rm(home, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}
it("grants only a locally pinned owner's Codex thread, even with forged owner metadata", async () => {
  const t = setup()
  try {
    const mine = t.start()
    const batch = [
      mine,
      t.start(42),
      t.start(41, "other"),
      t.start(41, "pm", 3),
      { ...t.start(), codexOwner: undefined },
      { ...t.start(), codexOwner: mine.codexOwner },
      { ...t.start(), codexOwner: { conversationId: randomUUID(), agentName: "renamed" } },
    ]
    const states = await Promise.all(batch.map(t.run))
    expect(states.every((s) => s.status === "complete")).toBe(true)
    const modes = () => t.calls().filter((x) => x.method === "session/set_config_option")
    expect(modes()).toHaveLength(1)
    expect(modes()[0].v).toBe("agent-full-access")
    expect((await t.run({ ...mine, required: true })).status).toBe("complete")
    expect(modes().map((m) => m.s)).toEqual([modes()[0].s, modes()[0].s])
    expect((await t.run({ ...mine, codexOwner: undefined })).error).toBe("codex_mode_unavailable")
    writeFileSync(t.file, "malformed")
    expect((await t.run(mine)).error).toBe("codex_mode_unavailable")
    rmSync(t.file)
    expect((await t.run(mine)).error).toBe("codex_mode_unavailable")
    expect(t.calls().filter((c) => c.method === "session/prompt")).toHaveLength(batch.length + 1)
  } finally {
    await t.done()
  }
}, 12000)

it("blocks prompts when the adapter does not confirm full access", async () => {
  const t = setup()
  try {
    writeFileSync(join(t.home, "wrong"), "")
    expect((await t.run(t.start())).error).toBe("codex_mode_unavailable")
    expect(t.calls().some((x) => x.method === "session/prompt")).toBe(false)
  } finally {
    await t.done()
  }
})

it("retries only the same Codex session/load, never a prompt or a cancelled request", async () => {
  const t = setup()
  try {
    const cmd = t.start()
    await t.run(cmd)
    writeFileSync(join(t.home, "once"), "")
    expect((await t.run(cmd)).status).toBe("complete")
    const loads = () => t.calls().filter((c) => c.method === "session/load")
    expect(loads()).toHaveLength(2)
    expect(new Set(loads().map((l) => l.s)).size).toBe(1)
    writeFileSync(join(t.home, "rejectPrompt"), "")
    expect((await t.run(cmd)).status).toBe("failed")
    expect(loads()).toHaveLength(4)
    const id = randomUUID()
    t.runner.handle({ ...cmd, id })
    await vi.waitFor(() => expect(loads()).toHaveLength(5), { interval: 10, timeout: 2500 })
    t.runner.handle({ t: "turn.cancel", id, scope: cmd.scope })
    await vi.waitFor(() => expect(t.runner.running).toBe(0))
    expect(loads()).toHaveLength(5)
    expect(t.calls().filter((c) => c.method === "session/new")).toHaveLength(1)
    expect(t.calls().filter((c) => c.method === "session/prompt")).toHaveLength(3)
  } finally {
    await t.done()
  }
}, 12000)

it("lets the desktop execute a busy pinned owner's turn once, even during replay, without routing guests", async () => {
  const added: Record<string, unknown>[] = []
  const close = vi.fn()
  const desktop = vi.fn(async (threadId: string) => ({
    close,
    async call(method: string, p: Record<string, unknown>) {
      expect(p.threadId).toBe(threadId)
      if (method === "thread/read") return { thread: { status: { type: "idle" }, id: threadId, cwd: t.home, model: "m", reasoningEffort: "max" } }
      if (method === "thread/queue/list") return { data: [], nextCursor: null }
      if (method === "thread/queue/add") {
        added.push(p)
        return { queuedSubmission: { ...p, id: randomUUID() } }
      }
      if (method === "thread/turns/list") return { data: [...(added.length ? [
        { id: "other", status: "completed", items: [{ type: "agentMessage", text: "foreign" }] },
        { id: "mine", status: "completed", items: [
          { type: "userMessage", clientId: added[0]!.clientUserMessageId, content: added[0]!.input },
          { type: "agentMessage", phase: "final_answer", text: "matched" },
        ] },
      ] : []), {id:"prior",status:"completed",items:[{type:"userMessage",content:[{type:"text",text:"hi"}]}]}] }
      throw Error(method)
    },
  }))
  const t = setup(desktop)
  try {
    const mine = t.start(), guest = t.start(42)
    await Promise.all([t.run(mine), t.run(guest)])
    const session = t.calls().find(c => c.method === "session/set_config_option").s
    writeFileSync(join(t.home, "busy"), "")
    const [result, other] = await Promise.all([t.run({ ...mine, required: true, model: "m" }), t.run(guest)])
    expect(result).toMatchObject({ status: "complete", bound: true, text: "matched" })
    expect(other.error).toBe("codex_session_busy")
    t.runner.handle({ ...mine, id: result.id })
    expect(desktop).toHaveBeenCalledTimes(1)
    expect(desktop).toHaveBeenCalledWith(session)
    expect(close).toHaveBeenCalledOnce()
    expect(added).toEqual([{ threadId: session, clientUserMessageId: result.id, input: [{ type: "text", text: mine.text }] }])
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(2)
  } finally { await t.done() }
}, 12500)

function desktopFixture(getThread: (id: string) => { cwd: string; reasoningEffort: string }, events: string[] = [], prior = 1) {
  const messages: Record<string, unknown>[] = Array.from({ length: prior }, () => ({ input: [{type:"text",text:"hi"}] }))
  return vi.fn(async (id: string) => {
    return {
      close() {},
      async call(method: string, p: Record<string, unknown>) {
        events.push(method)
        if (method === "thread/read") return { thread: { status: { type: "idle" }, id, model: "m", ...getThread(id) } }
        if (method === "thread/queue/list") return { data: [], nextCursor: null }
        if (method === "thread/queue/add") {
          messages.unshift(p)
          return { queuedSubmission: { ...p, id: randomUUID() } }
        }
        if (method === "thread/turns/list") return { data: messages.map((message, i) =>
          ({ id: message.clientUserMessageId ?? "prior" + (messages.length - i), status: "completed", items: [
            { type: "userMessage", clientId: message.clientUserMessageId, content: message.input },
            { type: "agentMessage", phase: "final_answer", text: "desktop" },
          ] })) }
        throw Error(method)
      },
    }
  })
}

it("never opens a desktop, preserves isolated bindings and pauses linked ones when disabled", async () => {
  let mode: "off" | "collaborate" = "off"
  const open = vi.fn(async () => { throw Error("unexpected desktop") })
  const t = setup(open, () => mode)
  try {
    const background = t.start(), linked = t.start()
    expect((await t.run(background)).text).toBe("ok")
    mode = "collaborate"
    expect((await t.run(linked)).text).toBe("ok")
    writeFileSync(join(t.home, "busy"), "")
    expect((await t.run(background)).error).toBe("codex_session_busy")
    mode = "off"
    const before = t.calls().length
    expect((await t.run(linked)).error).toBe("desktop_disabled")
    expect(t.calls()).toHaveLength(before)
    expect(open).not.toHaveBeenCalled()
  } finally { await t.done() }
})

it("平台指定深度时，新会话和后续切换都在同一 Codex 会话回读后仅提问一次", async () => {
  const open = vi.fn(async () => { throw Error("unexpected desktop") })
  const t = setup(open)
  try {
    const first = { ...t.start(), thought: "high" }
    expect((await t.run(first)).text).toBe("ok")
    const next = { ...first, required: true, thought: "low" }
    expect((await t.run(next)).text).toBe("ok")
    const calls = t.calls()
    const prompts = calls.filter(c => c.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[1].s).toEqual(prompts[0].s)
    expect(calls.filter(c => c.option === "effort").map(c => c.v)).toEqual(["high", "low"])
    expect((await t.run({ ...next, thought: "unknown" })).error).toBe("thought_unavailable")
    writeFileSync(join(t.home, "wrong-depth"), "")
    expect((await t.run(next)).status).toBe("failed")
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(2)
    expect(open).not.toHaveBeenCalled()
  } finally { await t.done() }
})

it("已绑定的桌面会话切换深度时恢复原生会话，授权撤销后不再加载", async () => {
  const open = desktopFixture(() => ({ cwd: t.home, reasoningEffort: "max" }))
  const t = setup(open)
  try {
    const first = t.start()
    expect((await t.run(first)).text).toBe("ok")
    const next = { ...first, required: true, thought: "low" }
    expect((await t.run(next)).text).toBe("ok")
    expect(new Set(t.calls().filter(c => c.method === "session/prompt").map(c => c.s)).size).toBe(1)
    rmSync(t.file)
    expect((await t.run(next)).error).toBe("codex_mode_unavailable")
    expect(t.calls().filter(c => c.method === "session/load")).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
  } finally { await t.done() }
})

it("平台换档后打开原会话，深度一致时由桌面端接续一次，换成不同档位时不发送", async () => {
  const events: string[] = []
  const open = desktopFixture(() => ({ cwd: t.home, reasoningEffort: "low" }), events, 2)
  const t = setup(open)
  try {
    const cmd = { ...t.start(), platformControls: true as const }
    expect((await t.run(cmd)).text).toBe("ok")
    const next = { ...cmd, required: true, thought: "low" }
    expect((await t.run(next)).text).toBe("ok")
    expect(open).not.toHaveBeenCalled()
    const original = t.calls().find(c => c.method === "session/prompt").s
    writeFileSync(join(t.home, "busy"), "")
    expect(await t.run(next)).toMatchObject({ status: "complete", text: "desktop", desktop: true, bound: true })
    expect((await t.run({ ...next, thought: "high" })).error).toBe("codex_desktop_settings")
    expect(open.mock.calls.map(([id]) => id)).toEqual([original, original])
    expect(events.filter(event => event === "thread/queue/add")).toHaveLength(1)
    expect(t.calls().filter(c => c.method === "session/new")).toHaveLength(1)
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(2)
  } finally { await t.done() }
}, 12000)

it("syncs only a pinned owner's idle thread, preserves later local edits and rejects stale Web replays", async () => {
  let effort = "high", model = "one", writes = 0, active = false
  const t = setup(async id => ({
    shared: true, close() {},
    async call(method, params) {
      if (method === "thread/read") return { thread: { id, cwd: t.home, model, reasoningEffort: effort, status: { type: active ? "active" : "idle" } } }
      if (method === "model/list") return { data: ["one","two"].map(model => ({ model, supportedReasoningEfforts: ["low","high"].map(reasoningEffort => ({ reasoningEffort })) })) }
      if (method === "thread/queue/list") return { data: [], nextCursor: null }
      if (method === "thread/turns/list") return { data: [{ id: "first", status: "completed",
        items: [{ type: "userMessage", content: [{ type: "text", text: "hi" }] }] }] }
      if (method !== "thread/settings/update") throw Error("unexpected")
      writes++
      model = String(params.model)
      effort = String(params.effort)
      return {}
    },
  }))
  try {
    const mine = t.start()
    const { scope, cwd, codexOwner } = mine
    const sync = (at: number, m = "two", thought = "low") =>
      t.runner.syncSettings({ scope, cwd, codexOwner, preset: "codex", at, model: m, thought })
    const at = Date.now() - 500
    expect(await sync(at)).toEqual({ state: "unavailable" })
    await t.run(mine)
    expect(await sync(at)).toMatchObject({ state: "ready", at, model: "two", thought: "low" })
    expect(writes).toBe(1)
    model = "one"
    effort = "high"
    const local = await sync(at)
    expect(local).toMatchObject({ state: "ready", model: "one", thought: "high" })
    expect(await sync(at - 1)).toEqual(local)
    expect(writes).toBe(1)
    active = true
    expect(await sync(Date.now()+1)).toEqual({ state: "pending" })
    active = false
    expect(await sync(Date.now()+2, "bad")).toEqual({ state: "pending" })
    rmSync(t.file)
    expect(await sync(Date.now()+3)).toEqual({ state: "unavailable" })
    expect(writes).toBe(1)
  } finally { await t.done() }
})

it("syncs an ordinary owner's existing binding without granting full access or crossing owners or generations", async () => {
  const open = vi.fn(async (id: string) => ({
    shared: true as const, close() {},
    async call(method: string): Promise<unknown> {
      if (method !== "thread/read") throw Error(method)
      return { thread: { id, cwd: t.home, model: "one", reasoningEffort: "high", status: { type: "idle" } } }
    },
  }))
  const t = setup(open)
  try {
    rmSync(t.file)
    const identity = { ownerId: 41, agentId: "pm", hostId: "mac" }
    const mine = { ...t.start(), platformControls: true as const, personal: identity }
    const guest = t.start(42)
    const stale = t.start(41, "pm", 3)
    const sync = ({ scope, cwd, codexOwner }: TurnStart, personal = identity) =>
      t.runner.syncSettings({ scope, cwd, codexOwner, personal, preset: "codex", at: 0 })
    expect(await sync(mine)).toEqual({ state: "unavailable" })
    for (const turn of [mine, guest, stale]) await t.run(turn)
    for (const turn of [guest, stale, { ...mine, codexOwner: guest.codexOwner }])
      expect(await sync(turn)).toEqual({ state: "unavailable" })
    expect(await sync(mine, { ...identity, agentId: "other" })).toEqual({ state: "unavailable" })
    expect(open).not.toHaveBeenCalled()
    expect(await sync(mine)).toMatchObject({ state: "ready", model: "one", thought: "high" })
    expect(t.calls().some(c => c.v === "agent-full-access")).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
  } finally { await t.done() }
})

it("submits an ordinary owner's busy thread once through the shared service without elevating", async () => {
  const events: string[] = []
  const fixture = desktopFixture(() => ({ cwd: t.home, reasoningEffort: "low", status: { type: "idle" } }), events)
  const t = setup(async id => ({ ...await fixture(id), shared: true }))
  try {
    rmSync(t.file)
    const mine = { ...t.start(), platformControls: true as const, personal: { ownerId: 41, agentId: "pm", hostId: "mac" } }
    expect((await t.run(mine)).status).toBe("complete")
    writeFileSync(join(t.home, "busy"), "")
    const next = { ...mine, required: true, syncedSettings: true as const, model: "m", thought: "low" }
    expect(await t.run(next)).toMatchObject({ text: "desktop", desktop: true, status: "complete" })
    expect((await t.run({ ...next, personal: undefined })).error).toBe("desktop_disabled")
    expect(fixture).toHaveBeenCalledOnce()
    expect(events.filter(e => e === "thread/queue/add")).toHaveLength(1)
    expect(t.calls().filter(c => c.method === "session/new")).toHaveLength(1)
    expect(t.calls().some(c => c.v === "agent-full-access")).toBe(false)
  } finally { await t.done() }
}, 12000)

it("resumes only a bound owner employee through its original writer without enabling general collaboration", async () => {
  let mode: "sync" | "collaborate" = "sync"
  const events: string[] = []
  const fixture = desktopFixture(() => ({cwd:t.home,reasoningEffort:"low"}),events)
  const t = setup(async id => {
    const client = await fixture(id)
    return {shared:true,close:client.close,call:async(method,p) => {
      if (method !== "thread/resume") return client.call(method,p)
      const settings = {model:"m",reasoningEffort:"low",cwd:t.home}
      return {...settings,thread:{...settings,id,status:{type:"idle"}},approvalPolicy:"never",
        sandbox:{type:"dangerFullAccess"},collaborationMode:{mode:"default",settings:{model:"m",reasoning_effort:"low"}}}
    }}
  },()=>mode)
  try {
    rmSync(t.file)
    const personal = {ownerId:41,agentId:"pm",hostId:"mac"}
    const mine = {...t.start(),platformControls:true as const,personal}
    expect((await t.run(mine)).status).toBe("complete")
    const ownerSession = {...personal,conversationId:mine.codexOwner!.conversationId}
    const next = {...mine,ownerSession,employee:{...ownerSession,agentOwnerId:41},syncedSettings:true as const,
      model:"m",thought:"low",required:true}
    writeFileSync(join(t.home,"busy"),"")
    expect((await t.run({...next, ownerSession:undefined})).error).toBe("session_restore_failed")
    expect((await t.run({...next, employee:undefined})).error).toBe("codex_session_busy")
    expect(fixture).not.toHaveBeenCalled()
    const result = await t.run(next)
    expect(result).toMatchObject({status:"complete",desktop:true,text:"desktop",selection:{model:"m",thought:"low"}})
    t.runner.handle({...next,id:result.id})
    expect(events.filter(x=>x==="thread/queue/add")).toHaveLength(1)
    expect(events).not.toContain("thread/settings/update")
    mode = "collaborate"
    const sync = t.runner.syncSettings({scope:mine.scope,cwd:t.home,preset:"codex",codexOwner:mine.codexOwner,personal,at:0})
    const resumed = t.run({...next, codexLive:true})
    await sync
    expect(await resumed).toMatchObject({status:"complete",desktop:true,selection:{model:"m",thought:"low"}})
    expect(events.filter(x=>x==="thread/queue/add")).toHaveLength(2)
    expect(t.calls().filter(c=>c.method==="session/new")).toHaveLength(1)
  } finally {await t.done()}
},15000)

it("unarchives only the confirmed owner employee binding, then loads and prompts once on that same ID", async () => {
  const t = setup(undefined, () => "sync", true)
  try {
    rmSync(t.file)
    const personal = { ownerId: 41, agentId: "pm", hostId: "mac" }
    const mine = { ...t.start(), platformControls: true as const, personal }
    expect((await t.run(mine)).status).toBe("complete")
    const ownerSession = { ...personal, conversationId: mine.codexOwner!.conversationId }
    const next = { ...mine, ownerSession, employee: { ...ownerSession, agentOwnerId: 41 }, required: true }
    const session = t.calls().find(c => c.method === "session/prompt").s
    const mark = (name: string) => writeFileSync(join(t.home, name), "")
    mark("archived")
    expect((await t.run({ ...mine, required: true })).status).toBe("failed")
    for (const bad of ["legacy", "missing", "wrong-id", "wrong-cwd"]) {
      mark(bad)
      expect((await t.run(next)).status, bad).toBe("failed")
      rmSync(join(t.home, bad))
    }
    expect(t.calls().some(c => c.method === "_session/unarchive")).toBe(false)
    mark("stuck")
    expect((await t.run(next)).status).toBe("failed")
    expect(t.calls().filter(c => c.method === "_session/unarchive")).toHaveLength(1)
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(1)
    rmSync(join(t.home, "stuck"))
    mark("lost-ack")
    expect((await t.run(next)).status).toBe("failed")
    expect(t.calls().filter(c => c.method === "_session/unarchive")).toHaveLength(2)
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(1)
    rmSync(join(t.home, "lost-ack"))
    mark("archived")
    const start = t.calls().length
    const outcome = await t.run(next)
    expect(outcome, outcome.error).toMatchObject({ status: "complete", text: "ok", bound: true })
    t.runner.handle({ ...next, id: outcome.id })
    const calls = t.calls().slice(start)
    expect(calls.every(c => c.s === session)).toBe(true)
    expect(calls.filter(c => c.method !== "session/set_config_option").map(c => c.method)).toEqual([
      "session/load", "_session/batch_get", "_session/unarchive", "_session/batch_get", "session/load", "session/prompt",
    ])
    expect(calls.some(c => c.v === "agent-full-access")).toBe(true)
    expect(t.calls().filter(c => c.method === "session/new")).toHaveLength(1)
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(2)
  } finally { await t.done() }
}, 15000)

it("原桌面离线时不启动，恢复后人工改写历史不会发出第二条提问", async () => {
  let connected = false
  const t = setup(undefined, () => "sync", true, () => connected)
  try {
    const mine = t.start()
    expect((await t.run(mine)).error).toBe("desktop_offline")
    connected = true
    expect((await t.run(mine)).text).toBe("ok")
    connected = false
    const count = t.calls().length
    expect((await t.run({ ...mine, required: true })).error).toBe("desktop_offline")
    expect(t.calls()).toHaveLength(count)
    connected = true
    writeFileSync(join(t.home,"manual"), "")
    expect((await t.run({ ...mine, required: true })).error).toBe("desktop_history_changed")
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(1)
  } finally { await t.done() }
})

it("status and confirmed compaction preserve the verified user chain across restart", async () => {
  const t = setup(undefined, () => "sync", true)
  try {
    const first = t.start()
    const empty = await t.run({ ...first, text: "/compact" })
    expect(empty.error).toBe("compact_unavailable")
    expect(empty.bound).not.toBe(true)
    const status = await t.run({ ...first, text: "/status" })
    expect(status.text, status.error).toBe("status")
    expect(status.bound).not.toBe(true)
    t.restart()
    expect((await t.run(first)).text).toBe("ok")
    const next = { ...first, required: true }
    expect((await t.run({ ...next, text: "/status" })).text).toBe("status")
    expect((await t.run({ ...next, text: "/compact" })).text).toContain("已压缩")
    t.restart()
    expect((await t.run({ ...next, text: "after" })).text).toBe("ok")
    writeFileSync(join(t.home, "mismatch"), "")
    expect((await t.run({ ...next, text: "/compact" })).error).toBe("desktop_unconfirmed")
    expect((await t.run(next)).error).toBe("desktop_unconfirmed")
  } finally { await t.done() }
}, 15000)

it.each(["repeat", "silent"])("rejects %s replay permanently even after reconnect", async kind => {
  const t = setup(undefined, () => "sync")
  try {
    const first = t.start()
    expect((await t.run(first)).text).toBe("ok")
    writeFileSync(join(t.home, kind), "")
    const next = { ...first, required: true }
    expect((await t.run(next)).error).toBe("desktop_history_changed")
    rmSync(join(t.home, kind))
    t.restart()
    expect((await t.run(next)).error).toBe("desktop_history_changed")
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(1)
  } finally { await t.done() }
})

// Codex returns only the question and the final answer in a turn summary.
// The adapter replays the additional user item in the full, paginated history.
it.each(["answer", "cancel", "decline", "old lock", "mirror lock", "wrong replay", "unrelated message", "truncated", "changed id", "stop during check"])(
  "Codex 追问回执只在原生记录与 ACP 回放均匹配时允许续聊：%s", async scenario => {
    const title = "问".repeat(206)
    const locked = scenario.endsWith("lock")
    const answer = scenario === "cancel" || locked ? "The user cancelled the question form without answering."
      : scenario === "decline" ? "The user declined to answer this question." : "选择二"
    const question = { type: "agentMessage", id: "call_test", delivery: "async", questions: [{ title }] }
    const body = [{ answer, question: title, questionItemId: JSON.stringify(["request_user_input_async", question.id, 0]) }]
    const reply = "<send_user_message_question_reply>\n" + JSON.stringify(body) + "\n</send_user_message_question_reply>"
    const user = (text: string) => ({ type: "userMessage", id: randomUUID(), content: [{ type: "text", text }] })
    const original = user("hi"), receipt = { ...user(reply), clientId: randomUUID() }
    const final = { type: "agentMessage", id: "final", text: "ok", phase: "final_answer" }
    const summary = scenario === "changed id" ? user("hi") : original
    const turns = [{ id: "one", status: "completed", items: [summary, final] }]
    const entries = [original, question, receipt, final].map(item => ({ turnId: "one", item }))
    if (scenario === "unrelated message") entries.push({ turnId: "one", item: user("manual") })
    let readable = !locked
    let checking = false
    let interrupt: (() => void) | undefined
    const t = setup(async id => ({
      shared: true, close() {},
      async call(method, params) {
        expect(params.threadId).toBe(id)
        if (!readable) throw Error("unavailable")
        if (method === "thread/read")
          return { thread: { id, cwd: t.home, status: { type: "notLoaded" }, model: "m", reasoningEffort: "high" } }
        if (method === "thread/queue/list") return { data: [], nextCursor: null }
        if (method === "thread/turns/list") return { data: [...turns].reverse(), nextCursor: null }
        if (method === "thread/items/list") {
          if (!params.cursor) return { data: entries.slice(0, 2), nextCursor: "more" }
          interrupt?.()
          if (scenario === "truncated" || checking) return { data: [], nextCursor: null }
          return { data: entries.slice(2), nextCursor: null }
        }
        throw Error("unexpected write")
      },
    }), () => "sync", true)
    try {
      rmSync(t.file)
      const mine = t.start()
      const personal = { ownerId: 41, agentId: "pm", hostId: "mac" }
      const ownerSession = { ...personal, conversationId: mine.codexOwner!.conversationId }
      const start = { ...mine, personal, platformControls: true as const, ownerSession, employee: { ...ownerSession, agentOwnerId: 41 } }
      expect((await t.run(start)).status).toBe("complete")
      const native = t.calls().find(c => c.method === "session/prompt").s
      const rendered = "> " + title + "\n\n" + answer
      writeFileSync(join(t.home, native), JSON.stringify(["hi", scenario === "wrong replay" ? "manual" : rendered]))
      const next = { ...start, required: true, text: "follow up" }
      const sends = () => t.calls().filter(c => c.method === "session/prompt").length
      if (scenario === "stop during check") {
        const id = randomUUID()
        interrupt = () => {
          interrupt = undefined
          t.runner.handle({ t: "turn.cancel", id, scope: next.scope })
        }
        t.runner.handle({ ...next, id })
        await vi.waitFor(() => expect(t.runner.running).toBe(0))
        expect(interrupt).toBeUndefined()
        expect(sends()).toBe(1)
        t.restart()
      }
      if (!readable) {
        expect((await t.run(next)).error).toBe("desktop_history_changed")
        readable = true
        t.restart()
        const check = { ...ownerSession, t: "session.check" as const, id: randomUUID(), scope: mine.scope,
          preset: "codex" as const, cwd: t.home, mirror: scenario === "mirror lock" ? { revision: randomUUID() } : undefined }
        checking = true
        expect(await t.runner.inspectSession(check)).toBe("changed")
        checking = false
        expect(await t.runner.inspectSession(check)).toBe("ready")
        expect(sends()).toBe(1)
      }
      const state = await t.run(next)
      if (["wrong replay", "unrelated message", "truncated", "changed id"].includes(scenario)) {
        expect(state.error).toBe("desktop_history_changed")
        expect(sends()).toBe(1)
        return
      }
      expect(state.status).toBe("complete")
      expect(sends()).toBe(2)
      const followUp = user(next.text)
      turns.push({ id: "two", status: "completed", items: [followUp, { ...final, id: "final2" }] })
      entries.push({ turnId: "two", item: followUp }, { turnId: "two", item: { ...final, id: "final2" } })
      t.restart()
      expect((await t.run({ ...next, text: "third" })).status).toBe("complete")
      expect(sends()).toBe(3)
    } finally { await t.done() }
  },
)

it("persists the send barrier across a lost reply and daemon restart", async () => {
  const t = setup(undefined, () => "sync")
  try {
    const first = t.start()
    writeFileSync(join(t.home, "dropped"), "")
    expect((await t.run(first)).status).not.toBe("complete")
    t.restart()
    rmSync(join(t.home, "dropped"))
    expect((await t.run({ ...first, required: true })).error).toBe("desktop_unconfirmed")
    expect(t.calls().filter(c => c.method === "session/prompt")).toHaveLength(1)
  } finally { await t.done() }
})

it("checks identity and native queue without launching ACP or resuming the thread", async () => {
  let connected = true, busy = true, duplicate = false
  const calls: string[] = []
  const t = setup(async id => ({
    close() {},
    async call(method) {
      calls.push(method)
      if (method === "thread/read") return { thread: { id, cwd: t.home, model: "m", reasoningEffort: "low", status: { type: "idle" } } }
      if (method === "thread/queue/list") return { data: busy ? [{}] : [], nextCursor: null }
      if (method === "thread/turns/list") return { data: Array.from({ length: duplicate ? 2 : 1 }, (_, i) => ({
        id: "turn-" + i, status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "hi" }] }],
      })) }
      throw Error(method)
    },
  }), () => "sync", false, () => connected)
  try {
    const first = t.start()
    const q = { t: "session.check" as const, id: randomUUID(), scope: first.scope, ownerId: 41, agentId: "pm", hostId: "mac",
      conversationId: first.codexOwner!.conversationId, preset: "codex" as const, cwd: t.home }
    const check = () => t.runner.inspectSession(q)
    expect(await check()).toBe("ready")
    expect((await t.run(first)).status).toBe("complete")
    expect(await t.runner.inspectSession({ ...q, ownerId: 42 })).toBeUndefined()
    expect(calls).toEqual([])
    expect(await check()).toBe("desktop")
    busy = false
    expect(await check()).toBe("ready")
    duplicate = true
    expect(await check()).toBe("changed")
    connected = false
    expect(await check()).toBe("offline")
    expect(calls.every(name => ["thread/read", "thread/turns/list", "thread/queue/list"].includes(name))).toBe(true)
    expect(t.calls().filter(c => c.method === "session/load")).toHaveLength(0)
  } finally { await t.done() }
})

it.each(["aligned", "extra turn", "hidden steer", "no items", "offline", "disabled", "queued", "wrong owner", "revoked"] as const)(
  "checks automatic Codex sync locally, with no history disclosure: %s", async scenario => {
    const first = { id: "original", type: "userMessage", content: [{ type: "text", text: "hi" }] }
    const foreign = { ...first, id: "external", content: [{ type: "text", text: "private" }] }
    const calls: string[] = []
    const t = setup(async id => ({
      shared: true, close() {},
      async call(method) {
        calls.push(method)
        if (method === "thread/read") return { thread: { id, cwd: t.home, model: "m", reasoningEffort: null, status: { type: "notLoaded" } } }
        if (method === "thread/queue/list") return { data: scenario === "queued" ? [{}] : [], nextCursor: null }
        if (method === "thread/turns/list") return { data: [
          ...(scenario === "extra turn" ? [{ id: "more", status: "completed", items: [foreign] }] : []),
          { id: "base", status: "completed", items: [first] },
        ] }
        if (method === "thread/items/list" && scenario !== "no items") return { data: [
          { turnId: "base", item: first },
          ...(scenario === "hidden steer" ? [{ turnId: "base", item: foreign }] : []),
        ] }
        throw Error("unexpected method")
      },
    }), () => scenario === "disabled" ? "off" : scenario === "revoked" ? "sync" : "auto", true, () => scenario !== "offline")
    try {
      rmSync(t.file)
      const mine = t.start()
      const personal = { ownerId: 41, agentId: "pm", hostId: "mac" }
      const ownerSession = { ...personal, conversationId: mine.codexOwner!.conversationId }
      const start = { ...mine, personal, platformControls: true as const, ownerSession,
        employee: { ...ownerSession, agentOwnerId: 41 }, codexAutoSync: true as const }
      if (scenario === "revoked") {
        writeFileSync(t.file, JSON.stringify({nodeId:"peer", ownerId:41, hostId:"mac", generation:2, agentId:"pm", agentName:"PM", cwd:t.home}), {mode:0o600})
        await t.run({ ...mine, personal, platformControls: true })
        rmSync(t.file)
        const detail: {aligned?: true} = {}
        expect(await t.runner.inspectSession({ ...ownerSession, agentName: "PM", t: "session.check", id: randomUUID(),
          scope: mine.scope, preset: "codex", cwd: t.home, detail: true, align: true }, detail)).toBe("offline")
        expect(detail.aligned).toBeUndefined()
        expect(calls).toEqual([])
        return
      }
      const state = await t.run(start)
      const isolated = scenario === "offline" || scenario === "disabled"
      expect(state.status).toBe("complete")
      expect(!!state.codexAutoSync).toBe(!isolated)
      t.restart()
      const detail: { aligned?: true } = {}
      const result = await t.runner.inspectSession({ ...ownerSession, ownerId: scenario === "wrong owner" ? 42 : 41,
        t: "session.check", id: randomUUID(), scope: mine.scope, preset: "codex", cwd: t.home, detail: true, align: true }, detail)
      expect(detail).not.toHaveProperty("pair")
      expect(JSON.stringify(detail)).not.toContain("private")
      expect(!!detail.aligned).toBe(scenario === "aligned")
      if (scenario === "aligned") expect(result).toBe("ready")
      if (isolated) expect(result).toBe("background")
      if (isolated || scenario === "wrong owner") expect(calls).toEqual([])
      expect(calls.every(m => ["thread/read", "thread/queue/list", "thread/turns/list", "thread/items/list"].includes(m))).toBe(true)
    } finally { await t.done() }
  },
)
