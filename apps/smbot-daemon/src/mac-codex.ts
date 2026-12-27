import { realpathSync, writeFileSync } from "node:fs"
import { startCommandServer, terminalProfile, type MacCommand } from "./mac-command.js"
import type { StreamLaunch } from "./streams.js"

export type Installer = (manager: unknown, packages: unknown, signal: AbortSignal) => Promise<MacCommand>

// The CLI stays in workspace mode for edits and approvals. A command never
// gets the adapter's credentials, a network exception or a desktop terminal.
export async function startCodexShell(file: string, socketPath: string, workspace: string,
  active: () => boolean, profile: StreamLaunch, install?: Installer) {
  const cwd = realpathSync(workspace)
  const { key, release } = await startCommandServer(socketPath, async (input, secret, signal) => {
    const r = input as Record<string, unknown>
    if (r?.key !== secret || !active() || realpathSync(cwd) !== cwd) throw Error("Invalid workspace")
    if (r.tool === "workspace_install" && install)
      return { ...await install(r.manager, r.packages, signal), active }
    if (r.tool !== "workspace_shell" || typeof r.command !== "string" ||
        !r.command.trim() || r.command.includes("\0") || Buffer.byteLength(r.command) > 96 * 1024 ||
        typeof r.tty !== "boolean") throw Error("Invalid workspace command")
    return { cwd, argv: ["/bin/zsh", "-fc", r.command], profile: r.tty ? terminalProfile(profile) : profile, tty: r.tty, active }
  })
  try {
    writeFileSync(file, "const address = " + JSON.stringify(socketPath) + ", key = " + JSON.stringify(key) + "\n" + client,
      { flag: "wx", mode: 0o600 })
    return release
  } catch (err) { release(); throw err }
}

export function codexShellConfig(file: string, config: string) {
  return JSON.stringify({
    ...JSON.parse(config || "{}"),
    developer_instructions: "On this Mac always use smbot_workspace workspace_shell for commands. " +
      "Use tty=true for interactive programs. If a tool returns terminal_id, call workspace_continue until exit, " +
      "sending input with newline when prompted. Do not restart a running command. Stop unused terminals. " +
      "For public npm or pip dependencies use workspace_install, then workspace_shell. " +
      "Shell commands have no network. Built-in shell cannot nest macOS sandboxes. Use apply_patch for edits.",
    mcp_servers: {
      smbot_workspace: { command: process.execPath, args: [file], tool_timeout_sec: 65, startup_timeout_sec: 8 },
    },
  })
}

// This disposable stdio client owns terminal handles. Only the daemon can
// create a process. One socket per job makes cancellation and EOF definitive.
const client = String.raw`
const net = require("node:net")
const { createInterface } = require("node:readline")
const { randomBytes } = require("node:crypto")
const calls = new Map(), jobs = new Map()
const wait_ms = {type:"integer",minimum:0,maximum:45000,description:"Return early with a terminal_id if still running."}
function tool(name, description, properties, required) {
  return {name,description,inputSchema:{type:"object",properties,required,additionalProperties:false}}
}
const tools = [
  tool("workspace_shell","Run zsh in the selected workspace. No network or GUI. Use tty=true for interactive input. Long commands yield a terminal_id; continue it until exit.",
    {command:{type:"string",minLength:1,maxLength:98304},tty:{type:"boolean"},wait_ms}, ["command"]),
  tool("workspace_continue","Read more output, send literal text to a PTY (include newline to submit), or stop. Use the returned terminal_id until Exit code.",
    {terminal_id:{type:"string"},input:{type:"string",maxLength:16384},stop:{type:"boolean"},wait_ms}, ["terminal_id"]),
  tool("workspace_install","Install public npm packages (name or name@version) or pip wheels (name or name==version) in temporary task storage. No lifecycle scripts, URLs, flags or private registries. Available via require() or Python import in later workspace_shell commands during this turn.",
    {manager:{type:"string",enum:["npm","pip"]},packages:{type:"array",items:{type:"string"},minItems:1,maxItems:16},wait_ms}, ["manager","packages"])
]
function start(name, args) {
  const token = randomBytes(12).toString("hex")
  const socket = net.connect(address)
  const job = {token, socket, installer:name==="workspace_install", tty:name==="workspace_shell" && args.tty===true, output:Buffer.alloc(0)}
  jobs.set(token,job)
  socket.on("error", () => socket.destroy())
  socket.once("connect", () => socket.write(JSON.stringify({key,tool:name,tty:job.tty,
    command:args.command,manager:args.manager,packages:args.packages})+"\n"))
  createInterface({input:socket}).on("line", line => {
    let frame
    try { frame = JSON.parse(line) } catch { socket.destroy(); return }
    const [fd,data] = frame
    if(fd===2) { job.code=data; return }
    const output = Buffer.concat([job.output,Buffer.from(data,"base64")])
    if(output.length>65536) job.truncated=true
    job.output=output.subarray(-65536)
  })
  socket.once("close", () => { job.closed=true; job.finish?.() })
  return job
}
function run(id, name, args, reply) {
  const result = (text,isError=true) => reply({content:[{type:"text",text}],isError})
  const spec = tools.find(t=>t.name===name)?.inputSchema
  if(!spec || !args || typeof args!=="object" || spec.required.some(k=>!Object.hasOwn(args,k)) ||
    Object.keys(args).some(k=>!Object.hasOwn(spec.properties,k)) ||
    (args.wait_ms!==undefined && (!Number.isInteger(args.wait_ms)||args.wait_ms<0||args.wait_ms>45000)) ||
    (args.tty!==undefined && typeof args.tty!=="boolean") ||
    (args.stop!==undefined && typeof args.stop!=="boolean") ||
    (args.input!==undefined && (typeof args.input!=="string" || Buffer.byteLength(args.input)>16384 || args.stop)))
    return result("Invalid workspace arguments")
  if(name!=="workspace_continue" && jobs.size>=8) return result("Collect or stop existing terminals first")
  const job = name==="workspace_continue" ? jobs.get(args.terminal_id) : start(name,args)
  if(!job || job.finish) return result("Unknown or busy terminal")
  if(args.input && !job.tty) return result("Input requires tty=true")
  calls.set(id,job)
  const finish = () => {
    clearTimeout(timer)
    calls.delete(id)
    job.finish=undefined
    if(job.closed) jobs.delete(job.token)
    const state = !job.closed ? "Running terminal_id="+job.token+"; use workspace_continue" :
      job.stopped ? "Stopped" : job.code===undefined ? "Command unavailable or interrupted" : "Exit code "+job.code
    const hint = job.installer && job.closed ? (job.code===0 ?
      " (installed for this task)" : " (check local runtime, public package version, wheel availability and registry)") : ""
    const text = state+hint+"\n"+(job.truncated?"[Earlier output truncated]\n":"")+job.output.toString("utf8")
    job.output=Buffer.alloc(0)
    job.truncated=false
    result(text,!!job.closed && !job.stopped && job.code!==0)
  }
  const timer = setTimeout(finish, args.wait_ms ?? (job.tty?1500:35000))
  job.finish=finish
  if(job.closed) return finish()
  if(args.stop) { job.stopped=true; job.socket.destroy() }
  else if(args.input) job.socket.write(args.input)
}
createInterface({input:process.stdin}).on("line", line => {
  let req
  try { req = JSON.parse(line) } catch { return }
  if(!req || typeof req!=="object") return
  const {id,method,params} = req
  if(method==="notifications/cancelled") calls.get(params?.requestId)?.socket.destroy()
  if(id==null) return
  const send = value => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,...value})+"\n")
  const reply = result => send({result})
  if(method==="initialize") return reply({
    protocolVersion:params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"smbot_workspace",version:"2"}
  })
  if(method==="ping") return reply({})
  if(method==="tools/list") return reply({tools})
  if(method==="tools/call" && !calls.has(id)) return run(id,params?.name,params?.arguments,reply)
  send({error:{code:-32601,message:"Unknown workspace operation"}})
}).on("close",()=>{ for(const job of jobs.values())job.socket.destroy() })
`
