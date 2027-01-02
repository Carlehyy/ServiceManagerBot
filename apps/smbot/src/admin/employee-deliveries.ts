import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { AcpDaemonService } from "../agent/acp/daemon-service.js"
import type { ManagedAgent } from "../agent/acp/registry.js"
import { deliveryLimit, deliveryPath, externalDelivery, type Output } from "../agent/acp/deliveries.js"
import type { DigitalEmployeeStore, EmployeeConversation } from "./digital-employee-store.js"

export const deliverySchema = `
CREATE TABLE IF NOT EXISTS employee_deliveries (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES digital_employee_conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES digital_employee_messages(id) ON DELETE CASCADE,
  path TEXT NOT NULL, size INTEGER, sha256 TEXT, content BLOB,
  UNIQUE(conversation_id,message_id,path)
);
CREATE TABLE IF NOT EXISTS employee_delivery_receipts (
  delivery TEXT PRIMARY KEY REFERENCES employee_deliveries(id) ON DELETE CASCADE,
  sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
);
`

export function indexOutputs(db: DatabaseSync, cid: string, mid: string, files: Array<Partial<Output> & { path: string }>) {
  if (files.length) {
    const insert = db.prepare("INSERT OR IGNORE INTO employee_deliveries(id,conversation_id,message_id,path,size,sha256) VALUES(?,?,?,?,?,?)")
    for (const f of files) {
      if (deliveryPath(f.path)) insert.run(randomUUID(),cid,mid,f.path,f.size ?? null,f.sha256 ?? null)
      else if (externalDelivery(f.path)) insert.run(randomUUID(),cid,mid,f.path,null,null)
    }
  }
  // Version 1 omitted links to images outside the workspace when indexing old replies.
  db.prepare("UPDATE digital_employee_messages SET files_indexed=2 WHERE conversation_id=? AND id=?").run(cid,mid)
}

export function savedDelivery(db: DatabaseSync, cid: string, id: string) {
  const row = db.prepare("SELECT path,content FROM employee_deliveries WHERE conversation_id=? AND id=? AND content IS NOT NULL").get(cid,id)
  if (row && (deliveryPath(String(row.path)) || externalDelivery(String(row.path))) && row.content instanceof Uint8Array)
    return { path: String(row.path).split("/").at(-1)!, data: Buffer.from(row.content),
      sent() {
        db.prepare(`INSERT INTO employee_delivery_receipts(delivery,sent)
          SELECT id,1 FROM employee_deliveries WHERE id=? AND conversation_id=?
          ON CONFLICT(delivery) DO UPDATE SET sent=sent+1`).run(id,cid)
      }
    }
}

type Owner = { agent: ManagedAgent; c: EmployeeConversation }
type Params = { id: string; file: string }
export function registerDeliveries(app: FastifyInstance, store: DigitalEmployeeStore, daemon: AcpDaemonService | undefined,
  owner: (cid: string, uid: number) => Owner | undefined,
  operator: (req: FastifyRequest, reply: FastifyReply) => { userId: number } | null) {
  const db = store.db
  const pending = new Map<string,Promise<void>>()
  const hosts = new Map<string,Promise<void>>()
  const failed = store.failedDeliveries
  let reading = 0
  let closed = false
  app.addHook("onClose", async () => { closed = true })
  const route = "/api/admin/digital-employee/conversations/:id/deliveries"
  const missing = { error:"交付文件不存在或无权访问" }
  // Resolve all names on the server, including manual saves. Never accept a client
  // path or a replacement digest for an existing turn.
  function sync({ c,agent }: Owner, id: string) {
    const existing = pending.get(id)
    if (existing) return existing
    const host = agent.host.id
    const root = c.cwd ?? agent.profile.cwd
    const allowed = () => {
      const current = !closed && owner(c.id,c.ownerId)
      if (!current || current.agent.host.id !== host || current.agent.nodeGeneration !== agent.nodeGeneration ||
          (current.c.cwd ?? current.agent.profile.cwd) !== root) throw Error()
    }
    const copy = async () => {
      allowed()
      const file = db.prepare("SELECT path,size,sha256,content IS NOT NULL AS saved FROM employee_deliveries WHERE conversation_id=? AND id=?").get(c.id,id)
      if (!file || !daemon) throw Error()
      const path = String(file.path)
      const external = externalDelivery(path)
      if (external ? (agent.host.os === "windows") !== (external.root !== "/") : !deliveryPath(path)) throw Error()
      if (file.saved) return
      // macOS maps /tmp to /private/tmp. Preserve the original delivery link
      // and let the Daemon check every component from /, including nested links.
      if (agent.host.os === "macos" && external?.root === "/" && external.path.startsWith("tmp/"))
        external.path = "private/" + external.path
      const chunks: Buffer[] = []
      let size = file.size
      for (let offset = 0;;) {
        allowed()
        const request = () => daemon.workspace(host,{...(external ?? { root,path }),action:"read",offset}, agent.nodeGeneration)
        const part = await request().catch(async error => {
          if (offset) throw error
          await delay(450)
          allowed()
          return request()
        })
        size ??= part.size ?? null
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > deliveryLimit ||
            size !== part.size || !part.data || part.data.length > 350000) throw Error()
        const chunk = Buffer.from(part.data,"base64")
        if (!chunk.length || chunk.length > 262144 || chunk.toString("base64") !== part.data || offset + chunk.length > size) throw Error()
        chunks.push(chunk)
        offset += chunk.length
        if (offset === size) break
      }
      allowed()
      const bytes = Buffer.concat(chunks)
      const hash = createHash("sha256").update(bytes).digest("hex")
      if (file.sha256 && hash !== file.sha256) throw Error()
      // Synchronous quota check and write under the store's single-writer lock.
      const used = db.prepare(`SELECT coalesce(sum(d.size),0) AS total,
        coalesce(sum(CASE WHEN d.conversation_id=? THEN d.size ELSE 0 END),0) AS local
        FROM employee_deliveries d JOIN digital_employee_conversations c ON d.conversation_id=c.id
        WHERE c.owner_id=? AND d.content IS NOT NULL`).get(c.id,c.ownerId)!
      if (Number(used.total)+size > 16*deliveryLimit || Number(used.local)+size > 4*deliveryLimit) throw Error()
      if (!db.prepare("UPDATE employee_deliveries SET content=?,size=?,sha256=? WHERE conversation_id=? AND id=? AND content IS NULL")
        .run(bytes,size,hash,c.id,id).changes) throw Error()
    }
    if (pending.size >= 64) return Promise.reject(Error())
    failed.delete(id)
    const task = (hosts.get(host) ?? Promise.resolve()).catch(() => {}).then(async () => {
      while (reading >= 3 && !closed) await delay(150)
      reading++
      try { await copy() } finally { reading-- }
    }).catch(error => {
      if (failed.size >= 512) failed.delete(failed.values().next().value!)
      failed.add(id)
      if (!closed) {
        try {
          db.prepare(`INSERT INTO employee_delivery_receipts(delivery,failed)
            SELECT id,1 FROM employee_deliveries WHERE id=? AND conversation_id=? AND content IS NULL
            ON CONFLICT(delivery) DO UPDATE SET failed=failed+1`).run(id,c.id)
        } catch { /* Evidence is best effort. Keep the original copy error. */ }
      }
      throw error
    }).finally(() => {
      pending.delete(id)
      if (hosts.get(host) === task) hosts.delete(host)
    })
    hosts.set(host,task)
    pending.set(id,task)
    return task
  }
  app.get<{Params:Params}>(route, async (req,reply) => {
    const who = operator(req,reply)
    if (!who) return
    const scope = owner(req.params.id,who.userId)
    if (!scope) return reply.code(404).send(missing)
    const { c,agent } = scope
    // Older replies have no file metadata. Index only this owner's conversation
    // in small batches, without contacting the computer or copying historical files.
    const indexing = store.indexPreviousFiles(c.id,c.cwd ?? agent.profile.cwd)
    const rows = db.prepare(`SELECT d.id,d.message_id AS messageId,d.path,d.size,d.content IS NOT NULL AS cloud,
      m.created_at AS createdAt FROM employee_deliveries d JOIN digital_employee_messages m ON m.id=d.message_id
      WHERE d.conversation_id=? AND m.conversation_id=? ORDER BY m.created_at DESC,m.rowid DESC,d.rowid`).all(c.id,c.id)
    reply.header("cache-control","private, no-store")
    return { indexing, files: rows.map(row => ({ ...row, cloud: !!row.cloud,
      syncing:pending.has(String(row.id)), failed:failed.has(String(row.id)) })) }
  })
  app.post<{Params:Params}>(route + "/:file", async (req,reply) => {
    const who = operator(req,reply)
    if (!who) return
    const scope = owner(req.params.id,who.userId)
    if (!scope || !db.prepare("SELECT 1 FROM employee_deliveries WHERE id=? AND conversation_id=?").get(req.params.file,scope.c.id))
      return reply.code(404).send(missing)
    try { await sync(scope,req.params.file); return {ok:true} }
    catch { return reply.code(409).send({error:"未保存。请检查电脑连接、源文件是否变化和云端空间，单个文件上限 32 MiB。"}) }
  })
  return (c: EmployeeConversation, mid: string) => {
    const scope = owner(c.id,c.ownerId)
    if (!scope) return
    const rows = db.prepare("SELECT id FROM employee_deliveries WHERE conversation_id=? AND message_id=? AND sha256 IS NOT NULL AND size BETWEEN 1 AND ?")
      .all(c.id,mid,deliveryLimit)
    for (const row of rows) void sync(scope,String(row.id)).catch(() => {})
  }
}
