// npm run build && node scripts/assistant-workspace-load.mjs [--quick] [--interrupt]
// Fixed loopback workload. The driver owns the temporary root and runs outside the server's event loop.
import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const quick = process.argv.includes("--quick")
const interrupt = process.argv.includes("--interrupt")
const count = quick ? 8 : 100
const rounds = quick ? 2 : 12
const assistant = "/api/personal-assistant"
const folders = assistant + "/folders"
const path = "工作/同名.txt"
const check = (ok, label) => { if (!ok) throw Error(label) }
const report = data => console.log(JSON.stringify(data))
const round = n => Math.round(n * 10) / 10

async function worker() {
  const { AuthService, ADMIN_PASSWORD_ENV } = await import("../dist/smbot/admin/auth.js")
  const { ConfigLoader } = await import("../dist/smbot/config/loader.js")
  const { startServers } = await import("../dist/smbot/http/server.js")
  const { pilotFile } = await import("../dist/smbot/personal-assistant/folder-pilot.js")
  const baseDir = process.cwd()
  const dir = join(baseDir, "eabot_config")
  const first = !existsSync(dir)
  if (first) {
    mkdirSync(dir)
    writeFileSync(join(dir, "config.json"), "{}")
  }
  const env = { ...process.env, [ADMIN_PASSWORD_ENV]: randomUUID() }
  const auth = new AuthService({ dir, env })
  const users = []
  if (first) for (let i = 0; i < count; i++) {
    const username = "t00" + String(800000 + i)
    const created = auth.createPlatformUser({ username, name: "本地压测成员" + i, email: username + "@example.invalid" })
    check(created.ok && created.user.role === "user", "Could not create member")
    const password = randomUUID()
    check(auth.changePassword(created.user.id, created.initialPassword, password) === "ok", "Could not set password")
    users.push({ id: created.user.id, username, password })
  }
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const ports = { host: "127.0.0.1", ui: 0, callback: 0, admin: 0, connectGateway: false, wsUrl: "ws://127.0.0.1:0" }
  const server = await startServers({
    ports, callback: { disabled: true }, xiaolubanUpstream: null,
    admin: { baseDir, ports, loader, auth, env, dataMode: "isolated", token: randomUUID(), hostDiagnostics: false, smartRouting: null },
  })
  const { port } = JSON.parse(readFileSync(pilotFile(baseDir) + ".runtime", "utf8"))
  // Instrument only this disposable worker, never the application build.
  const { FolderIndex } = await import("../dist/smbot/personal-assistant/folder-store-index.js")
  process.on("message", msg => {
    if (msg?.interrupt && first) {
      const done = FolderIndex.prototype.done
      let writes = 0
      FolderIndex.prototype.done = function(request, result) {
        if (request === msg.interrupt && result.entry && ++writes === count / 2) process.exit(87)
        return done.call(this, request, result)
      }
      process.send("armed")
    }
    if (msg === "memory") process.send({
      rssMiB: round(process.memoryUsage().rss / 2 ** 20),
      peakRssMiB: round(process.resourceUsage().maxRSS / 1024),
    })
  })
  process.send({ port, users })
  await once(process, "disconnect")
  await server.close()
  process.exit(0)
}

let child, origin, users
async function receive(message) {
  const stop = new AbortController()
  try {
    const reply = once(child, "message", { signal: stop.signal })
    const exit = once(child, "exit", { signal: stop.signal }).then(() => { throw Error("Server exited") })
    if (message) child.send(message)
    return (await Promise.race([reply, exit]))[0]
  } finally { stop.abort() }
}

async function start(cwd) {
  const t = performance.now()
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|userprofile|home|temp|tmp|tmpdir|lang)$/i.test(key)))
  Object.assign(env, { SMBOT_DATA_MODE: "isolated", SMBOT_CONNECT_GATEWAY: "0", SMBOT_OPERATIONS: "0" })
  child = fork(fileURLToPath(import.meta.url), ["--worker", ...quick ? ["--quick"] : []],
    { cwd, env, stdio: ["ignore", "ignore", "inherit", "ipc"] })
  const ready = await receive()
  check(Number.isInteger(ready.port) && ready.port > 0, "Invalid ephemeral port")
  origin = "http://127.0.0.1:" + ready.port
  users ??= ready.users
  check(users.length === count, "Wrong member count")
  report({ phase: ready.users.length ? "setup" : "restart", users: count, rounds, elapsedMs: round(performance.now() - t) })
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, "exit")
  const kill = setTimeout(() => child.kill("SIGKILL"), 10000)
  try {
    if (child.connected) child.disconnect()
    check((await exit)[0] === 0, "Server shutdown failed")
  } finally { clearTimeout(kill) }
}

function latency(samples) {
  samples.sort((a, b) => a - b)
  const p = n => round(samples[Math.ceil(n * samples.length / 100) - 1])
  return { requests: samples.length, p50Ms: p(50), p95Ms: p(95), p99Ms: p(99), maxMs: p(100) }
}

let phase, samples, denied = 0, requests = 0, inFlight = 0, peak
async function measure(name, task) {
  phase = name
  samples = []
  peak = 0
  const priorDenied = denied
  const health = []
  let failures = 0, done = false
  // One independent probe at a time. Slow probes cannot produce a second load spike.
  const monitor = (async () => {
    do {
      const before = performance.now()
      try {
        const res = await fetch(origin + "/api/admin/health", { redirect: "error", signal: AbortSignal.timeout(15000) })
        if (!res.ok || (await res.json()).service !== "smbot-admin") failures++
      } catch { failures++ }
      health.push(performance.now() - before)
      if (!done) await sleep(250)
    } while (!done)
  })()
  const t = performance.now()
  let elapsed
  try { await task() } finally {
    elapsed = performance.now() - t
    done = true
    await monitor
  }
  report({ phase, ...latency(samples), peak, denied: denied - priorDenied, elapsedMs: round(elapsed),
    requestsPerSecond: round(samples.length * 1000 / elapsed), health: { ...latency(health), failures }, ...await receive("memory") })
  check(!failures, phase + " health probe failed")
}

async function request(user, endpoint, data, status = 200) {
  const start = performance.now()
  peak = Math.max(peak, ++inFlight)
  try {
    const res = await fetch(origin + endpoint, {
      method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { origin, ...user.cookie && { cookie: user.cookie }, ...data && { "content-type": "application/json" } },
      body: data && JSON.stringify(data),
    })
    const text = await res.text()
    requests++
    samples.push(performance.now() - start)
    check(res.status === status, phase + " " + (data?.op || endpoint.split("?")[0]) + ": unexpected HTTP " + res.status)
    if (status !== 200) {
      const error = JSON.parse(text)
      check(typeof error.error === "string" && Object.keys(error).length === 1, "Unexpected rejection payload")
      denied++
    } else if (endpoint === "/api/auth/login") {
      user.cookie = res.headers.get("set-cookie")?.split(";")[0]
      check(user.cookie, "Missing session")
    }
    return data ? JSON.parse(text) : text
  } finally { inFlight-- }
}

const call = (u, data, status) => request(u, folders, { username: u.username, readOnly: false, ...data }, status)
const file = ({ path, version }) => ({ path, version })
const download = (u, ref, status) => request(u, folders + "?" + new URLSearchParams({ ...file(ref), download: "1" }), undefined, status)
const read = async (u, ref) => check(await download(u, ref) === ref.text, phase + " content mismatch")
const open = async u => check((await request(u, assistant, { action: "open", username: u.username })).folders, "Missing workspace")
const all = (fn, n = count) => Promise.all(users.slice(0, n).map(fn))
const other = (i, k = 0) => users[(i + 1 + k % (count - 1)) % count]
const payload = (u, key) => u.prefix + " / " + key + "\n" + ("工作 " + u.id + " ").repeat(110)

async function write(u, cmd) {
  const { entry, conflict } = await call(u, cmd)
  check(entry?.version && (entry.path === cmd.path || conflict), "Unexpected write target")
  return { ...file(entry), text: cmd.text, conflict }
}

async function list(u) {
  const { entries } = await call(u, { op: "list", path: "工作" })
  check(entries.length === 2 && [u.ref, u.marker].every(ref =>
    entries.some(e => e.path === ref.path && e.version === ref.version)), "Unexpected listing")
}

async function history(u) {
  const { entries, more } = await call(u, { op: "versions", path })
  const versions = new Set(entries.map(e => e.version))
  check(!more && versions.size === entries.length && versions.size === u.old.size &&
    entries.every(e => e.path === path && u.old.has(e.version)), "Unexpected history")
}

async function verify(u) {
  await list(u)
  for (const item of [u.ref, u.first, u.marker]) await read(u, item)
  await history(u)
  check(!(await call(u, { op: "bin" })).entries.length, "Unexpected trash")
}

async function workload() {
  await measure("login", () => all(async u => {
    const { user } = await request(u, "/api/auth/login", { username: u.username, password: u.password })
    check(user.role === "user" && user.username === u.username, "Unexpected identity")
    delete u.password
  }))
  check(new Set(users.map(u => u.cookie)).size === count, "Duplicate session")
  // Deliberately reuse request IDs across accounts, with different content.
  const mkdir = randomUUID(), initial = randomUUID(), marker = randomUUID()
  await measure("provision", () => all(async u => {
    await open(u)
    check(!(await call(u, { op: "list", path: "" })).entries.length, "Workspace not empty")
    await call(u, { op: "mkdir", path: "工作", requestId: mkdir })
    u.prefix = randomUUID()
    u.old = new Set()
    u.burst = []
    u.first = u.ref = await write(u, { op: "create", path, text: payload(u, "initial"), requestId: initial })
    u.marker = await write(u, { op: "create", path: "工作/仅本人-" + u.id + ".txt", text: u.prefix, requestId: marker })
  }))

  for (const n of quick ? [2, 4, count] : [10, 40, count]) {
    const ids = Array.from({ length: rounds }, () => randomUUID())
    await measure("mixed-" + n, () => all(async (u, i) => {
      for (let k = 0; k < rounds; k++) {
        const prev = u.ref
        const edit = { op: "edit", ...file(prev), text: payload(u, n + "-" + k), requestId: ids[k] }
        u.ref = await write(u, edit)
        u.old.add(prev.version)
        if (!(k % 2)) check((await write(u, edit)).version === u.ref.version, "Replay mismatch")
        await read(u, prev)
        await list(u)
        await read(u, u.ref)
        await download(u, other(i, k).marker, 409)
        if (k % 2) await history(u)
      }
    }, n))
  }
  await measure("burst-" + count * 4, async () => {
    for (let k = 0; k < 3; k++) {
      const requestId = randomUUID()
      await all(async u => {
        const cmd = { op: "create", path: "突发" + k + ".txt", text: payload(u, "burst" + k), requestId }
        const [first, replay] = await Promise.all([write(u, cmd), write(u, cmd), read(u, u.ref), read(u, u.first)])
        check(first.version === replay.version, "Concurrent replay mismatch")
        u.burst.push(first)
      })
      await all(u => read(u, u.burst[k]))
    }
  })

  await measure("cross-account", () => all(async (u, i) => {
    const next = other(i)
    await download(u, next.ref, 409)
    await download(u, next.first, 409)
    await call(u, { op: "read", ...file(next.ref) }, 409)
    await call(u, { op: "list", path: "工作", username: next.username }, 403)
    const target = file(next.ref)
    await call(u, { op: "edit", ...target, requestId: randomUUID(), text: u.prefix }, 409)
    await call(u, { op: "trash", ...target, requestId: randomUUID() }, 409)
    await call(u, { op: "copy", ...target, requestId: randomUUID(), destination: "越界.txt" }, 409)
    check(!(await call(u, { op: "list", path: "工作", search: next.marker.path.split("/")[1] })).entries.length, "Foreign search match")
    await verify(u)
  }))
  await measure("trash", async () => {
    await all(async u => {
      u.bin = (await call(u, { op: "trash", ...file(u.burst[0]), requestId: randomUUID() })).entry
    })
    await all(async (u, i) => {
      const { entries } = await call(u, { op: "bin" })
      check(entries.length === 1 && entries[0].version === u.bin.version, "Unexpected trash entry")
      await call(u, { op: "restore", ...file(other(i).bin), requestId: randomUUID() }, 409)
      const { entry } = await call(u, { op: "restore", ...file(u.bin), requestId: randomUUID() })
      check(entry.path === u.burst[0].path, "Unexpected restore location")
      u.burst[0].version = entry.version
      await read(u, u.burst[0])
      check(!(await call(u, { op: "bin" })).entries.length, "Trash not empty")
    })
  })
  await measure("race", () => all(async u => {
    u.race = await Promise.all(["left", "right"].map(key => write(u, {
      op: "edit", ...file(u.burst[1]), requestId: randomUUID(), text: payload(u, key),
    })))
    check(u.race.filter(ref => ref.conflict).length === 1, "Missing conflict copy")
    for (const ref of u.race) await read(u, ref)
  }))
}

// Lose the worker halfway through simultaneous same-name edits, just after
// installing an original and before committing its snapshot and receipt.
async function interruptWrites(root) {
  const requestId = randomUUID()
  check(await receive({ interrupt: requestId }) === "armed", "Could not prepare interruption")
  const exit = once(child, "exit")
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45000)
  const results = await Promise.allSettled(users.map(u => write(u, {
    op: "edit", ...file(u.burst[2]), requestId, text: payload(u, "restart"),
  })))
  try {
    check(child.exitCode !== null || results.some(r => r.status === "rejected"), "Worker did not stop")
    check((await exit)[0] === 87, "Unexpected worker exit")
  } finally { clearTimeout(timeout) }
  for (const result of results) if (result.status === "rejected")
    check(result.reason instanceof TypeError && result.reason.cause, "Unexpected interruption response")
  await start(root)
  let changed = 0
  await measure("recover", () => all(async (u, i) => {
    await open(u)
    const old = u.burst[2]
    const now = (await call(u, { op: "list", path: "" })).entries.find(e => e.path === old.path)
    check(now, "Missing file after interruption")
    const text = await download(u, now)
    const result = results[i]
    if (text === payload(u, "restart")) changed++
    else check(text === old.text && result.status !== "fulfilled", "Lost acknowledged write or unexpected content")
    if (result.status === "fulfilled") check(result.value.version === now.version, "Wrong acknowledged version")
    u.burst[2] = { ...file(now), text }
    await read(u, old)
    await download(u, other(i).ref, 409)
  }))
  check(changed === count / 2 - 1, "Uncommitted file visible or committed file lost")
  report({ interruption: true, submitted: count, committed: changed, previous: count - changed,
    acknowledged: results.filter(r => r.status === "fulfilled").length })
}

async function inspect(root) {
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(root, "index.sqlite"), { readOnly: true })
  let files = 0
  try {
    check(db.prepare("PRAGMA integrity_check").get().integrity_check === "ok", "Database corruption")
    check(!db.prepare("SELECT 1 FROM requests WHERE request='@recovery'").get(), "Unresolved journal")
    const rows = db.prepare("SELECT member,slot,owner FROM members").all()
    check(rows.length === count && ["slot", "owner"].every(key => new Set(rows.map(row => row[key])).size === count),
      "Invalid workspace bindings")
    for (const { member, slot } of rows) {
      const u = users.find(u => member === u.id)
      check(u && ["staging", "trash"].every(dir => !readdirSync(join(root, dir, slot)).length), "Invalid owner or leftover data")
      const dir = join(root, "originals", slot)
      const refs = [u.ref, u.marker, u.burst[0], u.burst[2], ...u.race]
      check(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).length === refs.length, "Unexpected originals")
      for (const ref of refs) {
        check(readFileSync(join(dir, ref.path), "utf8") === ref.text, "On-disk content mismatch")
        files++
      }
    }
  } finally { db.close() }
  return files
}

async function run() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "smbot-workload-")))
  const t = performance.now()
  // Interrupting the driver must also stop its isolated server and remove synthetic accounts.
  const cancel = () => child?.kill()
  process.once("SIGINT", cancel)
  process.once("SIGTERM", cancel)
  let files
  try {
    await start(root)
    await workload()
    if (interrupt) await interruptWrites(root)
    await stop()
    await start(root)
    await measure("reopen", () => all(async u => {
      await open(u)
      await verify(u)
      for (const ref of [u.burst[0], u.burst[2], ...u.race]) await read(u, ref)
    }))
    await stop()
    files = await inspect(join(root, "data", "assistant-workspaces", "isolated"))
  } finally {
    try { await stop() } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
  }
  report({ ok: true, requests, denied, files, elapsedMs: round(performance.now() - t) })
}

if (process.send && process.argv[2] === "--worker") await worker()
else await run()
