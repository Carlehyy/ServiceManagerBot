/**
 * Daemon 在线升级 / 坏包回滚 / 新版本连上后崩溃回滚的真实验收：平台接入监听、真实配对、真实替换程序文件，
 * 升级后经 Daemon 跑一轮 ACP 会话。只在已获授权的隔离环境中使用，见 docs/architecture/local-acp.md。
 *
 * 用法（先 npm run build 与 npm run build:daemon；每个目录里含 smbot-daemon.exe 与 release.json）：
 *   node scripts/acp-upgrade-smoke.mjs --old <目录A> --new <目录B> [--bad <目录bad>] [--crash <目录C>] [--tls]
 * 可选：--preset <zcode|codeagent|deepseek>（默认 zcode）、--model <模型ID>、--cwd <Windows 绝对工作目录>
 * （默认在临时目录里新建）。
 * - `--bad`：坏包场景（版本从未连上平台），断言约 120 秒回滚、平台约 150 秒记 failed/confirm_timeout。
 * - `--crash`：新版本连上平台后自行退出的场景，断言平台先记 succeeded、旧进程在 30 秒健康窗口结束时回滚，
 *   平台改为 failed/rolled_back。两个包都必须能通过平台侧的清单校验（version 合法、sha256 与 size 与文件一致），
 *   这样才走得进 Daemon 的替换与回滚流程。
 *
 * 隔离保证：
 * - 平台侧配置目录、会话库与「发布目录」全部落在 os.tmpdir()/smbot-daemon-upgrade-smoke-* 下，
 *   接入监听只绑 127.0.0.1 的空闲端口；不读写仓库 eabot_config/ 与现网 data/，不连网关。
 *   发布目录由本脚本逐步拷入 A / B / bad / C，用来验证平台换包后立即读到的就是新包。
 * - Daemon 运行的是构建产物的一份临时拷贝，数据目录经 SMBOT_DAEMON_HOME 重定向到临时目录；
 *   安装时带 --no-autostart，全程不调用 autostart / uninstall：不写登录自启动项，也不碰本机已安装的正式 Daemon。
 *   控制管道是单实例锁，因此本机已有 Daemon 在运行时脚本会先提示并退出，不影响正式实例。
 * - 结束（无论成败）按 PID 结束本次临时目录下的 Daemon 进程，不按映像名误杀别人的进程；
 *   加 --tls 时走真实证书与指纹固定，并断言运行前后四个证书存储完全一致。
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { emptyAccessPolicy, newAccessRole } from "../dist/smbot/acl/access-policy.js"
import { acpPreset } from "../dist/smbot/agent/acp/launch.js"
import { parseWorkspace } from "../dist/smbot/agent/acp/workspace.js"
import { startDaemonListener } from "../dist/smbot/agent/acp/daemon-listener.js"
import { AcpSecretStore } from "../dist/smbot/agent/acp/secrets.js"
import { buildAgent } from "../dist/smbot/agent/factory.js"
import { AgentService } from "../dist/smbot/agent/service.js"
import { AgentSessionStore } from "../dist/smbot/agent/session-store.js"
import { Messenger, OutboxTransport } from "../dist/smbot/chat/sender.js"
import { accessPolicyRevision, atomicWriteJson, ConfigLoader } from "../dist/smbot/config/loader.js"
import { handleSession } from "../dist/smbot/features/intent/handlers.js"
import { SessionRouter } from "../dist/smbot/session/router.js"
import { JsonTemplates } from "../dist/smbot/templates/store.js"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const HOST_ID = "lab"
/** 平台等待新进程连接确认的时间（daemon-hub.ts 的 UPDATE_CONFIRM_TIMEOUT_MS）；坏包场景据此判失败。 */
const CONFIRM_TIMEOUT_MS = 150_000
/** Daemon 等不到新版本健康信号的回滚窗口（update.ts 的 ROLLBACK_TIMEOUT_MS）。 */
const ROLLBACK_TIMEOUT_MS = 120_000
/** 升级成功后的健康确认窗口（update.ts 的 HEALTH_CONFIRM_DELAY_MS）：旧进程要留观满这么久才退休。 */
const HEALTH_CONFIRM_MS = 30_000
/**
 * 接手的新进程清理运行 exe 备份的延迟（update.ts 的 RESIDUE_CLEANUP_DELAY_MS），从它自己的第一条 welcome 起算：
 * 旧进程退休时删不掉正在执行的 smbot-daemon-run.exe.old，只能等它退出后由新进程清理。
 */
const RESIDUE_CLEANUP_MS = 60_000
/** 从平台记 succeeded 起等运行 exe 备份消失的上限：60s 清理延迟 + 握手与轮询余量。 */
const RESIDUE_CLEANUP_WAIT_MS = 110_000
const EXE_NAME = "smbot-daemon.exe"
const GUI_EXE_NAME = "smbot-daemon-run.exe"
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const clock = (at = Date.now()) => new Date(at).toISOString().slice(11, 23)

// ----- 参数 -----------------------------------------------------------------

function usage() {
  return "用法：node scripts/acp-upgrade-smoke.mjs --old <目录A> --new <目录B> [--bad <目录bad>] [--crash <目录C>] [--tls] [--preset <id>] [--model <id>] [--cwd <Windows 绝对工作目录>]"
}

const options = { tls: false, preset: "zcode", model: null, cwd: null, old: null, new: null, bad: null, crash: null }
const argv = process.argv.slice(2)
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  const value = () => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("--")) throw new Error(`${arg} 缺少参数值\n${usage()}`)
    index += 1
    return next
  }
  if (arg === "--old") options.old = value()
  else if (arg === "--new") options.new = value()
  else if (arg === "--bad") options.bad = value()
  else if (arg === "--crash") options.crash = value()
  else if (arg === "--preset") options.preset = value()
  else if (arg === "--model") options.model = value()
  else if (arg === "--cwd") options.cwd = value()
  else if (arg === "--tls") options.tls = true
  else throw new Error(`不认识的参数：${arg}\n${usage()}`)
}
if (options.old === null || options.new === null) throw new Error(usage())
if (acpPreset(options.preset) === null) throw new Error(`未知预设：${options.preset}（可选 zcode / codeagent / deepseek）`)
if (options.cwd !== null && !/^[A-Za-z]:[\\/]/.test(options.cwd)) throw new Error(`--cwd 必须是 Windows 绝对路径：${options.cwd}`)
const secure = options.tls

/** 读一个发布目录：清单字段与平台 readDaemonRelease 的规则一致，并核对 SHA-256 与大小。 */
function loadPackage(dir, label) {
  const exe = path.join(dir, EXE_NAME)
  const manifest = path.join(dir, "release.json")
  assert.ok(existsSync(exe), `${label} 缺少 ${EXE_NAME}：${exe}`)
  assert.ok(existsSync(manifest), `${label} 缺少 release.json：${manifest}`)
  const doc = JSON.parse(readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""))
  assert.match(doc.version, /^[\w.+-]{1,32}$/, `${label} 的 version 不合法`)
  assert.match(doc.sha256, /^[0-9a-f]{64}$/i, `${label} 的 sha256 不合法`)
  const bytes = readFileSync(exe)
  assert.equal(bytes.length, doc.size, `${label} 的 size 与文件不符`)
  assert.equal(createHash("sha256").update(bytes).digest("hex"), doc.sha256.toLowerCase(), `${label} 的 SHA-256 与清单不符`)
  return { dir: path.resolve(dir), version: doc.version, sha256: doc.sha256.toLowerCase(), size: bytes.length }
}

const OLD = loadPackage(options.old, "旧版 A")
const NEW = loadPackage(options.new, "新版 B")
const BAD = options.bad === null ? null : loadPackage(options.bad, "坏包")
const CRASH = options.crash === null ? null : loadPackage(options.crash, "崩溃包 C")
const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-upgrade-smoke-"))
const publishDir = path.join(baseDir, "release")
const homeA = path.join(baseDir, "daemon-upgrade")
const homeBad = path.join(baseDir, "daemon-bad")
const homeCrash = path.join(baseDir, "daemon-crash")
const workDir = options.cwd ?? path.join(baseDir, "workspace")
let listener = null
let registry = null
/** runAcpSession 在模块顶层定义，用模块级绑定持有这些对象（块内 const 闭包看不到）。 */
let loader = null
let accessPolicy = () => null
let certStoreBefore = null
let failure = null
/** 验收过程中发现、但不该由脚本自行修复的可疑产品行为：收集证据后继续跑完剩余步骤。 */
const findings = []
/** 场景 2 / 3 的最终 upgrade 结果，供结尾总结使用。 */
let badOutcome = null
let crashOutcome = null

function noteFinding(scope, text, evidence = "") {
  findings.push({ scope, text, evidence })
  console.error(`[${clock()}] 疑似产品问题（${scope}）：${text}`)
  if (evidence !== "") for (const line of evidence.split("\n")) console.error(`  ${line}`)
}

/** 记录一条验收检查：成功打印 PASS；失败按「疑似产品问题」收集证据并继续，不中断后续场景。 */
function check(scope, ok, passText, failText, evidence = "") {
  if (ok) {
    console.log(`[${clock()}] 检查 ${scope}：PASS（${passText}）`)
    return true
  }
  noteFinding(scope, failText, evidence)
  return false
}

async function alivePids(pids) {
  const alive = new Set((await listProcesses()).map(row => row.ProcessId))
  return [...pids].filter(pid => alive.has(pid))
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

// ----- 进程与日志 -------------------------------------------------------------

/** 全部进程的 PID / 父 PID / 可执行路径；用于核对升级前后到底还剩哪个 Daemon 进程。 */
function listProcesses() {
  return new Promise((resolve, reject) => {
    const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate | ConvertTo-Json -Compress"
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    const timer = setTimeout(() => { child.kill(); reject(new Error("读取进程清单超时")) }, 60_000)
    child.stdout.on("data", chunk => { out += chunk.toString("utf8") })
    child.stderr.on("data", chunk => { err += chunk.toString("utf8") })
    child.on("error", error => { clearTimeout(timer); reject(error) })
    child.on("close", code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`读取进程清单失败：${err.trim().slice(0, 200)}`))
      const parsed = JSON.parse(out.trim() || "[]")
      resolve(Array.isArray(parsed) ? parsed : [parsed])
    })
  })
}

/** Win32_Process.CreationDate 经 ConvertTo-Json 是 "\/Date(毫秒)\/"。 */
function createdMs(row) {
  const match = typeof row.CreationDate === "string" ? /\/Date\((\d+)\)\//.exec(row.CreationDate) : null
  return match ? Number(match[1]) : 0
}

/** 临时目录在部分机器上会取到 8.3 短名（如 H00914~1），realpath 会展开成长名：两种写法都要认。 */
const homeVariantsCache = new Map()
function homeVariants(home) {
  const cached = homeVariantsCache.get(home)
  if (cached) return cached
  const variants = new Set([home.toLowerCase()])
  try { variants.add(realpathSync.native(home).toLowerCase()) } catch { /* 目录可能已被删除 */ }
  const list = [...variants]
  homeVariantsCache.set(home, list)
  return list
}
function underHome(home, value) {
  if (typeof value !== "string") return false
  const lower = value.toLowerCase()
  return homeVariants(home).some(root => lower.startsWith(root))
}

/** 临时目录里的 Daemon 本体与 GUI 副本；Agent 子进程（node.exe 等）不算。 */
function daemonRows(home, rows) {
  return rows.filter(row => /^smbot-daemon(-run)?\.exe$/i.test(String(row.Name ?? "")) && underHome(home, row.ExecutablePath))
}

function tailLog(file, lines = 10) {
  if (!existsSync(file)) return "（没有日志文件）"
  return readFileSync(file, "utf8").trim().split(/\r?\n/).slice(-lines).join("\n")
}

async function waitFor(label, predicate, timeout, detail = () => "") {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(250)
  }
  throw new Error(`${label}超时（${Math.round(timeout / 1000)}s）${detail()}`)
}

/** 只监听 127.0.0.1:0 拿一个空闲端口后立即释放（现网端口已被占用，不会被分配到）。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/**
 * 必须异步执行：平台侧的接入监听就跑在同一个 Node 进程里，spawnSync 会阻塞事件循环，
 * Daemon 的 WebSocket 握手永远等不到响应。命令里的程序路径来自本次临时目录。
 */
function daemon(home, args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    const exe = path.join(home, EXE_NAME)
    const child = spawn(exe, args, {
      env: { ...process.env, SMBOT_DAEMON_HOME: home }, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`daemon ${args[0]} 超时（${timeout} ms）`))
    }, timeout)
    child.stdout.on("data", chunk => { out += chunk.toString("utf8") })
    child.stderr.on("data", chunk => { err += chunk.toString("utf8") })
    child.on("error", error => { clearTimeout(timer); reject(error) })
    child.on("close", code => { clearTimeout(timer); resolve({ code, out: out.trim(), err: err.trim() }) })
  })
}

/**
 * 只读：当前用户与本机的「个人」「中间证书颁发机构」四个证书存储里的全部证书指纹。
 * 平台签发接入证书时私钥只在内存里，运行前后这四份清单必须完全一致。
 */
function certStoreSnapshot() {
  return new Promise((resolve, reject) => {
    const script = [
      "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
      "$paths = @('Cert:\\CurrentUser\\My', 'Cert:\\CurrentUser\\CA', 'Cert:\\LocalMachine\\My', 'Cert:\\LocalMachine\\CA')",
      "$result = @{}",
      "foreach ($p in $paths) { $result[$p] = @(Get-ChildItem $p -ErrorAction SilentlyContinue | ForEach-Object { $_.Thumbprint } | Sort-Object) }",
      "[Console]::Out.Write(($result | ConvertTo-Json -Compress))",
    ].join("\n")
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    const timer = setTimeout(() => { child.kill(); reject(new Error("读取证书存储清单超时")) }, 60_000)
    child.stdout.on("data", chunk => { out += chunk.toString("utf8") })
    child.stderr.on("data", chunk => { err += chunk.toString("utf8") })
    child.on("error", error => { clearTimeout(timer); reject(error) })
    child.on("close", code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`读取证书存储清单失败：${err.trim().slice(0, 200)}`))
      resolve(JSON.parse(out.slice(out.indexOf("{"))))
    })
  })
}

// ----- 平台侧 -----------------------------------------------------------------

const view = () => listener.service.nodeViews(registry.workspace.read().hosts)[HOST_ID]
const info = () => listener.service.info()

/** 平台换包后是否立刻读到新包：version / sha256 / size 三者都要对上，并复核 releaseBytes 的哈希。 */
async function waitForRelease(pkg, label) {
  return waitFor(label, () => {
    const release = info().release
    return release !== null && release.version === pkg.version && release.sha256 === pkg.sha256 && release.size === pkg.size
  }, 30_000, () => `，当前 info().release=${JSON.stringify(info().release)}`)
}

/** 把 A / B / bad 的两个文件拷进脚本控制的发布目录：先程序后说明，避免平台读到「新说明 + 旧程序」。 */
function publish(pkg) {
  copyFileSync(path.join(pkg.dir, EXE_NAME), path.join(publishDir, EXE_NAME))
  copyFileSync(path.join(pkg.dir, "release.json"), path.join(publishDir, "release.json"))
}

async function waitForState(state, label, timeout = 30_000, home = homeA) {
  return waitFor(label, () => view()?.state === state, timeout, () => {
    return `\nDaemon 日志末尾：\n${tailLog(path.join(home, "logs", "daemon.log"))}\n同一账号的正式 Daemon 若在运行，隔离实例会因单实例锁退出，请先停掉它或换一个账号再试`
  })
}

/** 安装旧版 A 到指定临时数据目录：真实 install 参数、--no-autostart；随后等它上线并核对版本。 */
async function installOld(home, label) {
  mkdirSync(home, { recursive: true })
  copyFileSync(path.join(OLD.dir, EXE_NAME), path.join(home, EXE_NAME))
  // pin 完全由平台给出（daemon-service 的 createPairing → 监听侧的 tls.fingerprint），脚本不自己算指纹；
  // 它的语义是平台公钥指纹 = sha256(SubjectPublicKeyInfo DER)，小写十六进制，所以这里只核对形态。
  const pairing = listener.service.createPairing(1, { hostId: HOST_ID })
  const result = await daemon(home, ["install", "--server", pairing.serverUrl, "--pair", pairing.pairingCode,
    ...(pairing.pin ? ["--pin", pairing.pin] : []), "--no-autostart"])
  console.log(`[${clock()}] ${label} install 退出码 ${result.code}：${result.out.split("\n").at(-1)}`)
  assert.equal(result.code, 0, `${label} 安装失败：${result.err}`)
  if (secure) assert.match(pairing.pin, /^[0-9a-f]{64}$/, "TLS 形态应带平台公钥指纹")
  else assert.equal(pairing.pin, null, "明文回环不应带平台公钥指纹")
  await waitForState("online", `等待 ${label} 上线`, 30_000, home)
  const node = view()
  assert.equal(node.daemonVersion, OLD.version, `${label} 上线版本不是旧版 ${OLD.version}`)
  console.log(`[${clock()}] ${label} 已上线：${node.computerName} · ${node.os} · 版本 ${node.daemonVersion}${secure ? " · TLS" : " · 明文回环"}`)
}

/** 平台把 upgrade 结果记成某个终态；顺带记录 update.state 的迁移时间（applying 即 Daemon 已替换文件）。 */
async function waitUpgrade(label, predicate, timeout) {
  const deadline = Date.now() + timeout
  let seen = null
  let applyingAt = null
  let lastState = null
  while (Date.now() < deadline) {
    const node = view()
    const update = node?.update ?? null
    const state = update?.state ?? null
    if (state !== null && state !== lastState) {
      lastState = state
      if (state === "applying") applyingAt = Date.now()
      console.log(`[${clock()}] 平台 update.state=${state}${update.reason ? ` reason=${update.reason}` : ""}`)
    }
    if (node?.upgrade && predicate(node.upgrade)) return { outcome: node.upgrade, applyingAt, at: Date.now() }
    seen = node?.upgrade ?? null
    await sleep(250)
  }
  throw new Error(`${label}超时（${Math.round(timeout / 1000)}s）。最后 upgrade=${JSON.stringify(seen)} update=${JSON.stringify(view()?.update)}`)
}

async function waitLogLine(home, needle, label, timeout) {
  const file = path.join(home, "logs", "daemon.log")
  return waitFor(label, () => {
    const text = existsSync(file) ? readFileSync(file, "utf8") : ""
    const line = text.split(/\r?\n/).find(item => item.includes(needle))
    return line === undefined ? null : { at: Date.now(), line }
  }, timeout, () => `\nDaemon 日志末尾：\n${tailLog(file)}`)
}

/** 升级成功后旧进程会自己退出：按 PID 确认它真的没了，并确认临时目录里只剩新拉起的那一个。 */
async function waitSwap(home, beforePids, notBefore, label, timeout = 90_000) {
  return waitFor(label, async () => {
    const rows = await listProcesses()
    const oldAlive = rows.filter(row => beforePids.has(row.ProcessId))
    const mine = daemonRows(home, rows)
    if (oldAlive.length === 0 && mine.length === 1 && !beforePids.has(mine[0].ProcessId) && createdMs(mine[0]) >= notBefore - 2000) return mine[0]
    return null
  }, timeout, () => "（旧进程未退出或新进程未出现）")
}

/** 回滚后应当只剩原来那一个进程，PID 不变。 */
async function waitSameProcess(home, beforePids, label, timeout = 90_000) {
  return waitFor(label, async () => {
    const rows = await listProcesses()
    const mine = daemonRows(home, rows)
    if (mine.length === 1 && beforePids.has(mine[0].ProcessId)) return mine[0]
    return null
  }, timeout, () => "（回滚后进程数或 PID 与升级前不一致）")
}

async function waitNoDaemon(home, label, timeout = 30_000) {
  return waitFor(label, async () => daemonRows(home, await listProcesses()).length === 0, timeout)
}

/** 轮询等文件消失：返回消失的时刻，到截止时刻仍在则返回 null。 */
async function waitFileGone(file, deadline) {
  while (Date.now() < deadline) {
    if (!existsSync(file)) return Date.now()
    await sleep(500)
  }
  return existsSync(file) ? null : Date.now()
}

/** 目录里残留的升级暂存文件（.old / .new）：升级成功的旧进程会尝试删掉，回滚流程也会清理。 */
function stagingFiles(home) {
  return readdirSync(home).filter(name => /\.(old|new)$/i.test(name))
}

/** 等一会儿仍不消失就如实返回（Windows 上运行中的映像文件无法删除，属于产品清理时机问题，由调用方记录）。 */
async function stagingGoneOrLeftover(home, timeout = 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (stagingFiles(home).length === 0) return []
    await sleep(500)
  }
  return stagingFiles(home)
}

function assertInstalled(home, pkg, label) {
  const file = path.join(home, EXE_NAME)
  assert.ok(existsSync(file), `${label}：已安装的 ${EXE_NAME} 不存在`)
  assert.equal(sha256File(file), pkg.sha256, `${label}：已安装文件的 SHA-256 不是 ${pkg.version}`)
  console.log(`[${clock()}] ${label}：${file} 的 SHA-256 与 ${pkg.version} 一致`)
}

function printLogHits(home, needles) {
  const file = path.join(home, "logs", "daemon.log")
  const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : []
  for (const needle of needles) {
    for (const line of lines.filter(item => item.includes(needle))) console.log(`  Daemon 日志｜${line}`)
  }
}

// ----- 升级后的助手链路 ---------------------------------------------------------

const a = "a00000001", b = "b00000002"
const dm = person => `dm_${person}`

/**
 * 经当前在线的 Daemon 真实跑一轮 ACP：沿用 acp-session-smoke.mjs 的最小拼装
 * （buildAgent / AgentService / handleSession），向助手要一个固定回答，证明升级/回滚后助手链路仍可用。
 */
async function runAcpSession(label, token) {
  const store = new AgentSessionStore(path.join(baseDir, `state-${label}.json`), undefined, path.join(baseDir, `sessions-${label}.db`))
  const client = buildAgent({ baseDir, config: loader.current, accessPolicy, acpRegistry: registry, store })
  const agent = new AgentService(client, 180)
  const router = new SessionRouter(store)
  const deps = {
    live: (key, fallback) => loader.get(key, fallback), agent, router, store,
    templates: new JsonTemplates(path.join(REPO_ROOT, "templates")),
    messenger: new Messenger(new OutboxTransport(), { accessPolicy }),
  }
  try {
    // 先走一条不依赖模型的会话命令，确认注册表与策略仍然可读。
    const reply = handleSession(deps, { question: "/新话题", chatKey: dm(a), sender: a })
    assert.ok(typeof reply.answer === "string" && reply.answer.includes("t1"), `${label}：/新话题 响应异常`)
    const convKey = dm(a)
    const started = Date.now()
    const result = await agent.askResult(`Reply with exactly this word and nothing else: ${token}`, router.key(convKey, "chat"), {
      requesterId: a,
      source: { convKey, tier: "public", stillAllowed: client.captureRoute(a) },
      timeoutSec: 180,
    })
    assert.ok(result.ok && result.accepted && result.sessionId, `${label}：请求失败 ${result.error ?? "unknown"}`)
    assert.equal(result.meta.stopReason, "end_turn", `${label}：stopReason 异常 ${result.meta.stopReason}`)
    assert.ok(result.text.toUpperCase().includes(token), `${label}：回复里没有固定标记 ${token}，实际 ${JSON.stringify(result.text.slice(0, 120))}`)
    console.log(`[${clock()}] ${label} ACP 会话 OK（${Date.now() - started} ms，模型 ${result.meta.model ?? "-"}，回复 ${JSON.stringify(result.text.trim().slice(0, 60))}）`)
  } finally {
    client.close()
    store.close()
  }
}

// ----- 主流程 -----------------------------------------------------------------

try {
  console.log(`旧版 A ${OLD.version} ${OLD.sha256.slice(0, 12)}（${OLD.size} 字节）`)
  console.log(`新版 B ${NEW.version} ${NEW.sha256.slice(0, 12)}（${NEW.size} 字节）`)
  if (BAD !== null) console.log(`坏包   ${BAD.version} ${BAD.sha256.slice(0, 12)}（${BAD.size} 字节）`)
  if (CRASH !== null) console.log(`崩溃包 ${CRASH.version} ${CRASH.sha256.slice(0, 12)}（${CRASH.size} 字节）`)
  console.log(`隔离目录：${baseDir}`)
  console.log(`助手预设：${options.preset}${options.model === null ? "（默认模型）" : ` / ${options.model}`}，工作目录 ${workDir}`)

  // 控制管道兼作单实例锁：本机已有 Daemon 在跑时隔离实例不可能启动，先给出明确提示。
  const running = (await listProcesses()).filter(row => /^smbot-daemon(-run)?\.exe$/i.test(String(row.Name ?? "")))
  assert.deepEqual(running.map(row => `${row.Name}(${row.ProcessId})`), [], "本机已有 Daemon 在运行：控制管道是单实例锁，请先停止它再跑隔离验收")

  mkdirSync(publishDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  publish(OLD)

  loader = new ConfigLoader(baseDir)
  registry = loader.acpRegistry
  // 生产装配由 http/server.ts 按真实后台账号接线；隔离脚本没有账号库，按 ownerId=1 是管理员接线。
  registry.isAdminOwner = ownerId => ownerId === 1
  mkdirSync(loader.configDir())
  const workspace = parseWorkspace({
    version: 3,
    hosts: [{ id: HOST_ID, ownerId: 1, name: "隔离升级电脑", kind: "daemon", os: "windows" }],
    profiles: [{
      id: "assistant", ownerId: 1, name: "隔离助手", preset: options.preset, hostId: HOST_ID, cwd: workDir,
      ...(options.model === null ? {} : { model: options.model }),
    }],
  })
  atomicWriteJson(loader.acpRegistry.workspace.file, workspace)
  assert.equal(loader.acpRegistry.catalog().status, "ready")
  const save = policy => {
    const result = loader.writeAccessPolicy(policy, accessPolicyRevision(loader.readFileConfig(true)), new Set())
    assert.ok(result.ok, "合成策略保存失败")
    return result.policy
  }
  const first = save({ ...emptyAccessPolicy(), people: { [a]: "guest", [b]: "guest" } })
  const role = newAccessRole("验收成员")
  role.agentId = "assistant"
  role.capabilities.agent = true
  const policy = save({ ...first, roles: { ...first.roles, member: role }, people: { [a]: "member", [b]: "member" } })
  accessPolicy = () => loader.accessPolicy()

  // 接入监听：真实注册表 + 真实凭据存储（主密钥与节点令牌经 DPAPI 保护，全部落在临时目录）。
  const port = await freePort()
  const publicUrl = `${secure ? "wss" : "ws"}://127.0.0.1:${port}`
  certStoreBefore = secure ? await certStoreSnapshot() : null
  listener = await startDaemonListener({
    listen: { host: "127.0.0.1", port, publicUrl, secure, releaseDir: publishDir },
    registry, secrets: new AcpSecretStore(loader.configDir()), downloadOrigin: "http://127.0.0.1:3111",
  })
  assert.equal(info().enabled, true)
  assert.ok(info().release !== null, "平台读不到初始安装包 A")
  assert.equal(info().release.version, OLD.version)
  if (secure) {
    const after = await certStoreSnapshot()
    assert.deepEqual(after, certStoreBefore, "平台签发接入证书前后证书存储必须完全一致（私钥只在内存里）")
    const total = Object.values(certStoreBefore).reduce((sum, list) => sum + list.length, 0)
    console.log(`[${clock()}] TLS：四个证书存储前后一致（共 ${total} 张证书）`)
  }
  console.log(`[${clock()}] 接入监听 ${publicUrl}；发布目录 ${publishDir}（初始 ${info().release.version}）`)

  // ---------------- 场景 1：升级成功 ----------------
  console.log("\n== 场景 1：升级成功 ==")
  await installOld(homeA, "A@1")
  const beforeA = new Set(daemonRows(homeA, await listProcesses()).map(row => row.ProcessId))
  assert.equal(beforeA.size, 1, "安装后应当只有一个 Daemon 进程")

  publish(NEW)
  await waitForRelease(NEW, "等待平台读到新版 B")
  assert.equal(info().release.version, NEW.version)
  const released = listener.service.releaseBytes()
  assert.ok(released !== null && createHash("sha256").update(released).digest("hex") === NEW.sha256, "平台缓存的安装包字节不是新版 B")
  console.log(`[${clock()}] 发布目录换包：info().release.version ${OLD.version} → ${NEW.version}；releaseBytes 的 SHA-256 与 B 一致（未重启监听）`)

  const upgradeStarted = Date.now()
  listener.service.upgrade(HOST_ID)
  console.log(`[${clock()}] 调用平台升级入口 hostId=${HOST_ID} → ${NEW.version}`)
  const upgraded = await waitUpgrade("等待升级成功", outcome => outcome.state === "succeeded" && outcome.version === NEW.version, 300_000)
  console.log(`[${clock()}] 平台 upgrade 结果：${JSON.stringify(upgraded.outcome)}`)
  if (upgraded.applyingAt !== null) console.log(`  update.applied → 新连接确认成功用时 ${Math.round((upgraded.at - upgraded.applyingAt) / 1000)}s`)

  const onlineAfter = view()
  assert.equal(onlineAfter.state, "online", "升级后节点必须在线")
  assert.equal(onlineAfter.daemonVersion, NEW.version, "升级后节点视图里的版本不是新版")
  assert.equal(onlineAfter.upgrade.state, "succeeded")
  assert.equal(onlineAfter.upgrade.reason, null, "成功的升级不应带 reason")
  assertInstalled(homeA, NEW, "升级成功")

  // 新语义：旧进程收到 REPLACED 后要留观满 30s 健康窗口才退休（update.ts 的 handleReplaced）。
  const windowStart = upgraded.at
  await sleep(28_000)
  const aliveAt28 = await alivePids(beforeA)
  check("场景 1 健康窗口（28s）", aliveAt28.length === 1,
    `新版本连上 28s 时旧进程仍在（PID ${[...beforeA].join("、")}）`,
    "旧进程没有留观满健康窗口：28s 检查时已不在",
    `安装时 PID：${[...beforeA].join("、")}；28s 检查时仍存活：${aliveAt28.join("、") || "无"}`)
  const stagingAt28 = stagingFiles(homeA)
  console.log(`[${clock()}] 健康窗口内暂存文件：${stagingAt28.length ? stagingAt28.join("、") : "无"}（窗口结束时旧进程应删除备份）`)
  const swapped = await waitSwap(homeA, beforeA, upgradeStarted, "等待健康窗口结束、旧进程退出", 45_000)
  const swapAt = Date.now()
  const exitDelay = swapAt - windowStart
  check("场景 1 旧进程退出时机", exitDelay >= 28_000 && exitDelay <= 45_000,
    `新版本连接确认后 ${Math.round(exitDelay / 1000)}s 退出（健康窗口 ${HEALTH_CONFIRM_MS / 1000}s）`,
    `退出时机偏离健康窗口：${exitDelay}ms`)
  console.log(`[${clock()}] 进程核对：旧进程已退出；只剩 ${swapped.Name}(${swapped.ProcessId})，创建于 ${new Date(createdMs(swapped)).toISOString()}`)
  assert.equal(swapped.Name.toLowerCase(), GUI_EXE_NAME, "升级拉起的新进程应当是 GUI 副本")
  printLogHits(homeA, ["已切换到新版本", "新版本已接管连接", "升级完成", "已回滚"])
  const logA = readFileSync(path.join(homeA, "logs", "daemon.log"), "utf8")
  assert.ok(logA.includes("已切换到新版本"), "Daemon 日志缺少「已切换到新版本」")
  assert.ok(!logA.includes("已回滚"), "升级成功的日志里不应出现「已回滚」")
  check("场景 1 日志", logA.includes(`升级完成 version=${NEW.version}`), `日志里有「升级完成 version=${NEW.version}」`,
    `日志里没有「升级完成 version=${NEW.version}」`)
  // 验收要求「没有残留的 .old / .new」。旧进程退休时只保证删掉控制台 exe 的备份：
  // 运行 exe 的备份就是它自己正在执行的映像，Windows 不允许删除，只能由接手的新进程在
  // 「第一条 welcome + RESIDUE_CLEANUP_MS」之后清理，因此这里从平台记 succeeded 起最多等 110s，
  // 期间允许 smbot-daemon-run.exe.old 短暂存在，超时才判失败。
  const exeBackupA = path.join(homeA, `${EXE_NAME}.old`)
  const runBackupA = path.join(homeA, `${GUI_EXE_NAME}.old`)
  check("场景 1 控制台 exe 备份清理", !existsSync(exeBackupA),
    `${EXE_NAME}.old 已随旧进程退出被删除`,
    `旧进程退出后仍残留 ${EXE_NAME}.old`)
  const runBackupGoneAt = await waitFileGone(runBackupA, upgraded.at + RESIDUE_CLEANUP_WAIT_MS)
  const runBackupDelay = runBackupGoneAt === null ? null : Math.round((runBackupGoneAt - upgraded.at) / 1000)
  check("场景 1 运行 exe 备份清理", runBackupDelay !== null,
    `${GUI_EXE_NAME}.old 已由接手的新进程清理（平台记 succeeded 后 ${runBackupDelay}s，清理延迟 ${RESIDUE_CLEANUP_MS / 1000}s）`,
    `新进程未清理运行 exe 的备份：平台记 succeeded 后 ${RESIDUE_CLEANUP_WAIT_MS / 1000}s 仍残留 ${GUI_EXE_NAME}.old`,
    `目录：${homeA}`)
  const leftoversA = await stagingGoneOrLeftover(homeA)
  check("场景 1 暂存文件清理", leftoversA.length === 0,
    `${homeA} 下没有残留 .old / .new`,
    `旧进程退出后仍残留：${leftoversA.join("、")}\n` + leftoversA.map(name => {
      try {
        const stat = statSync(path.join(homeA, name))
        return `  ${name}：${stat.size} 字节，修改时间 ${new Date(stat.mtimeMs).toISOString()}`
      } catch {
        return `  ${name}：（读取属性失败）`
      }
    }).join("\n"))
  await runAcpSession("upgrade", "UPGRADE_OK")

  const stopped = await daemon(homeA, ["stop"], 30_000)
  console.log(`[${clock()}] 停止场景 1 的 Daemon：退出码 ${stopped.code} ${stopped.out.split("\n").at(-1)}`)
  await waitNoDaemon(homeA, "等待场景 1 的 Daemon 退出")

  // ---------------- 场景 2：坏包回滚 ----------------
  if (BAD !== null) {
    console.log("\n== 场景 2：坏包回滚 ==")
    await installOld(homeBad, "A@2")
    const beforeBad = new Set(daemonRows(homeBad, await listProcesses()).map(row => row.ProcessId))
    assert.equal(beforeBad.size, 1, "安装后应当只有一个 Daemon 进程")

    publish(BAD)
    await waitForRelease(BAD, "等待平台读到坏包")
    assert.equal(info().release.version, BAD.version)
    console.log(`[${clock()}] 发布目录换包：${NEW.version} → 坏包 ${BAD.version}；平台 info().release 已指向它`)

    const badStarted = Date.now()
    listener.service.upgrade(HOST_ID)
    console.log(`[${clock()}] 调用平台升级入口 hostId=${HOST_ID} → ${BAD.version}`)
    const rollbackSeen = waitLogLine(homeBad, "已回滚到旧版本", "等待 Daemon 回滚日志", 240_000)
    const failedSeen = waitUpgrade("等待平台把结果记为失败", outcome => outcome.state === "failed", 240_000)
    const [rollback, failed] = await Promise.all([rollbackSeen, failedSeen])
    console.log(`[${clock()}] 平台 upgrade 结果：${JSON.stringify(failed.outcome)}`)
    console.log(`[${clock()}] 首次观察到回滚日志：${rollback.line}`)
    if (failed.applyingAt !== null) {
      console.log(`  时间线：update.applied → 平台判失败 ${Math.round((failed.at - failed.applyingAt) / 1000)}s（平台等待 ${CONFIRM_TIMEOUT_MS / 1000}s）；update.applied → 回滚日志出现 ${Math.round((rollback.at - failed.applyingAt) / 1000)}s（Daemon 回滚窗口 ${ROLLBACK_TIMEOUT_MS / 1000}s）`)
    }

    assert.equal(failed.outcome.reason, "confirm_timeout", `坏包应按确认超时记为失败，实际 ${failed.outcome.reason}`)
    assert.equal(failed.outcome.version, BAD.version)
    const rollbackDelta = failed.applyingAt === null ? null : rollback.at - failed.applyingAt
    assert.ok(rollbackDelta === null || (rollbackDelta >= 105_000 && rollbackDelta <= 145_000), `回滚时间点偏离 120s 窗口：${rollbackDelta}`)
    const failedDelta = failed.applyingAt === null ? null : failed.at - failed.applyingAt
    assert.ok(failedDelta === null || (failedDelta >= 140_000 && failedDelta <= 175_000), `平台判失败的时间点偏离 150s：${failedDelta}`)

    const onlineBack = view()
    assert.equal(onlineBack.state, "online", "回滚后节点必须仍在线")
    assert.equal(onlineBack.daemonVersion, OLD.version, "回滚后版本应回到旧版")
    assertInstalled(homeBad, OLD, "回滚后")
    const leftoversBad = await stagingGoneOrLeftover(homeBad)
    if (leftoversBad.length) noteFinding("场景 2 回滚后的暂存文件", `回滚完成后仍残留 .old/.new：${leftoversBad.join("、")}`, `目录：${homeBad}`)
    else console.log(`[${clock()}] 暂存文件核对：${homeBad} 下没有残留 .old / .new`)
    const sameProc = await waitSameProcess(homeBad, beforeBad, "等待回滚后只剩原进程")
    console.log(`[${clock()}] 进程核对：仍是安装时那个 ${sameProc.Name}(${sameProc.ProcessId})，PID 与升级前一致`)
    printLogHits(homeBad, ["没有收到新版本的健康信号", "已回滚到旧版本", "已切换到新版本"])
    const logBad = readFileSync(path.join(homeBad, "logs", "daemon.log"), "utf8")
    assert.ok(logBad.includes("已回滚到旧版本"), "Daemon 日志缺少「已回滚到旧版本」")
    assert.ok(logBad.includes("没有收到新版本的健康信号"), "Daemon 日志缺少回滚触发原因")
    await runAcpSession("rollback", "ROLLBACK_OK")

    const badStopped = await daemon(homeBad, ["stop"], 30_000)
    console.log(`[${clock()}] 停止场景 2 的 Daemon：退出码 ${badStopped.code} ${badStopped.out.split("\n").at(-1)}`)
    await waitNoDaemon(homeBad, "等待场景 2 的 Daemon 退出")
    badOutcome = failed.outcome
  }

  // ---------------- 场景 3：新版本连上后崩溃 → 旧进程回滚 ----------------
  if (CRASH !== null) {
    console.log("\n== 场景 3：新版本连上后崩溃 → 旧进程回滚 ==")
    await installOld(homeCrash, "A@3")
    const beforeCrash = new Set(daemonRows(homeCrash, await listProcesses()).map(row => row.ProcessId))
    assert.equal(beforeCrash.size, 1, "安装后应当只有一个 Daemon 进程")

    publish(CRASH)
    await waitForRelease(CRASH, "等待平台读到崩溃包 C")
    console.log(`[${clock()}] 发布目录换包：→ ${CRASH.version}；平台 info().release 已指向它`)

    const crashStarted = Date.now()
    listener.service.upgrade(HOST_ID)
    console.log(`[${clock()}] 调用平台升级入口 hostId=${HOST_ID} → ${CRASH.version}`)
    // C 连上平台，平台先按新连接把这次升级记成成功；3 秒后 C 自己退出。
    const firstSucceeded = await waitUpgrade("等待平台先记为成功", outcome => outcome.state === "succeeded" && outcome.version === CRASH.version, 60_000)
    console.log(`[${clock()}] 平台先记：${JSON.stringify(firstSucceeded.outcome)}（C 已连上平台）`)
    const crashRows = daemonRows(homeCrash, await listProcesses()).filter(row => !beforeCrash.has(row.ProcessId))
    console.log(`[${clock()}] C 的进程：${crashRows.map(row => `${row.Name}(${row.ProcessId})`).join("、") || "（没抓到，可能已退出）"}`)

    const rolledBack = await waitUpgrade("等待平台改为失败（rolled_back）", outcome => outcome.state === "failed" && outcome.version === CRASH.version, 120_000)
    console.log(`[${clock()}] 平台最终结果：${JSON.stringify(rolledBack.outcome)}`)
    console.log(`  时间线：平台先记成功 → 改为失败 ${Math.round((rolledBack.at - firstSucceeded.at) / 1000)}s（健康窗口 ${HEALTH_CONFIRM_MS / 1000}s，C 连上 3s 后退出；升级起 ${Math.round((rolledBack.at - crashStarted) / 1000)}s）`)

    assert.equal(rolledBack.outcome.reason, "rolled_back", `新版本连上后崩溃应记为 rolled_back，实际 ${rolledBack.outcome.reason}`)
    const onlineCrash = view()
    assert.equal(onlineCrash.state, "online", "回滚后节点必须仍在线")
    assert.equal(onlineCrash.daemonVersion, OLD.version, "回滚后版本应回到旧版")
    assertInstalled(homeCrash, OLD, "回滚后")
    const leftoversCrash = await stagingGoneOrLeftover(homeCrash)
    check("场景 3 暂存文件清理", leftoversCrash.length === 0, `${homeCrash} 下没有残留 .old / .new`,
      `回滚完成后仍残留：${leftoversCrash.join("、")}`, `目录：${homeCrash}`)
    const sameCrash = await waitSameProcess(homeCrash, beforeCrash, "等待回滚后只剩原进程")
    console.log(`[${clock()}] 进程核对：仍是安装时那个 ${sameCrash.Name}(${sameCrash.ProcessId})，PID 与升级前一致`)
    const crashPids = crashRows.map(row => row.ProcessId)
    const aliveCrash = await alivePids(crashPids)
    check("场景 3 C 已退出", aliveCrash.length === 0, `崩溃包的新进程已不在（抓到的 PID ${crashPids.join("、") || "无"}）`,
      `崩溃包的新进程仍存活：${aliveCrash.join("、")}`, `抓到的进程：${JSON.stringify(crashRows.map(row => ({ pid: row.ProcessId, name: row.Name })))}`)
    printLogHits(homeCrash, ["新版本进程已退出", "已回滚到旧版本", "新版本没有正常运行", "已切换到新版本"])
    const logCrash = readFileSync(path.join(homeCrash, "logs", "daemon.log"), "utf8")
    check("场景 3 回滚日志", logCrash.includes("新版本进程已退出，开始回滚"), "日志里有「新版本进程已退出，开始回滚」",
      "日志里缺少「新版本进程已退出，开始回滚」")
    check("场景 3 回滚日志", logCrash.includes("已回滚到旧版本 reason=replacement_exited"), "日志里有「已回滚到旧版本 reason=replacement_exited」",
      "日志里缺少「已回滚到旧版本 reason=replacement_exited」")
    await runAcpSession("crash-rollback", "CRASH_ROLLBACK_OK")

    const crashStopped = await daemon(homeCrash, ["stop"], 30_000)
    console.log(`[${clock()}] 停止场景 3 的 Daemon：退出码 ${crashStopped.code} ${crashStopped.out.split("\n").at(-1)}`)
    await waitNoDaemon(homeCrash, "等待场景 3 的 Daemon 退出")
    crashOutcome = rolledBack.outcome
  }

  // ---------------- 总结 ----------------
  const parts = [`升级成功（${OLD.version} → ${NEW.version}，用时 ${Math.round((upgraded.at - upgradeStarted) / 1000)}s）`]
  if (badOutcome !== null) parts.push(`坏包回滚（${BAD.version} → ${OLD.version}，平台判 ${badOutcome.reason}）`)
  if (crashOutcome !== null) parts.push(`连上后崩溃回滚（${CRASH.version} → ${OLD.version}，平台判 ${crashOutcome.reason}）`)
  if (findings.length === 0) {
    console.log(`\nPASS：${parts.join("；")}`)
  } else {
    console.error(`\nFAIL：${parts.join("；")}；但有 ${findings.length} 项验收要求未满足（见上方「疑似产品问题」）`)
    process.exitCode = 1
  }
} catch (error) {
  failure = error
  throw error
} finally {
  // 清理顺序：先停本次的 Daemon（结束它的 Agent 子进程树），再关监听，最后删临时目录。
  for (const home of [homeBad, homeCrash, homeA]) {
    if (existsSync(path.join(home, "config.json"))) await daemon(home, ["stop"], 15_000).catch(() => undefined)
  }
  await sleep(500)
  try {
    const rows = await listProcesses()
    const leftovers = rows.filter(row => underHome(baseDir, row.ExecutablePath))
    if (leftovers.length) {
      // 只结束可执行路径确实在本次临时目录下的进程，绝不按映像名误杀别人的进程。
      console.error(`清理：结束本次运行残留的进程 ${leftovers.map(row => `${row.Name}(${row.ProcessId})`).join("、")}`)
      await new Promise(resolve => {
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          `Stop-Process -Id ${leftovers.map(row => row.ProcessId).join(",")} -Force -ErrorAction SilentlyContinue`],
        { windowsHide: true, shell: false, stdio: "ignore" })
        child.on("close", resolve)
        child.on("error", resolve)
      })
      await sleep(500)
    }
  } catch { /* 清理尽力而为，不掩盖原始错误 */ }
  await listener?.close().catch(() => undefined)
  let certError = null
  if (secure) {
    try {
      const certStoreAfter = await certStoreSnapshot()
      const total = Object.values(certStoreAfter).reduce((sum, list) => sum + list.length, 0)
      assert.deepEqual(certStoreAfter, certStoreBefore, "运行前后证书存储必须完全一致")
      console.log(`[${clock()}] TLS：运行结束时四个证书存储仍与开始一致（共 ${total} 张证书）`)
    } catch (error) {
      certError = error
    }
  }
  rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  if (certError !== null) {
    if (failure === null) throw certError
    console.error(`证书存储核对失败（已有原始失败）：${certError.message}`)
  }
}
