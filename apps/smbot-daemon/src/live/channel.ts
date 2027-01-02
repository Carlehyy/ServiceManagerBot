import type { SessionHead } from "../session-control.js"
import type { NativeView } from "./harness-view.js"
import { createConnection, type Socket } from "node:net"

export type Selection = { model: string; thought: string }
export type Snapshot = Selection & { revision: number }
export type NativeOperation = {
  action: "create" | "read" | "start" | "steer" | "queue" | "remove" | "interrupt"
  head?: SessionHead
  turn?: string
  text?: string
  request?: string
  item?: string
  model?: string
  thought?: string
}
export type NativeReply = { view: NativeView } | { accepted: boolean }

export interface Query {
  requestId: string
  id: string
  cwd: string
  expected?: Snapshot
  target?: Selection
  native?: NativeOperation
  deadline: number
}

export function receive(socket: Socket, handle: (value: any) => void) {
  let rest = ""
  socket.on("error", () => socket.destroy())
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    const frames = (rest + chunk).split("\n")
    rest = frames.pop()!
    if (rest.length > 512 * 1024) return socket.destroy()
    for (const frame of frames) {
      if (frame.length > 512 * 1024) return socket.destroy()
      try {
        handle(JSON.parse(frame))
      } catch {
        socket.destroy()
        return
      }
    }
  })
}

export function connectDesktop(
  path: string,
  preset: string,
  ids: () => Iterable<string>,
  dispatch: (q: Query, signal: AbortSignal) => Promise<Snapshot>,
  discover?: (id: string, cwd: string, signal: AbortSignal) => Promise<void>,
  ready: () => boolean = () => true,
  native?: (q: Query, signal: AbortSignal) => Promise<NativeReply>,
  terminalPid?: number,
) {
  let socket: Socket,
    lifetime: AbortController,
    timer: NodeJS.Timeout,
    closed = false
  function publish(frame: object) {
    if (closed || socket.readyState !== "open") return
    // A missed occupancy event would make the next heartbeat unsafe.
    if (socket.writableLength >= 256 * 1024) return socket.destroy()
    socket.write(JSON.stringify({ preset, ...frame }) + "\n")
  }
  function changed(id: string, removed = false) {
    publish({ id, removed })
  }
  function presence() {
    publish({ ready: ready(), writer: !!native, terminalPid })
  }
  const heartbeat = setInterval(presence, 2000).unref()
  function open() {
    const client = (socket = createConnection(path))
    client.unref()
    lifetime = new AbortController()
    client.on("connect", () => {
      if (closed) return
      try {
        if (discover) client.write(JSON.stringify({ preset, discovery: true }) + "\n")
        for (const id of ids()) changed(id)
        presence()
      } catch {
        // An unloading desktop host can revoke services before socket callbacks run.
        client.destroy()
      }
    })
    receive(client, (q: Query & { discover?: true }) => {
      if (closed || client.destroyed) return
      if (q.discover) {
        if (discover && typeof q.id === "string" && typeof q.cwd === "string")
          void discover(q.id, q.cwd, AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])).catch(() => {})
        return
      }
      const { id, requestId, deadline } = q
      if (!Number.isSafeInteger(deadline) || deadline < Date.now() || deadline > Date.now() + 3000 || !id || !requestId)
        return
      const reply = (value?: Snapshot | NativeReply) => {
        if (!client.destroyed) client.write(JSON.stringify({ requestId, id, value }) + "\n")
      }
      if (q.native) {
        if (native) void native(q, lifetime.signal).then(reply, () => reply())
        else reply()
      } else void dispatch(q, lifetime.signal).then(reply, () => reply())
    })
    client.on("close", () => {
      lifetime.abort()
      if (!closed) timer = setTimeout(open, 1000).unref()
    })
  }
  open()
  return {
    online: () => !closed && socket.readyState === "open",
    changed, presence, written: (id: string) => publish({ id, written: true }),
    close() {
      closed = true
      lifetime.abort()
      clearTimeout(timer)
      clearInterval(heartbeat)
      socket.destroy()
    },
  }
}
