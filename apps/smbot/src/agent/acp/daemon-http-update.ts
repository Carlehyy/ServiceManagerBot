import { randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { daemonUpdatePayload, newerRelease } from "./daemon-protocol.js"
import { DaemonAuthFailures } from "./daemon-hub.js"
import type { AcpDaemonService, AcpNodeView } from "./daemon-service.js"
import type { AcpNodeRecord } from "./nodes.js"

type Attempt = {
  downloaded?: boolean
  generation: number
  id: string
  version: string
  digest: string
  received: number
  total: number
  state: "transferring" | "applying" | "succeeded" | "failed"
  at: number
}

// The HTTPS path never authorizes an ACP session. In particular, reporting
// progress or a replacement version cannot turn an offline computer online.
export class DaemonHttpUpdates {
  private readonly failures = new DaemonAuthFailures(10, 60_000)
  private readonly attempts = new Map<string, Attempt>()

  private current(node: AcpNodeRecord) {
    const attempt = this.attempts.get(node.nodeId)
    if (!attempt || attempt.generation !== node.generation) return
    if (
      Date.now() - attempt.at > (attempt.state === "applying" ? 210_000 : 120_000) &&
      (attempt.state === "transferring" || attempt.state === "applying")
    ) {
      attempt.state = "failed"
      attempt.at = Date.now()
    }
    return attempt
  }

  view(node: AcpNodeRecord): Pick<AcpNodeView, "update" | "upgrade"> | null {
    const attempt = this.current(node)
    if (!attempt) return null
    const { state, version, received, total, at } = attempt
    if (state === "transferring") return { update: { state, version, received, total }, upgrade: null }
    return {
      update: state === "applying" ? { state, version } : null,
      upgrade: { state, version, at, reason: state === "failed" ? "failed" : null },
    }
  }

  clear(nodeId: string) {
    this.attempts.delete(nodeId)
  }

  respond(service: AcpDaemonService, req: IncomingMessage, res: ServerResponse, remote: string) {
    res.setHeader("cache-control", "no-store")
    const reply = (status: number, body: object = {}) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    const headers = req.headers
    if (headers.cookie !== undefined || headers.origin !== undefined || !service.hub) return reply(403)
    if (this.failures.blocked(remote, Date.now())) return reply(429)
    const token = /^Bearer ([^\s]{1,256})$/.exec(headers.authorization ?? "")?.[1]
    const node = token && service.nodes.byToken(token)
    if (!node) {
      this.failures.record(remote, Date.now())
      return reply(403)
    }
    const host = service.updateHost(node.hostId)
    if (!host || host.ownerId !== node.ownerId || host.os !== headers["x-smbot-os"]) return reply(403)
    const posix = host.os !== "windows"
    const phase = headers["x-smbot-phase"]
    const id = headers["x-smbot-transfer"]
    const version = headers["x-smbot-version"]
    const release = service.release(posix)
    if (!release || typeof version !== "string") return reply(409)
    const online = service.hub.isOnline(node.nodeId)
    const current = this.current(node)
    const active =
      current && current.id === id && current.digest === release.sha256 && current.version === release.version
    if (phase === "check") {
      if (online || host.autoUpgrade === false || !newerRelease(release.version, version))
        return reply(200, { nodeId: node.nodeId })
      if (
        current?.state === "applying" ||
        (current?.state === "failed" && current.digest === release.sha256 && Date.now() - current.at < 30 * 60_000)
      )
        return reply(409)
      const { size, sha256, version: target } = release
      const signing = service.nodes.signing()
      const signature = signing.sign(daemonUpdatePayload(target, sha256, size)).toString("hex")
      const transferId = randomUUID()
      this.attempts.set(node.nodeId, {
        generation: node.generation,
        id: transferId,
        version: target,
        digest: sha256,
        total: size,
        received: 0,
        state: "transferring",
        at: Date.now(),
      })
      return reply(200, {
        nodeId: node.nodeId,
        transferId,
        updateKey: signing.publicKey,
        offer: { version: target, size, sha256, signature, chunkSize: 256 * 1024 },
      })
    }
    const pulling = typeof id === "string" && service.hub.pulling(node.nodeId, id)
    if (
      phase === "download" &&
      (pulling || (active && !online && host.autoUpgrade !== false && current.state === "transferring"))
    ) {
      const delivery = service.beginDownload(remote, posix, true)
      if (!delivery.ok) return reply(delivery.status)
      res.once("close", delivery.release)
      if (active && !online)
        res.once("finish", () => {
          current.downloaded = true
        })
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": delivery.bytes.length })
      return res.end(delivery.bytes)
    }
    if (!active || online) return reply(409)
    if (phase === "failed" && (current.state === "transferring" || current.state === "applying")) {
      current.state = "failed"
    } else if (phase === "complete" && current.state === "applying" && version === current.version) {
      service.nodes.recordUpgrade(node.nodeId, version)
      current.state = "succeeded"
    } else if (
      current.state === "transferring" &&
      host.autoUpgrade !== false &&
      newerRelease(release.version, version)
    ) {
      const received = Number(headers["x-smbot-received"])
      if (!Number.isSafeInteger(received) || received < current.received || received > current.total) return reply(400)
      if (phase === "install" && current.downloaded && received === current.total) current.state = "applying"
      else if (phase !== "progress") return reply(400)
      current.received = received
    } else return reply(409)
    current.at = Date.now()
    return reply(200, { nodeId: node.nodeId })
  }
}
