import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { silentLogger } from "../src/log.js"
import { TurnRunner } from "../src/turns.js"
import type { TurnState } from "../../smbot/src/agent/acp/turn-protocol.js"

const fixture = `
const fs = require('fs')
require('readline').createInterface({input:process.stdin}).on('line', line => {
 const {method,id,params} = JSON.parse(line)
 if(!method) return
 const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}))
 const result = value => send({id,result:value})
 if(method==="initialize") return result({protocolVersion:1,agentCapabilities:{loadSession:true}})
 fs.appendFileSync("calls", JSON.stringify({method,params})+"\\n")
 if(method==="session/new") return result({sessionId:require("crypto").randomUUID()})
 if(method==="session/load") {
   if(fs.existsSync('reject')) return send({id,error:{code:-32602,message:"unknown"}})
   return result({models:{currentModelId:"first",availableModels:[{modelId:"first"},{modelId:"second"}]}})
 }
 if(method==="session/set_model") return result({})
 if(method==="session/prompt") {
   send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}})
   setTimeout(()=>result({stopReason:"end_turn"}),100)
 }
})`

it("resends until acknowledged, never reexecutes, loads the original thread after restart and isolates scopes", async () => {
  const home = mkdtempSync(join(tmpdir(), "turns-"))
  const output: TurnState[] = []
  let online = false
  const open = () =>
    new TurnRunner({
      home,
      nodeId: "peer",
      log: silentLogger,
      launch: async () => ({ file: process.execPath, args: ["-e", fixture], env: { ...process.env } as Record<string, string> }),
      send: (state) => {
        if (online) output.push(state)
      },
      capacity: () => 4,
    })
  let runner = open()
  const key = { id: randomUUID(), scope: "a".repeat(64) }
  const start = {
    t: "turn.start",
    ...key,
    cwd: home,
    preset: "codex",
    text: "hello",
    history: "old",
    required: false,
    deadline: Date.now() + 60000,
  } as const
  const wait = async (id: string) =>
    vi.waitFor(() => expect(output.some((s) => s.id === id && s.status === "complete")).toBe(true), { timeout: 5000 })
  try {
    runner.handle(start)
    runner.handle(start)
    await vi.waitFor(() => expect(runner.running).toBe(0), { timeout: 5000 })
    runner.close()
    runner = open()
    online = true
    runner.replay()
    await wait(key.id)
    const seq = output.at(-1)!.seq
    runner.handle({ t: "turn.ack", ...key, seq: seq - 1 })
    runner.replay()
    expect(output.filter((s) => s.status === "complete")).toHaveLength(2)
    runner.handle({ t: "turn.ack", ...key, seq })
    output.length = 0
    runner.handle(start)
    runner.replay()
    expect(output).toHaveLength(0)
    const second = { ...start, id: randomUUID(), required: true, model: "second" }
    const other = { ...start, id: randomUUID(), scope: "b".repeat(64) }
    runner.handle(second)
    runner.handle(other)
    await Promise.all([wait(second.id), wait(other.id)])
    writeFileSync(join(home, "reject"), "")
    const rejected = { ...second, id: randomUUID() }
    runner.handle(rejected)
    await vi.waitFor(() => expect(output.some((s) => s.id === rejected.id && s.error === "session_restore_failed")).toBe(true))
    const missing = { ...second, scope: "c".repeat(64), id: randomUUID() }
    runner.handle(missing)
    await vi.waitFor(() => expect(output.some((s) => s.id === missing.id && s.error === "session_restore_failed")).toBe(true))
    const calls = readFileSync(join(home, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const prompts = calls.filter((c) => c.method === "session/prompt").map((c) => c.params)
    expect(prompts).toHaveLength(3)
    expect(calls.filter((c) => c.method === "session/new")).toHaveLength(2)
    expect(calls.filter((c) => c.method === "session/load").map((c) => c.params.sessionId)).toEqual([
      prompts[0].sessionId,
      prompts[0].sessionId,
    ])
    expect(calls.find((c) => c.method === "session/set_model").params).toEqual({
      sessionId: prompts[0].sessionId,
      modelId: "second",
    })
    expect(prompts.filter((p) => p.sessionId === prompts[0].sessionId).map((p) => p.prompt[0].text)).toEqual([
      "oldhello",
      "hello",
    ])
  } finally {
    runner.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 15000)

it("limits concurrent work, rejects forged cancels and keeps the partial reply if the daemon itself stops", async () => {
  const home = mkdtempSync(join(tmpdir(), "turns-"))
  const states: TurnState[] = []
  const open = () =>
    new TurnRunner({
      home,
      nodeId: "local",
      log: silentLogger,
      capacity: () => 1,
      send: (state) => states.push(state),
      launch: async () => ({
        file: process.execPath,
        args: ["-e", fixture.replace(",100)", ",20000)")],
        env: { ...process.env } as Record<string, string>,
      }),
    })
  let runner = open()
  const first = {
    t: "turn.start",
    id: randomUUID(),
    scope: "a".repeat(64),
    preset: "codex",
    cwd: home,
    deadline: Date.now() + 60000,
    text: "hello",
    history: "",
    required: false,
  } as const
  try {
    runner.handle(first)
    runner.handle({ ...first, id: randomUUID(), scope: "d".repeat(64) })
    expect(states.at(-1)?.error).toBe("acp_host_busy")
    runner.handle({ t: "turn.cancel", id: first.id, scope: "d".repeat(64) })
    await vi.waitFor(() => expect(states.at(-1)?.text).toBe("answer"), { timeout: 4000 })
    runner.close()
    runner = open()
    runner.replay()
    expect(states.at(-1)).toMatchObject({ status: "interrupted", error: "process_lost", text: "answer" })
    runner.handle(first)
    expect(runner.running).toBe(0)
  } finally {
    runner.close()
    rmSync(home, { recursive: true, force: true })
  }
})
