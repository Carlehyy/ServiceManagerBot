import { realpathSync, writeFileSync } from "node:fs"
import { startCommandServer } from "./mac-command.js"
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

export async function startHarnessRunner(file: string, socketPath: string, workspace: string,
  profiles: { read: StreamLaunch; write: StreamLaunch }) {
  const root = realpathSync(workspace)
  const { key, release } = await startCommandServer(socketPath, (input, key) => {
    const { cwd, write, argv } = command(input, key, root)
    return { cwd, argv, profile: write ? profiles.write : profiles.read }
  })
  try {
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
