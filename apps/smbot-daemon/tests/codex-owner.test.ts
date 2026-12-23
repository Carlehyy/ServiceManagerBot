import { createHash, randomUUID } from "node:crypto"
import { realpathSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, expect, vi } from "vitest"
import { silentLogger } from "../src/log.js"
import { TurnRunner } from "../src/turns.js"
import type { TurnState, TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"

const child = `
const fs=require('fs'),exists=fs.existsSync
let loads=0
require('readline').createInterface({input:process.stdin}).on('line',line=>{
const {method,params:p,id}=JSON.parse(line)
if(!method)return
const send=data=>console.log(JSON.stringify({jsonrpc:"2.0",...data}))
const result=v=>send({id,result:v})
const error=()=>send({id,error:{code:-32600,message:"busy",data:{reason:"thread_active_writer"}}})
const mode=value=>({id:"mode",category:"mode",type:"select",currentValue:value,options:[{group:"sandbox",options:[{value:"agent-full-access"}]}]})
if(method==="initialize")return result({protocolVersion:1,agentCapabilities:{loadSession:true}})
fs.appendFileSync("calls",JSON.stringify({method,s:p.sessionId,v:p.value})+"\\n")
if(method==="session/new")return result({sessionId:require("crypto").randomUUID(),configOptions:[mode("agent")]})
if(method==="session/load"){
 if(exists("busy")||exists("once")&&loads++===0)return error()
 return result({configOptions:[mode("agent")]})
}
if(method==="session/set_config_option")return result({configOptions:[mode(exists("wrong")?"agent":p.value)]})
if(method==="session/prompt"){
 if(exists("rejectPrompt"))return error()
 send({method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}})
 return result({stopReason:"end_turn"})
}
})`

function setup(desktop?: ConstructorParameters<typeof TurnRunner>[0]["desktop"]) {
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
  const runner = new TurnRunner({
    desktop,
    home,
    nodeId: policy.nodeId,
    pairingGeneration: () => policy.generation,
    log: silentLogger,
    capacity: () => 16,
    launch: async () => ({ file: process.execPath, args: ["-e", child], env: {} }),
    send: (s) => out.push(s),
  })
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
    runner,
    home,
    file,
    calls,
    done() {
      runner.close()
      rmSync(home, { force: true, recursive: true })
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
    t.done()
  }
}, 12000)

it("blocks prompts when the adapter does not confirm full access", async () => {
  const t = setup()
  try {
    writeFileSync(join(t.home, "wrong"), "")
    expect((await t.run(t.start())).error).toBe("codex_mode_unavailable")
    expect(t.calls().some((x) => x.method === "session/prompt")).toBe(false)
  } finally {
    t.done()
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
    t.done()
  }
}, 12000)

it("lets the desktop execute a busy pinned owner's turn once, even during replay, without routing guests", async () => {
  const added: Record<string, unknown>[] = []
  const close = vi.fn()
  const desktop = vi.fn(async (threadId: string) => ({
    close,
    async call(method: string, p: Record<string, unknown>) {
      expect(p.threadId).toBe(threadId)
      if (method === "thread/read") return { thread: { id: threadId, cwd: t.home, model: "m", reasoningEffort: "max" } }
      if (method === "thread/queue/list") return { data: [], nextCursor: null }
      if (method === "thread/queue/add") {
        added.push(p)
        return { queuedSubmission: { ...p, id: randomUUID() } }
      }
      if (method === "thread/turns/list") return { data: added.length ? [
        { id: "other", status: "completed", items: [{ type: "agentMessage", text: "foreign" }] },
        { id: "mine", status: "completed", items: [
          { type: "userMessage", clientId: added[0]!.clientUserMessageId, content: added[0]!.input },
          { type: "agentMessage", phase: "final_answer", text: "matched" },
        ] },
      ] : [] }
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
  } finally { t.done() }
}, 12500)
