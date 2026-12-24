// Two independent, loopback-only HTTPS test services. All identities are synthetic.
// node scripts/plugin-http-fixture.mjs <ticketing|followup> <fixture-directory>
import { createServer } from "node:https"
import { DatabaseSync } from "node:sqlite"
import { readFileSync, appendFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

process.umask(0o077)
const [, , service, dir] = process.argv
if (!["ticketing", "followup"].includes(service) || !dir) throw Error("fixture arguments")
const read = (name) => readFileSync(join(dir, name))
const port = JSON.parse(read("ports.json"))[service]
if (!Number.isInteger(port) || port < 1024 || [3111, 4080, 4081, 4082].includes(port)) throw Error("fixture port")
const ticket = service === "ticketing"
const db = new DatabaseSync(join(dir, service + ".db"))
db.exec(
  "CREATE TABLE IF NOT EXISTS comments (actor TEXT, request TEXT, content TEXT, receipt TEXT, UNIQUE(actor,request))",
)
const server = createServer({ key: read("local.key"), cert: read("local.crt") }, async (req, res) => {
  const reply = (status, obj = {}) => {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify(obj))
  }
  try {
    if (req.headers.host !== "127.0.0.1:" + port || req.headers.origin) return reply(403)
    const key = ticket ? req.headers.authorization : req.headers["x-api-key"]
    const actor = JSON.parse(read(service + "-identities.json")).find(
      (a) => a.key && key === (ticket ? "Bearer " : "") + a.key,
    )
    if (!actor) return reply(401)
    const { id, subject, permissions } = actor
    const { pathname: path, searchParams: q } = new URL(req.url, "https://localhost")
    const op = req.method + " " + path
    const log = (name) =>
      appendFileSync(
        join(dir, service + ".log.jsonl"),
        JSON.stringify({ id, name, lang: q.get("lang"), count: q.get("limit"), completed: q.get("completed") }) + "\n",
        { mode: 0o600 },
      )
    const tenant = "test-team"
    if (ticket && op === "GET /api/v1/me") {
      log("identity")
      return reply(200, { data: { employeeId: subject, tenant, permissions } })
    }
    if (!ticket && op === "GET /api/profile") {
      log("identity")
      return reply(200, { principal: { id: subject, tenant } })
    }
    if (!ticket && op === "GET /api/visits") {
      log("list_visits")
      const items = Array.from({ length: 6 }, (_, i) => ({
        date: "2026-12-" + (24 - i),
        status: id + "-" + (i % 2 && q.get("completed") === "true" ? "已完成" : "待回访"),
        owner: subject,
        internal: "omit-internal",
      }))
      return reply(200, { result: { items: items.slice(0, Math.min(10, Number(q.get("limit")))) } })
    }
    if (!ticket || !permissions.includes("read")) return reply(403)
    if (op === "GET /api/v1/tickets/T-1042") {
      log("get_ticket")
      const last = db.prepare("SELECT content FROM comments WHERE actor=? ORDER BY rowid DESC LIMIT 1").get(subject)
      return reply(200, {
        ok: true,
        data: {
          owner: subject,
          number: "T-1042",
          status: id === "A" ? "处理中" : "等待回复",
          summary: id + "-private " + (last?.content ?? "尚无备注"),
          internal: "omit-internal",
        },
      })
    }
    if (op === "POST /api/v1/tickets/T-1042/comments" && permissions.includes("write")) {
      log("add_comment")
      let body = ""
      for await (const chunk of req) {
        body += chunk
        if (body.length > 65536) return reply(413)
      }
      const { content } = JSON.parse(body),
        request = req.headers["idempotency-key"]
      if (!request || typeof content !== "string" || !content.trim()) return reply(400)
      db.prepare("INSERT OR IGNORE INTO comments VALUES(?,?,?,?)").run(subject, request, content, randomUUID())
      const { receipt } = db.prepare("SELECT receipt FROM comments WHERE actor=? AND request=?").get(subject, request)
      return reply(201, { ok: true, data: { owner: subject, commentId: receipt } })
    }
    log("denied")
    reply(403)
  } catch {
    reply(400)
  }
})
server.listen(port, "127.0.0.1")
