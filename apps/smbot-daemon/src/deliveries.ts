import { createHash } from "node:crypto"
import { lstat, opendir, realpath } from "node:fs/promises"
import { join, parse } from "node:path"
import { deliveryLimit, deliveryPart, deliveryPath, deliveryRefs, type Output } from "../../smbot/src/agent/acp/deliveries.js"
import type { EmployeeStep } from "../../smbot/src/agent/acp/employee-steps.js"
import { workspaceRpc } from "./workspace.js"

type Snapshot = Map<string, { size: number; stamp: string }>
const active = new Map<string, Set<{ overlap: boolean }>>()
const document = /\.(?:docx?|xlsx?|pptx?|pdf|od[tsp]|csv|tsv|md|txt|html?|zip|png|jpe?g|webp|gif|mp[34]|wav)$/i

// Stop at a bounded prefix. A partial baseline must never make existing files
// look new. Never descend through links, the entire drive or hidden directories.
async function snapshot(root: string) {
  const files: Snapshot = new Map()
  const until = performance.now() + 500
  let remaining = 2500
  const visit = async (dir: string, prefix: string, depth: number) => {
    if (await realpath(dir) !== dir) throw Error()
    for await (const entry of await opendir(dir)) {
      if (--remaining < 0 || performance.now() > until) throw Error()
      if (!deliveryPart(entry.name) || entry.isSymbolicLink()) continue
      const file = join(dir,entry.name)
      const path = prefix + entry.name
      if (entry.isDirectory() && depth < 4) await visit(file,path + "/",depth + 1)
      if (!entry.isFile() || !deliveryPath(path)) continue
      const s = await lstat(file)
      if (s.isFile() && s.nlink === 1) files.set(path, { size:s.size, stamp:[s.size,s.mtimeMs,s.ctimeMs,s.ino].join(":") })
    }
  }
  await visit(root,"",0)
  return files
}

async function digest(root: string, path: string, size: number) {
  const hash = createHash("sha256")
  for (let offset = 0; offset < size;) {
    const part = await workspaceRpc({ action:"read", root, path, offset })
    if (part.size !== size || !part.data) throw Error()
    const data = Buffer.from(part.data,"base64")
    if (!data.length || offset + data.length > size) throw Error()
    hash.update(data)
    offset += data.length
  }
  return hash.digest("hex")
}

export async function beginDelivery(cwd: string) {
  const empty = async (): Promise<Output[]> => []
  const root = await realpath(cwd).catch(() => "")
  if (!root || root === parse(root).root) return empty
  const peers = active.get(root) ?? new Set<{ overlap: boolean }>()
  for (const peer of peers) peer.overlap = true
  const session = { overlap: peers.size > 0 }
  peers.add(session)
  active.set(root,peers)
  const before = await snapshot(root).catch(() => undefined)
  return async (text?: string, steps: EmployeeStep[] = []): Promise<Output[]> => {
    try {
      if (!text || !before) return []
      const after = await snapshot(root)
      const refs = new Set(deliveryRefs(text,cwd))
      const edits = new Set(steps.filter(s => (s.kind === "edit" || s.kind === "move") && s.status === "completed").flatMap(s => s.files))
      const changed = [...after].filter(([path,stat]) => stat.size && before.get(path)?.stamp !== stat.stamp)
      const names = new Map<string,number>()
      for (const [path] of changed) {
        const name = path.split("/").at(-1)!
        names.set(name,(names.get(name) ?? 0) + 1)
      }
      const candidates = changed.filter(([path]) => document.test(path))
      const results: Output[] = []
      let budget = deliveryLimit
      for (const [path,{ size }] of changed) {
        if (results.length >= 20) break
        const name = path.split("/").at(-1)!
        const start = text.indexOf(name)
        const mentioned = start >= 0 && (!start || /[\s：:，。、“"'（(【`]/.test(text[start-1]!)) &&
          !/[a-zA-Z0-9._-]/.test(text[start+name.length] ?? "")
        const named = refs.has(path) || (names.get(name) === 1 && (mentioned || edits.has(name)))
        if (!named && (session.overlap || candidates.length !== 1 || !document.test(path) || before.has(path))) continue
        const item: Output = {path,size}
        // Only hash confirmed documents. An inferred or concurrently produced file
        // requires an explicit owner action before any content leaves this machine.
        if (named && !session.overlap && document.test(path) && size <= budget) {
          budget -= size
          item.sha256 = await digest(root,path,size).catch(() => undefined)
        }
        results.push(item)
      }
      if (session.overlap) for (const item of results) delete item.sha256
      return results
    } catch { return [] }
    finally {
      peers.delete(session)
      if (!peers.size) active.delete(root)
    }
  }
}
