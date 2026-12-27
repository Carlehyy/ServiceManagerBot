import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, realpathSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { join } from "node:path"
import { once } from "node:events"
import type { StreamLaunch } from "./streams.js"

// The Harness local sandbox provider accepts a runner with this mount contract.
// Refuse unfamiliar options and extra roots. No SBPL, environment, executable
// for the sandbox itself, or additional permissions come from the client.
const readonly = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"]
const failure = "smbot: local sandbox unavailable"

export function harnessRunner(file: string) {
  return { id: "sandbox", config: { runnerCommand: [process.execPath, file], runnerFailureSignatures: [failure] } }
}

function command(input: unknown, key: string, root: string) {
  const request = input as { key: string; cwd: string; args: string[] }
  if (request?.key !== key || !Array.isArray(request.args) ||
      !request.args.every(s => typeof s === "string" && !s.includes("\0"))) throw Error(failure)
  const cwd = realpathSync(request.cwd)
  if (cwd !== root && !cwd.startsWith(root + "/")) throw Error(failure)
  const args = request.args
  const write = args[readonly.length] === "--tmpfs"
  const expected = write ? [...readonly, "--tmpfs", "/tmp", "--bind", root, root] : readonly
  if (expected.some((s,i) => args[i] !== s) || args[expected.length] !== "--" || !args[expected.length + 1])
    throw Error(failure)
  return { cwd, write, argv: args.slice(expected.length + 1) }
}

// Darwin refuses a second different Seatbelt profile inside a confined
// process. Start each approved command as a sibling with its own, narrower
// sandbox. This endpoint exists only for one disposable ACP profile.
export async function startHarnessRunner(file: string, socketPath: string, workspace: string,
  profiles: { read: StreamLaunch; write: StreamLaunch }) {
  const root = realpathSync(workspace)
  const key = randomBytes(32).toString("hex")
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    if (sockets.size >= 8) { socket.destroy(); return }
    sockets.add(socket)
    socket.on("error", () => socket.destroy())
    socket.on("close", () => sockets.delete(socket))
    socket.setTimeout(5000, () => socket.destroy())
    let buffer = Buffer.alloc(0)
    const read = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 256 * 1024) { socket.destroy(); return }
      const newline = buffer.indexOf(10)
      if (newline < 0) return
      socket.off("data", read)
      socket.setTimeout(0)
      try {
        const { cwd, write, argv } = command(JSON.parse(buffer.subarray(0,newline).toString()), key, root)
        const profile = write ? profiles.write : profiles.read
        // The fixed launcher always enters the selected sandbox before exec.
        const child = spawn(profile.file, [...profile.args, "--", ...argv], {
          env: profile.env, cwd, detached:true, shell:false, stdio:["ignore","pipe","pipe"],
        })
        const stop = () => {
          if (child.pid && child.pid > 1) try { process.kill(-child.pid, "SIGKILL") } catch { /* already gone */ }
        }
        socket.once("close", stop)
        child.once("error", () => socket.destroy())
        child.once("exit", () => { stop(); socket.off("close", stop) })
        for (const [fd, pipe] of [child.stdout,child.stderr].entries()) {
          pipe.on("data", (b:Buffer) => {
            if (!socket.write(JSON.stringify([fd,b.toString("base64")])+"\n")) {
              pipe.pause()
              socket.once("drain", () => pipe.resume())
            }
          })
          pipe.on("error", () => socket.destroy())
        }
        child.once("close", code => socket.end(JSON.stringify([2,code ?? 1])+"\n"))
      } catch { socket.destroy() }
    }
    socket.on("data", read)
  })
  const release = () => {
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  try {
    server.listen(socketPath)
    await once(server,"listening")
    chmodSync(socketPath,0o600)
    writeFileSync(file, `
const s = require("node:net").connect(${JSON.stringify(socketPath)})
process.exitCode = 125
s.on("error", () => s.destroy())
s.on("connect", () => s.write(JSON.stringify({ key:${JSON.stringify(key)}, cwd:process.cwd(), args:process.argv.slice(2) })+"\\n"))
let complete = false
require("node:readline").createInterface({input:s}).on("line", line => {
  const [fd,value] = JSON.parse(line)
  if (fd===2) { complete=true;process.exitCode=value;return }
  const stream = fd===0 ? process.stdout : process.stderr
  if (!stream.write(Buffer.from(value,"base64"))) { s.pause();stream.once("drain",()=>s.resume()) }
})
s.on("close",()=>{if(!complete)console.error(${JSON.stringify(failure)})})
`, {flag:"wx",mode:0o600})
    return release
  } catch (e) { release(); throw e }
}
