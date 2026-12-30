import { createHash, randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { jwtVerify, SignJWT } from "jose"
import type { AcpDaemonService } from "../agent/acp/daemon-service.js"
import type { ManagedAgent } from "../agent/acp/registry.js"

const MAX = 32 * 1024 * 1024
const CHUNK = 256 * 1024
const formats = new Map([["docx", "word"], ["xlsx", "cell"], ["pptx", "slide"]])
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")

function origin(value?: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if (/^https?:$/.test(url.protocol) && url.origin === value.replace(/\/$/, "")) return url.origin
  } catch { return }
}

type Session = {
  agentId: string
  valid: () => boolean
  expires: number
  source?: Buffer
  sourceId: string
  status: { done: boolean; saved?: string; conflict?: string; error?: boolean }
  save: (data: Buffer) => Promise<void>
  queue: Promise<void>
  processed: Set<string>
}

async function download(address: string, server: string) {
  const url = new URL(address)
  if (url.origin !== server || url.username || url.password) throw Error()
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) })
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > MAX) throw Error()
  const parts: Buffer[] = []
  let size = 0
  const reader = res.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if ((size += value.length) > MAX) throw Error()
      parts.push(Buffer.from(value))
    }
  } finally { await reader.cancel() }
  const bytes = Buffer.concat(parts)
  if (bytes.subarray(0, 4).toString() !== "PK\x03\x04") throw Error()
  return bytes
}

export function registerEditor(app: FastifyInstance, daemon: AcpDaemonService | undefined, env: NodeJS.Dict<string>) {
  const server = origin(env.SMBOT_ONLYOFFICE_URL)
  const callback = origin(env.SMBOT_ONLYOFFICE_CALLBACK_ORIGIN)
  const secret = Buffer.from(env.SMBOT_ONLYOFFICE_SECRET ?? "")
  if (!server || !callback || secret.length < 32 || !daemon) return
  const sessions = new Map<string, Session>()
  const cleanup = setInterval(() => {
    for (const [key, session] of sessions) if (session.expires <= Date.now()) sessions.delete(key)
  }, 60000).unref()
  app.addHook("onClose", async () => { clearInterval(cleanup); sessions.clear() })
  function lookup(key: string) {
    const session = sessions.get(key)
    if (session && session.expires > Date.now() && session.valid()) return session
  }

  // Source capabilities are independent from the public document key and expire after loading.
  app.get<{ Params: { key: string; id: string } }>("/office-files/:key/source/:id", (req, reply) => {
    const s = lookup(req.params.key)
    if (!s?.source || s.sourceId !== req.params.id) return reply.code(404).send()
    return reply.header("cache-control", "no-store").type("application/octet-stream").send(s.source)
  })
  app.post<{ Params: { key: string } }>("/office-files/:key/callback", async (req, reply) => {
    const { key } = req.params
    try {
      const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
      if (!token) throw Error()
      const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] })
      // Only consume signed fields. The JSON body is not trusted.
      const event = payload.payload as { key: string; status: number; url?: string }
      const s = lookup(key)
      if (!s || event.key !== key || ![1, 2, 3, 4, 6, 7].includes(event.status)) throw Error()
      const run = s.queue.then(async () => {
        if (s.status.done || event.status === 1) return
        s.source = undefined
        if (event.status === 3 || event.status === 7) { s.status.error = true; return }
        if (event.status !== 4) {
          if (!event.url) throw Error()
          const revision = digest(Buffer.from(event.url))
          if (!s.processed.has(revision)) {
            await s.save(await download(event.url, server))
            s.processed.add(revision)
            s.status.error = false
          }
        }
        if (event.status === 2 || event.status === 4) {
          s.status.done = true
          s.expires = Date.now() + 120000
        }
      })
      s.queue = run.catch(() => { s.status.error = true })
      await s.queue
      if (s.status.error && [2, 6].includes(event.status)) return { error: 1 }
      return { error: 0 }
    } catch { return reply.code(403).send({ error: 1 }) }
  })

  return {
    status(key: string, id: string) {
      const s = lookup(key)
      return s?.agentId === id ? s.status : undefined
    },
    async start(agent: ManagedAgent, path: string, valid: () => boolean, dark = false) {
      const title = path.split("/").at(-1)!
      const fileType = /\.([a-z]+)$/i.exec(title)?.[1]?.toLowerCase() ?? ""
      const documentType = formats.get(fileType)
      if (!documentType || !valid() || sessions.size >= 100) throw Error()
      const host = agent.host.id
      const root = agent.profile.cwd
      const chunks: Buffer[] = []
      let size = 0
      for (let offset = 0; !offset || offset < size;) {
        const part = await daemon.workspace(host, { action: "read", path, root, offset }, agent.nodeGeneration)
        if (!part.canEdit || !part.size || !Number.isSafeInteger(part.size) || part.size < 0 || part.size > MAX || (offset && size !== part.size) || !part.data) throw Error()
        size = part.size
        const bytes = Buffer.from(part.data, "base64")
        if (!bytes.length || bytes.length > CHUNK || (offset += bytes.length) > size) throw Error()
        chunks.push(bytes)
      }
      const source = Buffer.concat(chunks)
      const key = randomUUID()
      const sourceId = randomUUID()
      const base = callback + "/office-files/" + key
      const config = {
        documentType, document: { key, title, fileType, url: base + "/source/" + sourceId, permissions: { edit: true } },
        editorConfig: { mode: "edit", lang: "zh-CN", callbackUrl: base + "/callback",
          user: { id: String(agent.ownerId), name: "工作空间" },
          customization: { forcesave: true, compactToolbar: true, hideRightMenu: true, toolbarHideFileName: true,
            uiTheme: dark ? "theme-dark" : "theme-light", ...(fileType === "docx" ? { zoom: -2 } : {}) } },
      }
      const token = await new SignJWT(config).setProtectedHeader({ alg: "HS256" }).setExpirationTime("8h").sign(secret)
      if (sessions.size >= 100 || [...sessions.values()].reduce((n, s) => n + (s.source?.length ?? 0), size) > 2 * MAX) throw Error()
      const status: Session["status"] = { done: false }
      let expectedHash = digest(source)
      sessions.set(key, { agentId: agent.id, source, sourceId, valid, expires: Date.now() + 8 * 3600000,
        processed: new Set(), queue: Promise.resolve(), status, async save(data) {
          const hash = digest(data)
          if (hash === expectedHash) return
          const transferId = randomUUID()
          for (let offset = 0; offset < data.length; offset += CHUNK) {
            if (!valid()) throw Error()
            const end = Math.min(offset + CHUNK, data.length)
            const result = await daemon.workspace(host, { action: "save", root, path, offset, transferId,
              expectedHash, total: data.length, data: data.subarray(offset, end).toString("base64") }, agent.nodeGeneration)
            if (result.size !== end) throw Error()
            if (end === data.length) {
              const name = result.savedName
              if (!name || /[\\/:\x00-\x1f]/.test(name) || !name.toLowerCase().endsWith("." + fileType)) throw Error()
              if (name !== title) status.conflict = name
              status.saved = name
              path = path.slice(0, path.lastIndexOf("/") + 1) + name
              expectedHash = hash
            }
          }
        } })
      setTimeout(() => { const s = sessions.get(key); if (s) s.source = undefined }, 120000).unref()
      return { key, documentServerUrl: server + "/", config: { ...config, token } }
    },
  }
}
