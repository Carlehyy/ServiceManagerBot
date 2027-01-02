import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import "./fixtures/private-env.js"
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
      launch: async () => ({
        file: process.execPath,
        args: ["-e", fixture],
        env: { ...process.env } as Record<string, string>,
      }),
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
    const cancelled = { ...start, id: randomUUID() }
    runner.handle({ t: "turn.cancel", id: cancelled.id, scope: cancelled.scope })
    runner.close()
    runner = open()
    runner.handle(cancelled)
    expect(runner.running).toBe(0)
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
    await vi.waitFor(() =>
      expect(output.some((s) => s.id === rejected.id && s.error === "session_restore_failed")).toBe(true),
    )
    const missing = { ...second, scope: "c".repeat(64), id: randomUUID() }
    runner.handle(missing)
    await vi.waitFor(() =>
      expect(output.some((s) => s.id === missing.id && s.error === "session_restore_failed")).toBe(true),
    )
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
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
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
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it("pins ZCode backends across restarts, separates concurrent alias writers and refuses a changed or empty alias", async () => {
  const home = mkdtempSync(join(tmpdir(), "turn-alias-"))
  vi.stubEnv("ZCODE_HOME", home)
  mkdirSync(join(home, "v2"))
  const path = join(home, "agents", "zcode", "a".repeat(64), ".zcode/v2/acp-lazy-sessions.json")
  const cache = "cli/plugins/cache/zcode-plugins-official/pdf/1.0.0"
  const zcode = zcodeFixture(cache)
  const states: TurnState[] = []
  const open = () =>
    new TurnRunner({
      home,
      nodeId: "peer",
      log: silentLogger,
      capacity: () => 8,
      send: (s) => states.push(s),
      launch: async () => ({ file: process.execPath, args: ["-e", zcode], env: {} }),
    })
  let runner = open()
  const start = (scope: string, required = false) =>
    runner.handle({
      t: "turn.start",
      id: randomUUID(),
      scope,
      cwd: home,
      preset: "zcode",
      required,
      deadline: Date.now() + 30000,
      text: "ask",
      history: "",
    })
  const drain = () => vi.waitFor(() => expect(runner.running).toBe(0), { timeout: 8000 })
  const calls = () =>
    readFileSync(join(home, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  try {
    const scopes = ["a", "b", "c", "d"].map((c) => c.repeat(64))
    const retained = () => scopes.filter(scope => existsSync(join(home, "agents", "zcode", scope, ".zcode", cache)))
    scopes.forEach((s) => start(s))
    await drain()
    expect(states.filter((s) => s.status === "complete")).toHaveLength(4)
    await vi.waitFor(() => expect(retained()).toHaveLength(1), { timeout: 3000 })
    expect(existsSync(join(home, "v2", "acp-lazy-sessions.json"))).toBe(false)
    const table = Object.assign({}, ...scopes.map(scope => JSON.parse(readFileSync(path.replace(scopes[0]!, scope), "utf8"))))
    expect(Object.keys(table)).toHaveLength(4)
    const backends = Object.keys(table).map((id) => table[id].zcodeSid)
    expect(new Set(backends).size).toBe(4)
    runner.close()
    // Recreate an 0.8.0 database without backend pins. Preserve the original aliases.
    const file = join(home, "turns-" + createHash("sha256").update("peer").digest("hex") + ".sqlite")
    const db = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(file)
    db.exec("DROP TABLE zcode_backends")
    db.close()
    runner = open()
    await vi.waitFor(() => expect(retained()).toHaveLength(0), { timeout: 3000 })
    scopes.forEach((s) => start(s, true))
    await drain()
    const prompts = calls().filter((c) => c.method === "session/prompt")
    expect(
      prompts
        .slice(4)
        .map((c) => c.params.sessionId)
        .sort(),
    ).toEqual(backends.sort())
    const n = calls().length
    const wrongDir = Object.fromEntries(Object.keys(table).map((k) => [k, { ...table[k], cwd: tmpdir() }]))
    for (const key of Object.keys(table)) table[key].zcodeSid = randomUUID()
    for (const input of [wrongDir, table, Object.fromEntries(Object.keys(table).map((k) => [k, { cwd: home }])), {}]) {
      writeFileSync(path, JSON.stringify(input))
      start(scopes[0]!, true)
      await drain()
      expect(states.at(-1)?.error).toBe("zcode_binding_invalid")
    }
    writeFileSync(path, "broken")
    start(scopes[0]!, true)
    await drain()
    expect(states.at(-1)?.error).toBe("zcode_binding_invalid")
    expect(readFileSync(path, "utf8")).toBe("broken")
    expect(calls()).toHaveLength(n)
  } finally {
    runner.close()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}, 15000)

it.each([
  ["deepseek", "session private-id is already owned by an active write handle"],
  ["codex", "This Codex session is in use by another Codex client"],
])("reports a locked %s session without switching threads or exposing the owner", async (preset, message) => {
  const home = mkdtempSync(join(tmpdir(), "dsh-lock-"))
  const states: TurnState[] = []
  const runner = new TurnRunner({
    home,
    nodeId: "test",
    log: silentLogger,
    capacity: () => 2,
    send: (s) => states.push(s),
    launch: async () => ({ file: process.execPath, args: ["-e", fixture.replace("unknown", message), "--"], env: { DSH_HOME: join(home, ".dsh") } }),
  })
  const run = async () => {
    runner.handle({
      t: "turn.start",
      id: randomUUID(),
      scope: "c".repeat(64),
      cwd: home,
      preset,
      required: false,
      deadline: Date.now() + 20000,
      text: "ask",
      history: "",
    })
    await vi.waitFor(() => expect(runner.running).toBe(0), { timeout: 4000 })
  }
  try {
    await run()
    writeFileSync(join(home, "reject"), "")
    await run()
    expect(states.at(-1)?.error).toBe(preset === "codex" ? "codex_session_busy" : "acp_session_busy")
    const loads = readFileSync(join(home, "calls"), "utf8").match(/session\/load/g)
    expect(loads).toHaveLength(preset === "codex" ? 4 : 1)
    expect(JSON.stringify(states)).not.toContain("private-id")
    expect(readFileSync(join(home, "calls"), "utf8").match(/session\/new/g)).toHaveLength(1)
  } finally {
    runner.close()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it("isolates and cleans DeepSeek probe storage without changing the regular launch", async () => {
  const { StreamManager } = await import("../src/streams.js")
  const dir = mkdtempSync(join(tmpdir(), "dsh-probe-"))
  vi.stubEnv("DSH_HOME", dir)
  const launch = {
    file: process.execPath,
    args: [
      "-e",
      `
    const fs=require("fs")
    const i=process.argv.indexOf("--bundle")
    if(i<0)process.exit(1)
    const dir=process.argv[i+1]
    const patch=JSON.parse(fs.readFileSync(dir+"/package.json")).dsh.bundle.patch
    if(!fs.readFileSync(dir+"/"+patch,"utf8").includes(JSON.stringify(process.env.DSH_SESSION_ROOT)))process.exit(2)
    console.log(dir)`,
      "--",
    ],
    env: {},
  }
  let result: string | undefined
  const manager = new StreamManager({
    log: silentLogger,
    launch: async () => launch,
    sink: {
      spawned() {},
      stderr() {},
      exit() {},
      failed() {},
      stdout(_, data) {
        result = data.trim()
      },
    },
  })
  try {
    manager.open({ preset: "deepseek", streamId: "p", cwd: dir, probe: true })
    await vi.waitFor(() => expect(manager.size).toBe(0), { timeout: 5000 })
    expect(result).toBeTruthy()
    await vi.waitFor(() => expect(existsSync(result!)).toBe(false))
    expect(launch.args.at(-1)).toBe("--")
    expect(launch.env).toEqual({})
  } finally {
    vi.unstubAllEnvs()
    manager.closeAll("stop")
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it.runIf(process.platform === "darwin").each(["deepseek", "zcode"] as const)(
  "never starts %s when a local desktop peer has the linked conversation open", async preset => {
    const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
    const { connectDesktop } = await import("../src/live/channel.js")
    const { DatabaseSync } = await import("node:sqlite")
    const home = mkdtempSync(join(tmpdir(), "busy-"))
    mkdirSync(join(home, "live"), { mode: 0o700 })
    const changed = vi.fn(), launch = vi.fn(async () => { throw Error("unexpected launch") })
    const output: TurnState[] = []
    const runner = new TurnRunner({
      home, nodeId: "local", pairingGeneration: () => 1, log: silentLogger, capacity: () => 2, launch,
      mode: id => id === preset ? "sync" : "off", desktopOnline: () => true, desktopChanged: changed,
      send: state => output.push(state),
    })
    const id = randomUUID(), conversationId = randomUUID()
    const scope = nativeTurnScope(conversationId, 1, 1, "agent", "host", 1, preset, home)
    const db = new DatabaseSync(join(home, "turns-" + createHash("sha256").update("local").digest("hex") + ".sqlite"))
    db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, preset === "zcode" ? randomUUID() : id)
    if (preset === "zcode") db.prepare("INSERT INTO zcode_backends VALUES(?,?)").run(scope, id)
    db.close()
    const peer = connectDesktop(join(home, "live", "settings.sock"), preset, () => [id], async () => { throw Error() })
    try {
      await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(scope), { timeout: 3000 })
      const command = { t: "turn.start" as const, id: randomUUID(), preset, cwd: home, scope, conversationId,
        deadline: Date.now() + 15000, text: "ask", required: true, history: "",
        personal: { ownerId: 1, agentId: "agent", hostId: "host" } }
      runner.handle(command)
      expect(output.at(-1)).toMatchObject({ status: "failed", error: "desktop_in_use" })
      runner.handle({ ...command, id: randomUUID(), personal: undefined })
      expect(output.at(-1)).toMatchObject({ status: "failed", error: "desktop_disabled" })
      if (preset === "deepseek") {
        peer.written(id)
        peer.changed(id, true)
        await vi.waitFor(() => {
          runner.handle({ ...command, id: randomUUID() })
          expect(output.at(-1)).toMatchObject({ status: "failed", error: "desktop_history_changed" })
        })
      }
      expect(launch).not.toHaveBeenCalled()
    } finally {
      peer.close()
      runner.close()
      await rm(home, { recursive: true, force: true, maxRetries: 3 })
    }
  },
)

function zcodeFixture(cache: string) {
  return fixture.replace(
    'if(method==="session/new")',
    `
    const path=process.env.ZCODE_HOME+"/v2/acp-lazy-sessions.json"
    const plugin=process.env.ZCODE_HOME+"/${cache}"
    fs.mkdirSync(plugin,{recursive:true})
    fs.writeFileSync(plugin+"/.zcode-plugin-seed.json",JSON.stringify({
      version:1, marketplace:"zcode-plugins-official", plugin:"pdf", pluginVersion:"1.0.0", source:"filesystem"
    }))
    const table=fs.existsSync(path)?JSON.parse(fs.readFileSync(path)):{}
    if(method==="session/new"){
      const sessionId=require("crypto").randomUUID()
      table[sessionId]={cwd:params.cwd}
      return setTimeout(()=>{fs.writeFileSync(path,JSON.stringify(table));result({sessionId})},50)
    }
    if(method==="session/load" && table[params.sessionId]){
      table[params.sessionId].zcodeSid ??= require("crypto").randomUUID()
      fs.writeFileSync(path,JSON.stringify(table))
    }
    if(false)`,
  )
}

it.each(["codex","deepseek","zcode"] as const)("detects %s output without a Markdown link and replays it", async preset => {
  const home = mkdtempSync(join(tmpdir(),"delivery-turn-"))
  const output: TurnState[] = []
  const runner = new TurnRunner({
    home, nodeId:"test", log:silentLogger, capacity:()=>4, send:s=>output.push(s),
    launch:async()=>({file:process.execPath,args:["-e",(preset === "zcode" ? zcodeFixture("test") : fixture).replace('if(method==="session/prompt") {',
      'if(method==="session/prompt") { fs.writeFileSync("report.docx","abc")').replace('text:"answer"', 'text:"报告 report.docx"'),"--"],
      env:{DSH_HOME:join(home,".dsh")}}),
  })
  try {
    runner.handle({t:"turn.start",reportFiles:true,cwd:home,preset,id:randomUUID(),scope:"a".repeat(64),
      text:"make a report",required:false,history:"",deadline:Date.now()+15000})
    await vi.waitFor(()=>expect(runner.running).toBe(0),{timeout:5000})
    runner.replay()
    expect(output.at(-1)).toMatchObject({status:"complete",outputs:[{path:"report.docx",size:3,sha256:expect.any(String)}]})
  } finally { runner.close();await rm(home,{recursive:true,force:true,maxRetries:3}) }
})

it.runIf(process.platform === "darwin").each(["zcode", "deepseek", "codex", "codeagent"] as const)(
  "本人 %s 可读取会话外的文件，沿用原生工具和会话存储", async preset => {
    const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
    const base = mkdtempSync(join(tmpdir(), "owner-turn-"))
    const home = join(base,"daemon"), cwd = join(base,"project"), source = join(base,"每周工作计划.docx")
    for (const dir of [home,cwd]) mkdirSync(dir)
    writeFileSync(source,"synthetic")
    const output: TurnState[] = []
    const script = (preset === "zcode" ? zcodeFixture("test") : fixture).replace('text:"answer"',`text:(()=>{
      try {
        if(process.env.ZCODE_STORAGE_DIR && fs.existsSync(process.env.ZCODE_STORAGE_DIR+"/cli/config.json")) return "disabled plugins"
        if(process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME+"/smbot-command.cjs")) return "custom runner"
        if(process.env.CODEX_CONFIG?.includes("workspace_shell")) return "custom shell"
        return fs.readFileSync(process.argv[1],"utf8")
      } catch(e) { return e.code }
    })()`)
    const runner = new TurnRunner({
      home, nodeId:"test", log:silentLogger, capacity:()=>4, send:s=>output.push(s),
      pairingGeneration:()=>2,
      launch:async()=>({file:process.execPath,args:["-e",script,"--",source],env:{},macHome:home}),
    })
    try {
      const conversationId = randomUUID()
      const start = (ownerId:number) => runner.handle({
        t:"turn.start",id:randomUUID(),scope:nativeTurnScope(conversationId,ownerId,1,"agent","host",2,preset,cwd),
        cwd,preset,ownerSession:{conversationId,ownerId:1,agentId:"agent",hostId:"host"},
        ...(preset==="codex"?{codexOwner:{conversationId,agentName:"test"}}:{}),
        text:"read",required:false,history:"",deadline:Date.now()+15000,
      })
      start(1)
      await vi.waitFor(()=>expect(runner.running).toBe(0),{timeout:5000})
      expect(output.at(-1)).toMatchObject({status:"complete",text:"synthetic"})
      start(3)
      await vi.waitFor(()=>expect(runner.running).toBe(0),{timeout:5000})
      expect(output.at(-1)).toMatchObject({status:"failed",error:"session_restore_failed"})
    } finally { runner.close(); await rm(base,{recursive:true,force:true,maxRetries:3}) }
  })

it.each(["finish", "stop", "stale", "disconnected"] as const)("静默命令 %s 只保留本轮仍在执行的子进程", async scenario => {
  const { nativeTurnScope, turnCommand, EMPLOYEE_IDLE_MS: hour } = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const home = mkdtempSync(join(tmpdir(), "quiet-command-"))
  const states: TurnState[] = []
  const script = fixture.replace('if(method==="session/new")', `
    if (method==="session/new" && ${scenario === "stale"})
      require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"])
    const mode = {id:"mode",category:"mode",type:"select",options:[{value:"agent-full-access"}]}
    if(method==="session/new" || method==="session/set_config_option")
      return result({sessionId:"s",configOptions:[{...mode,currentValue:"agent-full-access"}]})
    if(method==="session/prompt") {
      const update = update => send({method:"session/update",params:{sessionId:"s",update}})
      const tool = {toolCallId:"shell",kind:"execute",status:"in_progress"}
      update({sessionUpdate:"tool_call",...tool})
      if (${scenario === "stale"}) return
      const worker = require("node:child_process").spawn(process.execPath,["-e",
        'setInterval(()=>{if(require("fs").existsSync("finish")) process.exit(0)},20)'])
      worker.on("spawn",()=>fs.writeFileSync("started",""))
      worker.on("exit",()=>{
        update({sessionUpdate:"tool_call_update",toolCallId:"shell",status:"completed"})
        update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"done"}})
        result({stopReason:"end_turn"})
      })
      return
    }
    if(method==="session/new")`)
  const id = randomUUID(), conversationId = randomUUID()
  const scope = nativeTurnScope(conversationId,2,1,"agent","host",1,"codex",home)
  const frame = turnCommand.parse({t:"turn.start",id,scope,cwd:home,preset:"codex",renewOnActivity:true,monitorCommands:true,
    employee:{ownerId:2,agentOwnerId:1,conversationId,agentId:"agent",hostId:"host"},
    deadline:Date.now()+600_000,text:"work",history:"",required:false})
  vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout","setInterval","clearInterval"]})
  const runner = new TurnRunner({home,nodeId:"test",log:silentLogger,capacity:()=>4,send:s=>states.push(s),
    pairingGeneration:()=>1,launch:async()=>({file:process.execPath,args:["-e",script],env:{}})})
  try {
    runner.handle(frame)
    await vi.waitFor(()=> {
      expect(states.at(-1)?.activityAt).toBeDefined()
      if(scenario!=="stale") expect(existsSync(join(home,"started"))).toBe(true)
    },{timeout:8000})
    const activity = states.at(-1)?.activityAt
    vi.advanceTimersByTime(hour - 2000)
    expect(states.at(-1)?.quietCommandAt).toBeUndefined()
    vi.advanceTimersByTime(3000)
    if (scenario==="stale") {
      await vi.waitFor(()=>expect(states.at(-1)).toMatchObject({status:"interrupted",error:"employee_idle_timeout"}),{timeout:6000})
      return
    }
    for(let i=0;i<4;i++){
      if(i) vi.advanceTimersByTime(hour)
      const checkAt = Date.now()
      await vi.waitFor(()=>expect(states.at(-1)?.quietCommandAt).toBeGreaterThan(checkAt-hour/2),{timeout:6000})
      const current = states.at(-1)!
      expect(current).toMatchObject({status:"running",text:"",activityAt:activity})
      runner.handle({t:"turn.sync",id,scope,seq:current.seq})
      runner.handle(frame)
    }
    expect(readFileSync(join(home,"calls"),"utf8").match(/session\/prompt/g)).toHaveLength(1)
    if (scenario==="disconnected") {
      vi.advanceTimersByTime(23*hour)
      await vi.waitFor(()=>expect(states.at(-1)).toMatchObject({status:"interrupted",error:"employee_idle_timeout"}),{timeout:6000})
      return
    }
    if (scenario==="stop") runner.handle({t:"turn.cancel",id,scope})
    else writeFileSync(join(home,"finish"),"")
    await vi.waitFor(()=>expect(runner.running).toBe(0),{timeout:4000})
    if (scenario==="finish") {
      expect(states.at(-1)).toMatchObject({status:"complete",text:"done"})
      expect(states.at(-1)?.quietCommandAt).toBeUndefined()
    } else expect(states.some(s=>s.status==="complete")).toBe(false)
  } finally {
    runner.close()
    vi.useRealTimers()
    await rm(home,{recursive:true,force:true,maxRetries:5})
  }
},30000)

it("活动续期跨天保留原任务，重复同步不能阻止空闲中断", async () => {
  const { nativeTurnScope, turnCommand } = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const home = mkdtempSync(join(tmpdir(), "turn-activity-"))
  const states: TurnState[] = []
  const script = fixture.replace('if(method==="session/new")', `
    const mode = {id:"mode",category:"mode",type:"select",options:[{value:"agent-full-access"}]}
    if(method==="session/new" || method==="session/set_config_option")
      return result({sessionId:"s",configOptions:[{...mode,currentValue:"agent-full-access"}]})
    if(method==="session/prompt") {
      let last = ""
      setInterval(() => {
        if (!fs.existsSync("tick")) return
        const tick = fs.readFileSync("tick","utf8")
        if (!tick || tick === last) return
        last = tick
        send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"tool_call",toolCallId:tick,kind:"read"}}})
      },10)
      return
    }
    if(method==="session/new")`)
  const id = randomUUID(), conversationId = randomUUID()
  const scope = nativeTurnScope(conversationId,2,1,"agent","host",1,"codex",home)
  const frame = turnCommand.parse({t:"turn.start",id,scope,cwd:home,preset:"codex",renewOnActivity:true,
    employee:{ownerId:2,agentOwnerId:1,conversationId,agentId:"agent",hostId:"host"},
    deadline:Date.now()+600_000,text:"work",history:"",required:false})
  vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout","setInterval","clearInterval"]})
  const runner = new TurnRunner({home,nodeId:"test",log:silentLogger,capacity:()=>4,send:s=>states.push(s),
    pairingGeneration:()=>1,launch:async()=>({file:process.execPath,args:["-e",script],env:{}})})
  try {
    runner.handle(frame)
    await vi.waitFor(() => expect(states.some(s=>s.activityAt)).toBe(true), {timeout:3000})
    for (let i=1; i<=26; i++) {
      vi.advanceTimersByTime(57*60_000)
      const now = Date.now()
      writeFileSync(join(home,"tick"),String(i))
      await vi.waitFor(() => {
        vi.advanceTimersByTime(250)
        expect(states.at(-1)?.activityAt).toBeGreaterThanOrEqual(now)
      }, { timeout:3000, interval:20 })
      expect(states.at(-1)).toMatchObject({id,status:"running",text:""})
      runner.handle({t:"turn.sync",id,scope,seq:states.at(-1)!.seq})
    }
    runner.handle(frame)
    expect(readFileSync(join(home,"calls"),"utf8").match(/session\/prompt/g)).toHaveLength(1)
    const last = states.at(-1)!
    vi.advanceTimersByTime(50*60_000)
    runner.handle({t:"turn.sync",id,scope,seq:0})
    expect(states.at(-1)).toEqual(last)
    await vi.advanceTimersByTimeAsync(10*60_000)
    runner.replay()
    expect(states.at(-1)).toMatchObject({id,status:"interrupted",error:"employee_idle_timeout"})
  } finally {
    runner.close()
    vi.useRealTimers()
    await rm(home,{recursive:true,force:true,maxRetries:5})
  }
},15000)

it.each([
  ["codex", "agent-full-access"], ["zcode", "yolo"], ["deepseek", "danger-full-access"],
] as const)("%s 本人和共享者新建及恢复均核实模式，只交付最终正文，拒绝错配和不支持的权限", async (preset, mode) => {
  const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const home = mkdtempSync(join(tmpdir(), "employee-turn-"))
  const states: TurnState[] = []
  const script = (preset === "zcode" ? zcodeFixture("test") : fixture)
    .replace("const result = value => send({id,result:value})", `
      const result = value => send({id,result:method==="initialize" || method==="session/prompt" ? value : {
        ...value, models:{currentModelId:"first",availableModels:[{modelId:"first"}]}, configOptions:[
          {id:"effort",category:"thought_level",type:"select",currentValue:"high",options:[{value:"high"}]},
          {id:"mode",category:"mode", type:"select", options:[{value:"default"},{value:"${mode}"}],
          currentValue: fs.existsSync("mismatch") ? "default" : (params.value ?? "default")}]
      }})
      if(method==="session/set_config_option") {
        fs.appendFileSync("modes",params.configId+"="+params.value+"\\n")
        return result({})
      }`)
    .replace('if(method==="session/prompt") {', `if(method==="session/prompt") {
      const update = update => send({method:"session/update",params:{sessionId:params.sessionId,update}})
      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"intermediate"}})
      update({sessionUpdate:"tool_call", toolCallId:"one",kind:"read"})
      if (fs.existsSync("gate")) return send({id:800,method:"session/request_permission",params:{sessionId:params.sessionId,
        toolCall:{title:"Read report"},options:[{kind:"allow_once",optionId:"allow"}]}})
    `)
  const runner = new TurnRunner({home,nodeId:"test",log:silentLogger,capacity:()=>4,send:s=>states.push(structuredClone(s)),
    pairingGeneration:()=>3, launch:async()=>({file:process.execPath,args:["-e",script,"--"],env:{}})})
  try {
    for (const ownerId of [1,2]) {
      const conversationId = randomUUID()
      const who = { ownerId, agentId:"demo", hostId:"test", conversationId }
      const scope = nativeTurnScope(conversationId,ownerId,1,"demo","test",3,preset,home)
      const run = async (required:boolean, agentOwnerId = 1) => {
        const id = randomUUID()
        runner.handle({t:"turn.start",id,scope,cwd:home,preset,employee:{...who,agentOwnerId},
          ...(ownerId===1 ? {ownerSession:who} : {}),deadline:Date.now()+10000,text:"synthetic",history:"",required})
        await vi.waitFor(()=>expect(runner.running).toBe(0),{timeout:5000})
        return states.filter(s=>s.id===id).at(-1)
      }
      expect(await run(false,3)).toMatchObject({status:"failed",error:"session_restore_failed"})
      expect(await run(false)).toMatchObject({status:"complete",text:"answer"})
      const resumed = await run(true)
      expect(resumed).toMatchObject({status:"complete",text:"answer"})
      if (ownerId===1) expect(resumed).toMatchObject({selection:{model:"first",thought:"high"}})
      else expect(resumed).not.toHaveProperty("selection")
      if (ownerId===2) {
        writeFileSync(join(home,"mismatch"),"")
        expect(await run(true)).toMatchObject({status:"failed",error:"employee_mode_unavailable"})
        await rm(join(home,"mismatch"))
        writeFileSync(join(home,"gate"),"")
        expect(await run(true)).toMatchObject({status:"failed",error:"employee_permission_required"})
      }
    }
    expect(readFileSync(join(home,"modes"),"utf8").trim().split("\n")).toEqual(Array(6).fill("mode="+mode))
    expect(readFileSync(join(home,"calls"),"utf8").match(/session\/prompt/g)).toHaveLength(5)
    expect(states.every(s=>!s.ask && !s.steps && (s.status==="complete" || !s.text))).toBe(true)
  } finally { runner.close(); await rm(home,{recursive:true,force:true,maxRetries:5}) }
}, 20000)

it.runIf(process.platform === "darwin").each(["deepseek", "zcode"] as const)(
  "已开启 %s 桌面联动但桌面未连接，零启动、零改绑", async preset => {
    const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
    const home = mkdtempSync(join(tmpdir(), "absent-"))
    mkdirSync(join(home, "live"), { mode: 0o700 })
    const launch = vi.fn(async () => { throw Error("unexpected launch") })
    const states: TurnState[] = []
    const runner = new TurnRunner({ home, nodeId: "test", pairingGeneration: () => 1, log: silentLogger,
      capacity: () => 2, launch, mode: id => id === preset ? "sync" : "off", desktopOnline: () => true,
      send: state => states.push(state) })
    try {
      const conversationId = randomUUID()
      const scope = nativeTurnScope(conversationId, 1, 1, "agent", "host", 1, preset, home)
      runner.handle({ t: "turn.start", id: randomUUID(), preset, cwd: home, scope, conversationId,
        deadline: Date.now() + 15000, text: "ask", required: false, history: "",
        personal: { ownerId: 1, agentId: "agent", hostId: "host" } })
      await vi.waitFor(() => expect(runner.running).toBe(0))
      expect(states.at(-1)).toMatchObject({ status: "failed", error: "desktop_offline" })
      expect(launch).not.toHaveBeenCalled()
    } finally {
      runner.close()
      await rm(home, { recursive: true, force: true, maxRetries: 3 })
    }
  },
)

it("受控取消等 ACP 终态，重复取消和错代无效，终态恢复不重发提示词", async () => {
  const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const home = mkdtempSync(join(tmpdir(), "controlled-turn-"))
  const states: TurnState[] = []
  const script = fixture.replace('if(method==="session/new")', `
    const mode = {id:"mode",category:"mode",type:"select",options:[{value:"agent-full-access"}]}
    if(method==="session/new" || method==="session/set_config_option")
      return result({sessionId:"s",configOptions:[{...mode,currentValue:"agent-full-access"}]})
    if(method==="session/prompt") {global.answer=result;return}
    if(method==="session/cancel") {setTimeout(()=>global.answer({stopReason:"cancelled"}),80);return}
    if(method==="session/new")`)
  const id = randomUUID(), conversationId = randomUUID()
  const scope = nativeTurnScope(conversationId,2,1,"agent","host",1,"codex",home)
  const frame = {t:"turn.start",id,scope,cwd:home,preset:"codex",renewOnActivity:true,generation:1,
    employee:{ownerId:2,agentOwnerId:1,conversationId,agentId:"agent",hostId:"host"},
    deadline:Date.now()+600_000,grantAt:Date.now(),text:"work",history:"",required:false} as const
  let current = 1
  const open = () => new TurnRunner({home,nodeId:"local",log:silentLogger,capacity:()=>4,send:s=>states.push(s),
    pairingGeneration:()=>current,turnControl:()=>true,launch:async()=>({file:process.execPath,args:["-e",script],env:{}})})
  let runner = open()
  try {
    runner.handle({...frame,grantAt:Date.now()+60000})
    runner.handle({...frame,generation:2})
    expect(runner.running).toBe(0)
    runner.handle(frame)
    const calls = () => readFileSync(join(home,"calls"),"utf8")
    await vi.waitFor(()=>expect(calls()).toContain("session/prompt"),{timeout:5000})
    const stop = { t:"turn.cancel", id, scope, generation:1 } as const
    runner.handle({...stop,generation:undefined})
    runner.handle({...stop,generation:2})
    runner.handle({...stop,scope:"f".repeat(64)})
    expect(states.some(s=>s.stop)).toBe(false)
    for(let i=0;i<1000;i++)runner.handle(stop)
    expect(states.at(-1)).toMatchObject({status:"running",stop:"pending"})
    expect(runner.running).toBe(1)
    await vi.waitFor(()=>expect(states.at(-1)).toMatchObject({status:"interrupted",stop:"cancelled"}),{timeout:6000})
    expect(calls().match(/session\/cancel/g)).toHaveLength(1)
    runner.close()
    states.length=0
    current=2
    runner=open()
    runner.replay()
    runner.handle({...stop,generation:2})
    expect(states).toHaveLength(0)
    current=1
    runner.handle(frame)
    expect(states.at(-1)).toMatchObject({stop:"cancelled"})
    expect(calls().match(/session\/prompt/g)).toHaveLength(1)
  } finally {
    runner.close()
    await rm(home,{recursive:true,force:true,maxRetries:5})
  }
},15000)

it("租约只允许原时间续签，休眠、重放、时钟倒退和断线宽限均不能无限延期", async () => {
  const {TurnLease} = await import("../src/turn-lease.js")
  const {TURN_LEASE_MS: lease, TURN_GRACE_MS: grace} = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const now = Date.now()
  const grant = new TurnLease()
  expect(grant.renew(now-lease,now)).toBe(false)
  expect(grant.renew(now+10000,now)).toBe(false)
  expect(grant.renew(now,now)).toBe(true)
  expect(grant.renew(now,now+4000)).toBe(false)
  expect(grant.renew(now+20000,now+21000)).toBe(true)
  const end=now+20000+lease
  grant.offline()
  expect(grant.expired(end,true)).toBe(true)
  expect(grant.expired(end)).toBe(false)
  expect(grant.expired(end+grace)).toBe(true)
  expect(grant.renew(end+grace,end+grace)).toBe(false)
  const clock = vi.spyOn(performance,"now").mockReturnValue(performance.now()+lease+grace+3000)
  try { expect(grant.expired(now-10000)).toBe(true) } finally { clock.mockRestore() }
})

it("断线宽限结束后回收忽略取消的 ACP 工作进程，迟到的授权不能重启任务", async () => {
  const { nativeTurnScope, TURN_LEASE_MS, TURN_GRACE_MS } = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const home = mkdtempSync(join(tmpdir(),"turn-grace-"))
  const states: TurnState[]=[]
  let now = Date.now()
  const script=fixture.replace('if(method==="session/new")',`
    const mode={id:"mode",category:"mode",type:"select",options:[{value:"agent-full-access"}]}
    if(method==="session/new"||method==="session/set_config_option")
      return result({sessionId:"s",configOptions:[{...mode,currentValue:"agent-full-access"}]})
    if(method==="session/prompt") return setInterval(()=>{},1000)
    if(method==="session/new")`)
  const runner = new TurnRunner({home,nodeId:"peer",log:silentLogger,capacity:()=>2,send:s=>states.push(s),
    turnControl:()=>true,pairingGeneration:()=>1,serverNow:()=>now,launch:async()=>({file:process.execPath,args:["-e",script],env:{}})})
  const id=randomUUID(), conversationId=randomUUID()
  const scope=nativeTurnScope(conversationId,2,1,"agent","host",1,"codex",home)
  try {
    runner.handle({t:"turn.start",id,scope,cwd:home,preset:"codex",grantAt:now,generation:1,
      employee:{ownerId:2,agentOwnerId:1,conversationId,agentId:"agent",hostId:"host"},
      deadline:Date.now()+600000,text:"work",history:"",required:false})
    await vi.waitFor(()=>expect(readFileSync(join(home,"calls"),"utf8")).toContain("session/prompt"),{timeout:4000})
    runner.disconnected()
    now += TURN_LEASE_MS + TURN_GRACE_MS + 1
    runner.handle({t:"turn.sync",id,scope,generation:1,grantAt:now,seq:states.at(-1)!.seq})
    await vi.waitFor(()=>expect(states.at(-1)).toMatchObject({stop:"exited",status:"interrupted",error:"lease_expired"}),{timeout:13000})
    expect(runner.running).toBe(0)
  } finally {
    runner.close()
    await rm(home,{recursive:true,force:true,maxRetries:5})
  }
},20000)


it("重启后仅在本连接获授权后读取 Codex 原写入端，断线中的结果作废，绝不再投", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { nextHead, digestText } = await import("../src/session-control.js")
  const home = mkdtempSync(join(tmpdir(), "turn-resume-"))
  const id = randomUUID(), threadId = randomUUID(), scope = "c".repeat(64)
  const head = nextHead("question", "", id)
  const states: TurnState[] = []
  const launch = vi.fn(async () => { throw Error("must not launch") })
  const close = vi.fn()
  const call = vi.fn<import("../src/codex-desktop.js").DesktopClient["call"]>(async method => {
    if (method === "thread/read") return { thread: { id: threadId, cwd: home, status: {type:"idle"}, model:"m", reasoningEffort:"max" } }
    if (method === "thread/queue/list") return { data: [], nextCursor:null }
    if (method === "thread/turns/list") return { data: [{ id: "turn", status: "completed", items: [
      { type:"userMessage", clientId:id, content:[{type:"text", text:"question"}] },
      { type:"agentMessage", phase:"final_answer", text:"verified" },
    ] }], nextCursor:null }
    throw Error("unexpected write")
  })
  const desktop = vi.fn(async () => ({ shared:true as const, call, close }))
  const boot = () => new TurnRunner({home, nodeId:"peer", log:silentLogger, capacity:()=>2, launch,
    desktop, mode:()=>"collaborate", pairingGeneration:()=>1, turnControl:()=>true, send:s=>states.push(s)})
  let runner = boot()
  try {
    runner.close()
    const db = new DatabaseSync(join(home, "turns-" + createHash("sha256").update("peer").digest("hex") + ".sqlite"))
    try {
      db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, threadId)
      db.prepare("INSERT INTO desktop_heads VALUES(?,'external',?)").run(scope, id)
      db.prepare("INSERT INTO tasks VALUES(?,?,?,?,0)").run(id, scope, Date.now()+600000, JSON.stringify({
        t:"turn.state",id,scope,generation:1,status:"running",desktop:true,bound:true,seq:2,text:"",selection:{model:"m",thought:"max"},
      }))
      db.prepare("INSERT INTO turn_recovery VALUES(?,?,?,?)").run(id, digestText(home), head.digest, head.chain!)
    } finally { db.close() }
    runner = boot()
    const sync = { t:"turn.sync", id, scope, generation:1, grantAt:Date.now(), seq:2 } as const
    runner.handle({...sync,generation:2})
    runner.handle({...sync,grantAt:sync.grantAt-600000})
    expect(desktop).not.toHaveBeenCalled()
    runner.handle(sync)
    runner.disconnected()
    await vi.waitFor(()=>expect(close).toHaveBeenCalledTimes(1))
    expect(states).toHaveLength(0)
    runner.handle({...sync,grantAt:Date.now()})
    await vi.waitFor(()=>expect(states.at(-1)).toMatchObject({id,seq:3, status:"complete",text:"verified"}))
    expect(launch).not.toHaveBeenCalled()
    expect(call.mock.calls.every(([m])=>["thread/read","thread/turns/list","thread/queue/list"].includes(m))).toBe(true)
    runner.close()
    runner = boot()
    runner.replay()
    expect(states.at(-1)).toMatchObject({id,seq:3,status:"complete",text:"verified"})
    expect(desktop).toHaveBeenCalledTimes(2)
  } finally { runner.close(); await rm(home, {recursive:true,force:true}) }
})

it("崩溃前尚未提交的任务必须用同代、同序号和同摘要恢复且只运行一次", async () => {
  const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
  const home = mkdtempSync(join(tmpdir(), "controlled-turn-"))
  const states: TurnState[] = []
  const script = fixture.replace('if(method==="session/new")', `
    const mode = {id:"mode",category:"mode",type:"select",options:[{value:"agent-full-access"}]}
    if(method==="session/new" || method==="session/set_config_option")
      return result({sessionId:"s",configOptions:[{...mode,currentValue:"agent-full-access"}]})
    if(method==="session/new")`)
  const id = randomUUID(), conversationId = randomUUID()
  const scope = nativeTurnScope(conversationId,2,1,"agent","host",1,"codex",home)
  const frame = {t:"turn.start",id,scope,cwd:home,preset:"codex",renewOnActivity:true,generation:1,recoverable:true,
    employee:{ownerId:2,agentOwnerId:1,conversationId,agentId:"agent",hostId:"host"},
    deadline:Date.now()+600_000,grantAt:Date.now(),text:"work",history:"",required:false} as const
  let capacity = 0
  const open = () => new TurnRunner({home,nodeId:"local",log:silentLogger,capacity:()=>capacity,available:async()=>true,send:s=>states.push(s),
    pairingGeneration:()=>1,turnControl:()=>true,launch:async()=>({file:process.execPath,args:["-e",script],env:{}})})
  let runner = open()
  try {
    runner.handle(frame)
    await vi.waitFor(() => expect(states.at(-1)?.queued).toBe(true))
    runner.close()
    capacity = 1
    runner = open()
    const sync = {t:"turn.sync",id,scope,seq:0,grantAt:Date.now(),generation:1} as const
    runner.handle(sync)
    const ready = states.at(-1)!
    expect(ready).toMatchObject({status:"running",recovery:"ready",queued:true})
    const resume = {...frame,resumeSeq:ready.seq,grantAt:Date.now()}
    for (const change of [{text:"injected"}, {scope:"d".repeat(64)}, {generation:2}, {resumeSeq:ready.seq+1},
      {cwd:"/elsewhere"}, {required:true}, {grantAt:1}, {id:randomUUID()}, {recoverable:undefined}, {resumeSeq:undefined}])
      runner.handle({...resume,...change})
    expect(runner.running).toBe(0)
    expect(existsSync(join(home,"calls"))).toBe(false)
    runner.handle(resume)
    runner.handle(resume)
    await vi.waitFor(()=>expect(states.at(-1)).toMatchObject({text:"answer",status:"complete"}),{timeout:5000})
    const seq=states.at(-1)!.seq
    runner.close()
    runner=open()
    runner.handle(resume)
    expect(states.at(-1)?.seq).toBe(seq)
    runner.handle({...sync,t:"turn.ack",seq})
    runner.handle(resume)
    runner.handle(sync)
    expect(states.at(-1)?.status).toBe("missing")
    expect(readFileSync(join(home,"calls"),"utf8").match(/session\/prompt/g)).toHaveLength(1)
  } finally {
    runner.close()
    await rm(home,{recursive:true,force:true,maxRetries:3})
  }
})

it.each(["result","cancel","other","submitted","pre-stop"])("恢复边界 %s 只用原作用域的已提交结果，不启动进程",async scenario=>{
  const {DatabaseSync}=await import("node:sqlite")
  const {TurnJournal}=await import("../src/turn-journal.js")
  const home=mkdtempSync(join(tmpdir(),"recovery-phase-"))
  const id=randomUUID(),scope="a".repeat(64),native=randomUUID()
  const states:TurnState[]=[]
  const launch=vi.fn(async()=>{throw Error("unexpected execution")})
  const boot=()=>new TurnRunner({home,nodeId:"peer",log:silentLogger,capacity:()=>1,launch,
    pairingGeneration:()=>1,turnControl:()=>true,send:s=>states.push(s)})
  let runner=boot()
  try {
    runner.close()
    const db=new DatabaseSync(join(home,"turns-"+createHash("sha256").update("peer").digest("hex")+".sqlite"))
    const at=Date.now()
    const frame={t:"turn.start",id,scope,generation:1,recoverable:true,preset:"codex",text:"never store this prompt",
      employee:{ownerId:1,agentOwnerId:1,conversationId:randomUUID(),agentId:"agent",hostId:"host"},
      cwd:home,required:false,deadline:at+600000,history:"",grantAt:at} as const
    const s:TurnState={t:"turn.state",id,scope,generation:1,status:"running",text:"",bound:true,seq:3}
    try {
      db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope,native)
      db.prepare("INSERT INTO background_scopes VALUES(?)").run(scope)
      db.prepare("INSERT INTO tasks VALUES(?,?,?,?,0)").run(id,scope,at+600000,JSON.stringify(s))
      const journal=new TurnJournal(db)
      journal.begin(frame)
      if (scenario!=="pre-stop") {
        journal.submit(frame,native)
        expect(()=>journal.submit(frame,native)).toThrow()
        if (scenario!=="submitted") journal.result({...s,status:"complete",text:"settled"})
        if (scenario==="other") db.prepare("UPDATE bindings SET native=?").run(randomUUID())
      }
      expect(JSON.stringify(journal.read(s))).not.toContain(frame.text)
    } finally {db.close()}
    runner=boot()
    const sync={t:"turn.sync",id,scope,generation:1,grantAt:at,seq:3} as const
    runner.handle({...sync,generation:2})
    expect(states).toHaveLength(0)
    if (scenario==="cancel"||scenario==="pre-stop") runner.handle({t:"turn.cancel",id,scope,generation:1})
    else runner.handle(sync)
    if (scenario==="result"||scenario==="cancel") expect(states.at(-1)).toMatchObject({status:"complete",text:"settled"})
    else expect(states.at(-1)).toMatchObject({status:"interrupted",stop:scenario==="pre-stop"?"not_started":"unconfirmed",text:""})
    const terminal=states.at(-1)!
    runner.close()
    runner=boot()
    runner.handle(frame)
    expect(states.at(-1)).toEqual(terminal)
    expect(launch).not.toHaveBeenCalled()
  }finally{
    runner.close()
    await rm(home,{recursive:true,force:true,maxRetries:3})
  }
})

it.runIf(process.platform === "darwin")(
  "Harness only reports alignment before consent, then verifies the same live binding",
  async () => {
    const { nativeTurnScope } = await import("../../smbot/src/agent/acp/turn-protocol.js")
    const { digestText } = await import("../src/session-control.js")
    const { connectDesktop } = await import("../src/live/channel.js")
    const { DatabaseSync } = await import("node:sqlite")
    const home = mkdtempSync(join(tmpdir(), "live-"))
    const launch = vi.fn(async () => {
      throw Error("unexpected ACP launch")
    })
    const runner = new TurnRunner({
      home,
      nodeId: "test",
      pairingGeneration: () => 1,
      log: silentLogger,
      capacity: () => 2,
      mode: () => "auto",
      desktopOnline: () => true,
      launch,
      send: () => {},
    })
    const conversationId = randomUUID(),
      native = randomUUID()
    const scope = nativeTurnScope(conversationId, 1, 1, "a", "mac", 1, "deepseek", home)
    const q = {
      t: "session.check",
      id: randomUUID(),
      scope,
      preset: "deepseek",
      ownerId: 1,
      agentId: "a",
      hostId: "mac",
      conversationId,
      cwd: home,
      detail: true,
      align: true,
    } as const
    const db = new DatabaseSync(join(home, "turns-" + digestText("test") + ".sqlite"))
    const hash = digestText("aligned")
    db.prepare("INSERT INTO bindings VALUES(?,?)").run(scope, native)
    db.prepare("INSERT INTO desktop_heads VALUES(?,?,NULL)").run(scope, hash)
    db.prepare("INSERT INTO desktop_proofs VALUES(?,?,?,NULL,?)").run(scope, native, hash, hash)
    db.close()
    let changed = false
    const peer = connectDesktop(
      join(home, "live", "settings.sock"),
      "deepseek",
      () => [native],
      async () => {
        throw Error()
      },
      undefined,
      undefined,
      async (request) => {
        if (
          request.native?.action !== "read" ||
          request.id !== native ||
          request.cwd !== home ||
          request.native.head?.event !== hash
        )
          throw Error()
        return {
          view: changed
            ? {
                delta: {
                  question: "private",
                  answer: "answer",
                  next: { digest: digestText("private"), client: null, event: hash },
                },
              }
            : {},
        }
      },
    )
    try {
      await vi.waitFor(async () => expect(await runner.connected("deepseek")).toBe(true))
      const aligned = {}
      expect(await runner.inspectSession(q, aligned)).toBe("ready")
      expect(aligned).toEqual({ aligned: true })
      changed = true
      const check = {}
      expect(await runner.inspectSession(q, check)).not.toBe("ready")
      expect(JSON.stringify(check)).not.toMatch(/private|answer|aligned/)
      const wrong = {}
      expect(await runner.inspectSession({ ...q, ownerId: 2 }, wrong)).toBeUndefined()
      expect(wrong).toEqual({})
      const detail = {}
      expect(
        await runner.inspectSession({ ...q, align: undefined, live: true, mirror: { revision: randomUUID() } }, detail),
      ).toBe("changed")
      expect(detail).toMatchObject({ reason: "syncing", pair: { question: "private", answer: "answer" } })
      expect(launch).not.toHaveBeenCalled()
    } finally {
      peer.close()
      runner.close()
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  },
)
