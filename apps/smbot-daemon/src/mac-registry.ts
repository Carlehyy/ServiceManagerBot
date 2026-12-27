import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingMessage } from "node:http"
import { Agent, get } from "node:https"
import { pipeline } from "node:stream/promises"

export type Manager = "npm" | "pip"

const npmName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const pythonName = /^[a-z0-9][a-z0-9._-]*$/i
const hosts = { npm: "registry.npmjs.org", pip: "files.pythonhosted.org" }

export function packageList(manager: unknown, value: unknown): { manager: Manager; specs: string[] } {
  if ((manager !== "npm" && manager !== "pip") || !Array.isArray(value) || !value.length || value.length > 16)
    throw Error("Unsupported package request")
  const specs = value.map(spec => {
    if (typeof spec !== "string" || spec.length > 214) throw Error("Invalid package")
    const [name, version, ...extra] = spec.split(manager === "npm" ? /(?<!^)@/ : "==")
    if (!name || extra.length || !(manager === "npm" ? npmName : pythonName).test(name) ||
        (version !== undefined && !/^[0-9][A-Za-z0-9.+_-]{0,79}$/.test(version))) throw Error("Invalid package")
    return spec
  })
  return { manager, specs }
}

// Package managers only see an ephemeral loopback index. They cannot forward
// headers, supply remote URLs, upload files or follow upstream redirects.
export function artifactURL(manager: Manager, value: unknown) {
  if (typeof value !== "string" || value.length > 1024) return
  const origin = "https://" + hosts[manager]
  if (!value.startsWith(origin + "/")) return
  const path = value.slice(origin.length)
  if (manager === "npm" ? !/^\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(path)
    : !/^\/packages\/[a-f0-9/]+\/[\w.+-]+\.whl$/.test(path)) return
  if (path.split("/").some(part => part === "." || part === "..")) return
  return value
}

export async function openIndex(manager: Manager, proxy: Record<string, string>, signal: AbortSignal) {
  const prefix = "/" + randomBytes(20).toString("hex") + "/"
  const files = new Map<string, string>()
  const agent = new Agent({ proxyEnv: proxy, maxSockets: 3 })
  let available = 128 * 1024 * 1024, requests = 0
  let origin = ""
  function download(url: string, accept: string) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = get(url, { agent, headers: { accept }, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) }, res => {
        if (res.statusCode === 200) resolve(res)
        else { res.destroy(); reject(Error("Registry refused")) }
      })
      req.on("error", reject)
    })
  }
  function link(url: unknown) {
    const allowed = artifactURL(manager, url)
    if (!allowed || files.size >= 100_000) return
    const path = prefix + "files/" + files.size + "/" + allowed.split("/").pop()
    files.set(path, allowed)
    return origin + path
  }
  function budget(chunk: Buffer) {
    available -= chunk.length
    if (available < 0) throw Error("Download budget exceeded")
  }

  const server = createServer(async (req, res) => {
    const path = req.url ?? ""
    if (req.method !== "GET" || !path.startsWith(prefix) || path.length > 1200 || ++requests > 500) {
      res.writeHead(403).end()
      return
    }
    try {
      const artifact = files.get(path)
      if (artifact) {
        const stream = await download(artifact, "application/octet-stream")
        await pipeline(stream, async function* (source) {
          for await (const chunk of source) { budget(chunk); yield chunk }
        }, res)
        return
      }
      const name = decodeURIComponent(path.slice(prefix.length).replace(/\/$/, ""))
      if (name.length > 214 || !(manager === "npm" ? npmName : pythonName).test(name)) throw Error()
      const stream = manager === "npm"
        ? await download("https://registry.npmjs.org/" + name.replace("/", "%2f"), "application/vnd.npm.install-v1+json")
        : await download("https://pypi.org/simple/" + name + "/", "application/vnd.pypi.simple.v1+json")
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of stream) {
        budget(chunk)
        if ((size += chunk.length) > 16 * 1024 * 1024) throw Error()
        chunks.push(chunk)
      }
      const index = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      if (manager === "npm") {
        for (const [version, entry] of Object.entries(index.versions) as [string, { dist?: { tarball?: string; integrity?: string } }][]) {
          const dist = entry.dist
          const local = dist && link(dist.tarball)
          if (dist && local && dist.integrity?.startsWith("sha512-")) dist.tarball = local
          else delete index.versions[version]
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(index))
      } else {
        const rows = ["<!doctype html><html><body>"]
        for (const file of index.files) {
          const hash = file.hashes?.sha256
          if (file.yanked || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) continue
          const local = link(file.url)
          if (local) rows.push('<a href="' + local + '#sha256=' + hash + '">' + local.split("/").pop() + "</a>")
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(rows.join("\n") + "</body></html>")
      }
    } catch {
      if (!res.headersSent) res.writeHead(404).end()
      else res.destroy()
    }
  })
  server.maxConnections = 8
  function close() {
    server.close()
    server.closeAllConnections()
    agent.destroy()
  }
  try {
    signal.throwIfAborted()
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    signal.throwIfAborted()
    signal.addEventListener("abort", close, { once: true })
    const addr = server.address()
    if (!addr || typeof addr === "string") throw Error("Index unavailable")
    origin = "http://127.0.0.1:" + addr.port
    return { port: addr.port, url: origin + prefix }
  } catch (err) { close(); throw err }
}
