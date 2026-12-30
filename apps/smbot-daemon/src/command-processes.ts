import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

// Only the daemon-spawned adapter is a trusted root. Never use PIDs, arguments
// or process names supplied by the model. Exclude exited and stopped workers.
function descendants(root: number, rows: string, since = 0) {
  const children = new Map<number, number[]>()
  const recent = new Set<number>()
  for (const line of rows.split("\n")) {
    const [pid, parent, state, birth] = line.trim().split(/\s+/)
    if (!pid || !parent || !state || !/^\d+$/.test(pid) || !/^\d+$/.test(parent) || /^[ZXTt]/.test(state)) continue
    const list = children.get(+parent) ?? []
    list.push(+pid)
    children.set(+parent, list)
    if (!since || (birth && Number(birth) >= since)) recent.add(+pid)
  }
  const found = new Set([root])
  for (const parent of found) for (const pid of children.get(parent) ?? []) found.add(pid)
  found.delete(root)
  return new Set([...found].filter(pid => recent.has(pid)))
}

// The slim Linux image has no ps. A command can be started by any adapter
// thread. Walk only its descendants, including grandchildren of shell scripts.
async function linuxWorkers(root: number, signal: AbortSignal) {
  const found = new Set([root])
  let budget = 4096
  for (const parent of found) {
    signal.throwIfAborted()
    const dir = "/proc/" + parent + "/task"
    const tids = await readdir(dir)
    budget -= tids.length
    if (budget < 0) throw Error("worker limit")
    for (const tid of tids) {
      const children = await readFile(join(dir, tid, "children"), {encoding:"utf8",signal})
      for (const id of children.trim().split(/\s+/)) {
        if (!/^\d+$/.test(id) || found.has(+id)) continue
        const stat = await readFile("/proc/" + id + "/stat", {encoding:"utf8",signal})
        const [state, ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
        if (ppid === String(parent) && state && !/^[ZXTt]/.test(state)) found.add(+id)
      }
    }
  }
  found.delete(root)
  return found
}

async function workers(root: number, signal: AbortSignal, since: number) {
  if (process.platform === "linux") {
    // A sibling thread or a short-lived pipeline stage may exit between reads.
    try { return await linuxWorkers(root, signal) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
      return linuxWorkers(root, signal)
    }
  }
  const opts = { signal, windowsHide:true, timeout:4000, maxBuffer:2 ** 20 }
  if (process.platform === "darwin") {
    const { stdout } = await exec("/bin/ps", ["-A", "-o", "pid=,ppid=,state="], opts)
    return descendants(root, stdout)
  }
  if (process.platform !== "win32" || !process.env.SystemRoot) throw Error("unsupported")
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const script = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate -ErrorAction Stop | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) R $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }'
  const { stdout } = await exec(shell, ["-NoProfile","-NonInteractive","-Command",script], opts)
  return descendants(root, stdout, since)
}

// Ignore helpers (including an already-running model server) that predate
// session/prompt. A failed inspection never establishes command liveness.
export async function monitorWorkers(root: number, signal: AbortSignal) {
  // Windows provides creation times, so normal turns never launch PowerShell.
  const since = Date.now()
  const before = process.platform === "win32" ? new Set<number>() : await workers(root, signal, since)
  return async () => {
    const current = await workers(root, signal, since)
    for (const pid of current) if (!before.has(pid)) return true
    return false
  }
}

// Informational RSS only. Count the owned guard and descendants, never a
// desktop session. Process lists and command lines are not logged or stored.
export function treeMiB(root:number,rows:string){
  const children=new Map<number,number[]>(),sizes=new Map<number,number>()
  for(const line of rows.split("\n")){
    const [pid,parent,kib]=line.trim().split(/\s+/).map(Number)
    if(!pid || !parent || kib===undefined || !Number.isSafeInteger(kib) || kib<0)continue
    const ids=children.get(parent)??[]
    ids.push(pid)
    children.set(parent,ids)
    sizes.set(pid,kib)
  }
  if(!sizes.has(root))return
  const found=new Set([root])
  let sum=0
  for(const id of found){
    sum+=sizes.get(id)??0
    for(const child of children.get(id)??[])found.add(child)
  }
  return Math.min(16_777_216,Math.ceil(sum/1024))
}

export async function taskMiB(root:number,signal:AbortSignal){
  const opts={signal,windowsHide:true,timeout:3000,maxBuffer:2**20}
  if(process.platform==="linux"){
    const ids=await linuxWorkers(root,signal)
    ids.add(root)
    let sum=0
    for(const pid of ids){
      const text=await readFile("/proc/"+pid+"/status",{encoding:"utf8",signal})
      sum+=Number(/^VmRSS:\s+(\d+)/m.exec(text)?.[1]??0)
    }
    return Math.min(16_777_216,Math.ceil(sum/1024))
  }
  if(process.platform==="darwin")return treeMiB(root,(await exec("/bin/ps",["-A","-o","pid=,ppid=,rss="],opts)).stdout)
  if(process.platform!=="win32" || !process.env.SystemRoot)return
  const shell=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe")
  const script='Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize -ErrorAction Stop | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([long]($_.WorkingSetSize / 1024))" }'
  return treeMiB(root,(await exec(shell,["-NoProfile","-NonInteractive","-Command",script],opts)).stdout)
}
