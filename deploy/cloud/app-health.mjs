import { createConnection } from "node:net"

const origin = "http://127.0.0.1:3111"
const signal = AbortSignal.timeout(2500)
const health = await fetch(`${origin}/api/admin/health`, { signal })
const page = await fetch(origin, { signal })
if (!health.ok || !(await health.json()).ok || !page.headers.get("content-type")?.includes("text/html")) {
  throw new Error("Platform HTTP or web assets are unavailable")
}

await new Promise((resolve, reject) => {
  const peer = createConnection({ host: process.env.SMBOT_DAEMON_LISTEN_HOST, port: 4443, signal })
  peer.once("error", reject)
  peer.once("connect", () => {
    peer.destroy()
    resolve()
  })
})
