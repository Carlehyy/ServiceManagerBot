// node --import tsx scripts/backend-benchmark.mjs [baseline checkout]
// Run both revisions in one process. Only use synthetic files and in-memory stores.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import Fastify from "fastify"

const temp = mkdtempSync(join(tmpdir(), "smbot-bench-"))
const config = join(temp, "eabot_config")
const records = join(temp, "data/smbot-dev/records")
const roots = process.argv[2] ? [process.argv[2], "."] : ["."]
const samples = 31
const now = Date.UTC(2026, 11, 1)
const minutes = 60000
const size = 30000
const usage = process.threadCpuUsage ?? process.cpuUsage

async function compare(name, calls, before = () => {}) {
  const times = calls.map(() => [])
  const cpu = calls.map(() => [])
  for (let i = 0; i < samples + 3; i++) {
    before(i)
    const values = []
    for (let j = 0; j < calls.length; j++) {
      const k = (i + j) % calls.length
      const initial = usage()
      const start = performance.now()
      values[k] = await calls[k]()
      const elapsed = performance.now() - start
      const { user, system } = usage(initial)
      if (i >= 3) {
        times[k].push(elapsed)
        cpu[k].push((user + system) / 1000)
      }
    }
    if (calls.length === 2) assert.deepStrictEqual(values[0], values[1], name)
  }
  const stats = times.map((series, i) => {
    series.sort((a, b) => a - b)
    cpu[i].sort((a, b) => a - b)
    const percentiles = [0.5, 0.95].map(p => Number(series[Math.ceil(samples * p) - 1].toFixed(4)))
    return [...percentiles, cpu[i][Math.floor(samples / 2)], cpu[i][Math.ceil(samples * 0.95) - 1]]
  })
  console.log(name, ...stats)
}

async function load(root) {
  const module = name => import(pathToFileURL(resolve(root, "apps/smbot/src", name + ".ts")))
  const { registerAdminRoutes } = await module("admin/routes")
  const { ConfigLoader } = await module("config/loader")
  const { DEV_DEFAULT_PORTS } = await module("config/ports")
  const { AuthService, SESSIONS_FILE, SESSION_COOKIE } = await module("admin/auth")
  const { DigitalEmployeeStore } = await module("admin/digital-employee-store")
  const { SmartRoutingStore } = await module("smart-routing/store")
  const { Sources } = await module("operations/sources")
  const { events } = await module("smart-routing/ledger")
  const loader = new ConfigLoader(temp)
  loader.load()
  const app = Fastify()
  const auth = new AuthService({ dir: config, env: { SMBOT_ADMIN_PASSWORD: randomBytes(24).toString("hex") } })
  await registerAdminRoutes(app, {
    loader, auth, baseDir: temp, dataMode: "isolated", env: {}, startedAt: new Date(now), agentBackend: "acp",
    ports: { ...DEV_DEFAULT_PORTS, host: "127.0.0.1", connectGateway: false },
  })
  const digital = new DigitalEmployeeStore(null, () => now / 1000)
  const routing = new SmartRoutingStore(null, () => now)
  const sources = new Sources(auth, digital.db, routing.db, temp)
  return {
    auth, file: join(config, SESSIONS_FILE), digital, routing, sources,
    inbox: () => events(routing.db, 1, 1, ""),
    async get(url, token) {
      const response = await app.inject({ url, cookies: { [SESSION_COOKIE]: token } })
      assert.equal(response.statusCode, 200)
      return response.body
    },
    async close() {
      await app.close()
      digital.close()
      routing.close()
    },
  }
}

function populate({ digital: { db: d }, routing: { db: r } }) {
  d.exec("BEGIN")
  r.exec("BEGIN")
  const room = d.prepare(`INSERT INTO digital_employee_conversations(id,owner_id,agent_id,title,created_at,updated_at)
    VALUES(?,1,'agent','room',?,?)`)
  const message = d.prepare(`INSERT INTO digital_employee_messages(id,conversation_id,client_message_id,role,content,status,created_at)
    VALUES(?,?,?,?,'sample','complete',?)`)
  const event = r.prepare(`INSERT INTO smart_routing_events(id,owner_id,source,event_id,digest,payload_json,received_at)
    VALUES(?,1,'demo',?,'d','{}',?)`)
  const item = r.prepare(`INSERT INTO sr_items(id,owner_id,source,revision,title,rule_name,status,updated_at,current_run)
    VALUES(?,1,'demo','v1','item','rule','completed',?,?)`)
  const history = r.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,'event','sample',?)")
  const inbox = r.prepare(`INSERT INTO sr_inbox(ref,owner,channel,event_id,source,received,item,run,task)
    VALUES(?,1,'',?,'demo',?,?,?,?)`)
  const run = r.prepare(`INSERT INTO smart_routing_runs(id,owner_id,event_ref,item_id,status,received_at)
    VALUES(?,1,?,?,'completed',?)`)
  for (let i = 1; i <= size; i++) {
    const at = now - (size - i) * minutes
    const id = "x" + i, cid = "c" + (i % 100)
    if (i <= 100) room.run(cid, at / 1000, now / 1000)
    message.run("u" + i, cid, "key" + i, "user", at / 1000)
    message.run("a" + i, cid, null, "assistant", at / 1000)
    event.run(id, id, at)
    item.run(id, at, id)
    history.run(id, at)
    inbox.run(id, id, at, id, id, id)
    run.run(id, id, id, at)
  }
  d.exec("COMMIT")
  r.exec("COMMIT")
}

const versions = []
try {
  mkdirSync(config)
  mkdirSync(records, { recursive: true })
  writeFileSync(join(config, "config.json"), "{}")
  for (const root of roots) versions.push(await load(root))
  console.log(process.version, process.platform, process.arch, samples, "samples [p50, p95, CPU p50, CPU p95] ms",
    process.threadCpuUsage ? "thread CPU" : "process CPU")
  const { auth, file } = versions[0]
  const { token } = auth.createSession(1)
  for (const v of versions) assert.equal(v.auth.userBySession(token)?.id, 1)
  const chat = join(records, "chat.jsonl")
  for (const [n, rooms, matches] of [[100, 1, true], [3000, 100, true], [3000, 3000, true], [3000, 1, true], [3000, 1, false]]) {
    const rows = Array.from({ length: n }, (_, i) => {
      const sender = "h" + (10000000 + (i % rooms))
      return { sender, ts: "2026-11-29 11:00:00", chatKey: "dm_" + sender }
    })
    const lines = f => rows.map((row, i) => JSON.stringify({ ...row, ...f(i) })).join("\n") + "\n"
    writeFileSync(chat, lines(i => ({ content: "text " + i })))
    writeFileSync(join(records, "questions.jsonl"), lines(i => ({ question: (matches ? "text " : "other ") + i, answer: "ok" })))
    const calls = versions.map(v => () => v.get("/api/admin/sessions", token))
    const label = `sessions n=${n} rooms=${rooms} matched=${matches}`
    await compare(label + " rescan", calls, i => utimesSync(chat, now / 1000 + i, now / 1000 + i))
    await compare(label + " repeat", calls)
  }
  const [valid] = JSON.parse(readFileSync(file, "utf8")).sessions
  for (const count of [1, 1000, 5000]) {
    const sessions = Array.from({ length: count - 1 }, () => ({ ...valid, tokenHash: randomBytes(32).toString("hex") }))
    writeFileSync(file, JSON.stringify({ sessions: [...sessions, valid] }))
    await compare("auth/me " + count, versions.map(v => () => v.get("/api/auth/me", token)))
  }
  for (const v of versions) populate(v)
  for (const source of ["数字员工", "事件中枢"]) {
    for (const count of [10, size]) {
      await compare(source + " discover " + count, versions.map(v => () =>
        v.sources.discover(source, now - (count - 1) * minutes, 1001)))
    }
  }
  await compare("inbox first page", versions.map(v => v.inbox))
  await compare("employee list", versions.map(v => () => v.digital.list(1)))
  await compare("message page", versions.map(v => () => v.digital.messagePage("c1", 50)))
  for (const { digital, routing } of versions) {
    const bytes = db => Number(db.prepare("PRAGMA page_count").get().page_count) * Number(db.prepare("PRAGMA page_size").get().page_size)
    console.log("SQLite allocated bytes", bytes(digital.db), bytes(routing.db))
    digital.db.exec("UPDATE digital_employee_messages SET status='running' WHERE role='assistant' AND rowid<=2000")
  }
  for (const [name, store, prefix, sql] of [
    ["insert replies", "digital", "n", `INSERT INTO digital_employee_messages(id,conversation_id,role,content,status,created_at)
       VALUES(?,'c1','assistant','','running',${now / 1000 + 1})`],
    ["finish replies", "digital", "a", "UPDATE digital_employee_messages SET status='complete',content='done',elapsed_ms=42 WHERE id=?"],
    ["update items", "routing", "x", "UPDATE sr_items SET updated_at=updated_at+1 WHERE id=?"],
  ]) {
    await compare(name + " ×1000", versions.map(v => {
      const db = v[store].db, change = db.prepare(sql)
      return () => {
        db.exec("BEGIN")
        try {
          let count = 0
          for (let i = 1; i <= 1000; i++) count += Number(change.run(prefix + i).changes)
          return count
        } finally {
          db.exec("ROLLBACK")
        }
      }
    }))
  }
} finally {
  for (const v of versions) await v.close()
  rmSync(temp, { recursive: true, force: true })
}
