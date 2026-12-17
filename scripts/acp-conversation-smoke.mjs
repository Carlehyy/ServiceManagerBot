/**
 * 真机端到端「持续对话」验收：WeLink 侧私聊消息 → 机器人编排 → AgentService → Daemon → Agent，
 * 两名用户交错多轮对话，验证整条链路持续可用、上下文连续、互不串线，并能从断线中自愈。
 * 只在已获授权的隔离环境中使用，见 docs/architecture/local-acp.md。
 *
 * 用法（先 npm run build 与 npm run build:daemon）：
 *   node scripts/acp-conversation-smoke.mjs --isolated <zcode|codeagent|deepseek> <Windows 绝对工作目录> [--tls] [--quick]
 *        [--no-intent-router] [--turns N] [--gap-seconds S] [--long-gap-seconds S] [--model <模型ID>] [--turn-timeout-seconds S]
 *
 * 默认（正式验收形态）按生产默认配置跑，面向「持续」：每人 10 轮、相邻两轮空闲 90 秒、第 5 轮后额外空闲 5 分钟，
 * 其中固定空闲 17 分钟，加上 20 轮各自的模型响应时间，总时长约 30 分钟（模型响应慢时更长）。生产默认开启意图分类
 * （enable_intent_router）：每一轮问答先经一次「一次性」ACP 调用把消息分类
 * （在目标机上另起一个短命的 Agent 进程），再由会话槽位里的会话作答——这条真实路径默认就在验收范围内，
 * 脚本逐轮核对分类调用确实经过 Daemon、且用完即关。
 *   --quick             每人 3 轮、空闲 3 秒、长空闲 10 秒，几分钟内跑完（调通脚本用）。
 *   --no-intent-router  关闭意图分类，只剩会话槽位里的会话：用于「每轮恰好一次 prompt、始终同一条连接」的严格计数口径。
 *   --tls               平台在临时配置目录里生成接入证书（全由 Node 签发，私钥按主密钥方式保护、不写证书存储），
 *                       Daemon 按安装命令带 --pin（平台公钥指纹）安装；不带 --tls 为明文回环，仅供快速自测。
 *   --model             指定 Agent 模型 ID；缺省用预设的默认模型。
 *   --turns / --gap-seconds / --long-gap-seconds 覆盖默认节奏（轮数、轮间空闲、长空闲）。
 *   --turn-timeout-seconds 覆盖脚本对一整轮的兜底等待（默认 780 秒 = 平台分类超时 120 秒 + 回答超时 600 秒 + 余量；
 *                       调小后脚本可能先于平台超时）。平台侧超时固定按现网取值：answer_timeout_sec=600、router_timeout_sec=120。
 *
 * 链路与隔离保证：
 * - 用户消息真实走机器人消息链路：合成两名用户（A、B）各自的私聊文本消息交给 Orchestrator.receive(...)，
 *   经分类、授权、路由、会话槽位到真实 AgentService，再由 registry.daemon.open(...) 开 Daemon 流拉起 Agent；
 *   回复从出站 OutboxTransport 的帧里取出（私聊直发 sendText，目标就是该工号）。全程不出网关。
 * - 平台侧的接入监听、配置目录、会话库、Agent 与 Daemon 数据目录全部落在 os.tmpdir()/smbot-conv-smoke-* 下，
 *   只监听 127.0.0.1 的空闲端口；不读写仓库 eabot_config/ 与现网 data/，不连网关。安装包目录只读引用
 *   apps/smbot-daemon/release（运行的是 smbot-daemon.exe 的一份临时拷贝）。
 * - Daemon 走真实 install 配对：SMBOT_DAEMON_HOME 重定向到临时目录，安装时带 --no-autostart，
 *   全程不调用 autostart / uninstall：不写登录自启动项，也不碰本机已安装的正式 Daemon。
 * - Daemon 的安装地址与平台 publicUrl 都指向脚本内起的本地 TCP 盲转发代理（只转发字节解，不终结 TLS），
 *   断线扰动时销毁代理上的全部连接——Daemon 看到的是 TCP 断开而不是平台关闭码。
 * - 同一 Windows 账号已有正式 Daemon 在运行时，隔离实例会因单实例锁直接退出；脚本会给出提示，不影响正式实例。
 * - 结束时 daemon stop、关闭机器人与监听、结束临时目录下的残留进程并删除临时目录。
 */
import assert from "node:assert/strict"
import { createHash, randomInt, X509Certificate } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { emptyAccessPolicy, newAccessRole } from "../dist/smbot/acl/access-policy.js"
import { acpPreset } from "../dist/smbot/agent/acp/launch.js"
import { parseWorkspace } from "../dist/smbot/agent/acp/workspace.js"
import { startDaemonListener } from "../dist/smbot/agent/acp/daemon-listener.js"
import { AcpSecretStore } from "../dist/smbot/agent/acp/secrets.js"
import { assembleBot } from "../dist/smbot/bot/assemble.js"
import { OutboxTransport } from "../dist/smbot/chat/sender.js"
import { accessPolicyRevision, atomicWriteJson, ConfigLoader } from "../dist/smbot/config/loader.js"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const DAEMON_EXE = path.join(REPO_ROOT, "apps", "smbot-daemon", "release", "smbot-daemon.exe")
const RELEASE_DIR = path.dirname(DAEMON_EXE)
const HOST_ID = "conv-lab"
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const now = () => new Date().toISOString().slice(11, 23)

// ── 命令行 ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  if (argv[0] !== "--isolated" || !argv[1] || !argv[2]) usage()
  const preset = argv[1]
  const cwd = argv[2]
  if (acpPreset(preset) === null) usage(`未知预设：${preset}`)
  if (!/^[A-Za-z]:[\\/]/.test(cwd)) usage(`工作目录必须是 Windows 绝对路径：${cwd}`)
  const opts = {
    preset, cwd, secure: false, quick: false, noIntentRouter: false,
    turns: null, gap: null, longGap: null, model: null, turnTimeout: null,
  }
  const rest = argv.slice(3)
  const number = (flag, value) => {
    if (!/^\d+$/.test(value ?? "")) usage(`${flag} 需要非负整数`)
    return Number(value)
  }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (flag === "--tls") opts.secure = true
    else if (flag === "--quick") opts.quick = true
    else if (flag === "--no-intent-router") opts.noIntentRouter = true
    else if (flag === "--turns") opts.turns = number(flag, rest[++i])
    else if (flag === "--gap-seconds") opts.gap = number(flag, rest[++i])
    else if (flag === "--long-gap-seconds") opts.longGap = number(flag, rest[++i])
    else if (flag === "--turn-timeout-seconds") opts.turnTimeout = number(flag, rest[++i])
    else if (flag === "--model") {
      opts.model = rest[++i]
      if (!opts.model) usage("--model 需要模型 ID")
    } else usage(`未知参数：${flag}`)
  }
  return opts
}

function usage(problem) {
  if (problem) console.error(`参数错误：${problem}`)
  console.error("用法：node scripts/acp-conversation-smoke.mjs --isolated <zcode|codeagent|deepseek> <Windows 绝对工作目录> " +
    "[--tls] [--quick] [--no-intent-router] [--turns N] [--gap-seconds S] [--long-gap-seconds S] [--model <模型ID>] [--turn-timeout-seconds S]")
  process.exit(2)
}

const opts = parseArgs(process.argv.slice(2))
const secure = opts.secure
const quick = opts.quick
const turns = opts.turns ?? (quick ? 3 : 10)
if (turns < 3) usage("每人至少 3 轮（第 1 轮播种、断线恢复轮、至少再一轮）")
const gapSec = opts.gap ?? (quick ? 3 : 90)
const longGapSec = opts.longGap ?? (quick ? 10 : 300)
// 平台侧超时按现网取值，验收跑的才是「生产默认路径」：闲聊回答的超时就是 answer_timeout_sec（现网 600 秒，答疑类是它的两倍），
// 意图分类是 router_timeout_sec（现网 120 秒）。脚本对一整轮的兜底等待 = 分类 + 回答 + 余量，保证平台先超时、先回失败文案。
// （早先把 answer_timeout_sec 压成脚本上限的一半，模型响应偶发变慢时 90 秒就被平台判超时，比现网紧 6.7 倍，属于脚本失真。）
const ANSWER_TIMEOUT_SEC = 600
const ROUTER_TIMEOUT_SEC = 120
const turnTimeoutSec = opts.turnTimeout ?? (ANSWER_TIMEOUT_SEC + ROUTER_TIMEOUT_SEC + 60)
/** 平台在 Agent 超时或没给出回答时回的固定文案（features/context.ts、handlers.ts）。 */
const PLATFORM_TIMEOUT_REPLY = /处理超时|未能生成回答/
/** 长空闲插在第 5 轮之后；断线扰动插在第 7 轮之后（轮数不足时自动前移，恢复轮始终是最后一轮之后的那一轮）。 */
const longIdleAfter = Math.min(5, turns - 2)
const reconnectAfter = Math.min(7, turns - 1)
if (!existsSync(DAEMON_EXE)) usage(`未找到 Daemon 安装包：${DAEMON_EXE}（先执行 npm run build:daemon）`)
if (!existsSync(opts.cwd)) usage(`工作目录不存在：${opts.cwd}`)

const workspace = parseWorkspace({
  version: 3,
  hosts: [{ id: HOST_ID, ownerId: 1, name: "隔离 Daemon 电脑", kind: "daemon", os: "windows" }],
  // 托管助手必须显式绑定主机：parseWorkspace 会拒绝缺少 hostId 的 profile。
  profiles: [{ id: "assistant", ownerId: 1, name: "隔离助手", preset: opts.preset, hostId: HOST_ID, cwd: opts.cwd, ...(opts.model ? { model: opts.model } : {}) }],
})

/** 两个人各自的私聊账号（格式与旧冒烟一致，能通过 normalizePersonId 与访问策略校验）。 */
const USERS = [
  { tag: "A", id: "a00000001", name: "验收甲" },
  { tag: "B", id: "b00000002", name: "验收乙" },
]
for (const user of USERS) {
  user.words = new Set()
  // respawn：上一轮被平台判了超时（平台会随之结束会话），下一轮要在新会话里重新播种；reseeded：暗号是重新播种给的，
  // 回忆时问「最新的暗号」；justSeeded：下一轮回忆要点明「上一轮的词语」就是暗号里除数字之外的那个词。
  user.state = {
    codeword: null, expectWord: null, acp: null, recovered: null,
    respawn: false, reseeded: false, justSeeded: false,
  }
}

// ── 临时目录与清理 ────────────────────────────────────────────────────────────

const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-conv-smoke-"))
const daemonHome = path.join(baseDir, "daemon-home")
const daemonEnv = { ...process.env, SMBOT_DAEMON_HOME: daemonHome }
const records = []
const failures = []
let fatal = null
let bot, store, listener, daemonExe, registry, proxy
let longIdleOk = null
let reconnectMs = null
let reconnectMemory = null

function fail(message) {
  failures.push(message)
  console.error(`${now()} ✗ ${message}`)
  return false
}

/** 不计入失败的异常观察：打印出来，供人工判断。 */
function warn(message) {
  console.error(`${now()} ! ${message}`)
}

/** 临时目录在部分机器上取到 8.3 短名（如 H00914~1），realpath 会展开成长名：两种写法都要认。 */
function homeVariants() {
  const variants = new Set([daemonHome.toLowerCase()])
  try { variants.add(realpathSync.native(daemonHome).toLowerCase()) } catch { /* 目录可能已被删除 */ }
  return [...variants]
}
function underHome(value) {
  if (typeof value !== "string") return false
  const lower = value.toLowerCase()
  return homeVariants().some(root => lower.startsWith(root))
}

/** 监听 127.0.0.1:0 拿一个空闲端口后立即释放（现网端口已被占用，不会被分配到）。 */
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

/** 本地 TCP 盲转发：只搬字节，不解析、不终结 TLS。扰动时销毁全部连接，Daemon 看到的是 TCP 断开。 */
function startTcpProxy(target) {
  const sockets = new Set()
  const server = net.createServer(client => {
    const upstream = net.connect(target.port, target.host)
    sockets.add(client)
    sockets.add(upstream)
    const teardown = () => { client.destroy(); upstream.destroy() }
    client.once("error", teardown)
    upstream.once("error", teardown)
    client.once("close", () => { sockets.delete(client); upstream.destroy() })
    upstream.once("close", () => { sockets.delete(upstream); client.destroy() })
    client.pipe(upstream)
    upstream.pipe(client)
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve({
      port: server.address().port,
      count: () => sockets.size,
      destroyAll: () => { for (const socket of sockets) socket.destroy(); sockets.clear() },
      close: () => new Promise(done => { for (const socket of sockets) socket.destroy(); sockets.clear(); server.close(() => done()) }),
    }))
  })
}

/**
 * 必须异步执行：平台侧的接入监听就跑在同一个 Node 进程里，spawnSync 会阻塞事件循环，
 * Daemon 的 WebSocket 握手永远等不到响应（实测 install 反复 "Opening handshake has timed out" 直到超时）。
 */
function daemon(args, timeout = 90_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(daemonExe, args, { env: daemonEnv, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] })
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

const nodeState = () => listener.service.nodeViews(registry.workspace.read().hosts)[HOST_ID]?.state
function daemonLogTail(lines = 8) {
  const file = path.join(daemonHome, "logs", "daemon.log")
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").slice(-lines).join("\n") : "（没有日志文件）"
}
async function waitForState(state, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (nodeState() === state) return Date.now()
    await sleep(100)
  }
  throw new Error(`${label}超时。Daemon 日志末尾：\n${daemonLogTail()}\n同一账号的正式 Daemon 若在运行，隔离实例会因单实例锁退出，请先停掉它或换一个账号再试`)
}

/** 全部进程的 PID / 父 PID / 可执行路径；用于核对 Daemon 进程树在停止后是否清理干净。 */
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

/**
 * 只读：当前用户与本机的「个人」「中间证书颁发机构」四个证书存储里的全部证书指纹。
 * 平台在临时配置目录里生成自签证书（私钥按主密钥方式保护、不写证书存储），运行前后清单必须完全一致。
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

/**
 * 以临时目录里的 Daemon 程序为根的整棵进程树（Daemon 本体 + 它启动的 Agent 及其子进程）。
 * Windows 的 ParentProcessId 在父进程退出后不会清空，PID 被复用时会把他人（例如 explorer.exe
 * 早于 Daemon 创建）误算成后代；只接受创建时间不早于 Daemon 根进程的候选。
 */
async function daemonTree() {
  const rows = await listProcesses()
  const roots = rows.filter(row => underHome(row.ExecutablePath))
  if (!roots.length) return []
  const rootSince = Math.min(...roots.map(createdMs).filter(Boolean))
  const isChildOfRoot = row => !Number.isFinite(rootSince) || rootSince === 0 || createdMs(row) >= rootSince - 2000
  const children = new Map()
  for (const row of rows) children.set(row.ParentProcessId, [...(children.get(row.ParentProcessId) ?? []), row])
  const seen = new Set()
  const stack = roots.map(row => row.ProcessId)
  while (stack.length) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    for (const child of children.get(pid) ?? []) if (isChildOfRoot(child)) stack.push(child.ProcessId)
  }
  return rows.filter(row => seen.has(row.ProcessId))
}

/**
 * 单实例锁与控制管道按 Windows 用户名命名（见 apps/smbot-daemon/src/paths.ts）：同一账号只要还有一个 Daemon
 * 在跑，隔离实例的常驻进程就会因控制管道 EADDRINUSE 退出。这里只读列出正在运行的 Daemon 便于判断失败原因，
 * 绝不结束它们——其中可能是在用的正式实例。
 */
async function warnRunningDaemons() {
  try {
    const running = (await listProcesses()).filter(row => typeof row.Name === "string" && row.Name.toLowerCase().startsWith("smbot-daemon"))
    if (!running.length) return
    console.log(`注意：本机已有 ${running.length} 个 Daemon 进程在运行（单实例锁按 Windows 账号命名，隔离实例会因控制管道占用退出）：`)
    for (const row of running) console.log(`  ${row.Name}(${row.ProcessId}) ${row.ExecutablePath ?? "（路径不可读）"}`)
    console.log("  若其中有不属于正式安装、而是上一次自测残留的进程，请先结束它再重试。")
  } catch { /* 只读诊断，失败不影响主流程 */ }
}

// ── ACP 计数：在 registry.daemon.open 上做一层包装（连接创建点） ────────────────

const acpStats = { opens: 0, sessions: 0, prompts: 0, turnPrompts: 0, classifyPrompts: 0, connects: [], last: null }

/**
 * 意图分类提示词的开头（prompts/router.md 的首个非空行）。生产默认每一轮问答都先经它做一次「一次性」调用：
 * 会话槽位之外的调用，在目标机上另起一个短命的 Agent 进程，用完即关。
 * 用户这一轮的提问则套在 acp-qa / chitchat 模板里发给会话槽位上的会话。两类提示词都含用户原文，
 * 所以按模板开头区分，而不是按「含不含用户原文」。
 */
const ROUTER_HEAD = (() => {
  try {
    return readFileSync(path.join(REPO_ROOT, "prompts", "router.md"), "utf8").split(/\r?\n/).map(line => line.trim()).find(line => line !== "") ?? null
  } catch { return null }
})()
const isClassifyPrompt = text => ROUTER_HEAD !== null && typeof text === "string" && text.trimStart().startsWith(ROUTER_HEAD)

/**
 * registry.open(agent) 每次真正建立 ACP 连接都会调用 registry.daemon.open(agent, options)，
 * 返回的 AcpConnection 是同一份对象被会话槽复用。这里包装 open 记连接号，包装返回对象的
 * newSession（建会话）、prompt（每次提问，按用途计数）与 close（关闭时刻），用来证明
 * 「会话槽位上的持续对话始终复用同一条连接/同一个会话」，以及「意图分类用的一次性连接用完即关」。
 */
function instrumentDaemonChannel(channel) {
  const originalOpen = channel.open.bind(channel)
  channel.open = (agent, options) => {
    const connection = originalOpen(agent, options)
    if (!connection) return connection
    const id = ++acpStats.opens
    const record = { id, sessions: 0, prompts: 0, turnPrompts: 0, classifyPrompts: 0, openedAt: Date.now(), closedAt: null }
    acpStats.connects.push(record)
    const originalNewSession = connection.newSession.bind(connection)
    connection.newSession = (...args) => {
      record.sessions++
      acpStats.sessions++
      return originalNewSession(...args)
    }
    const originalPrompt = connection.prompt.bind(connection)
    connection.prompt = (sessionId, text, ...args) => {
      record.prompts++
      acpStats.prompts++
      if (isClassifyPrompt(text)) {
        record.classifyPrompts++
        acpStats.classifyPrompts++
      } else {
        record.turnPrompts++
        acpStats.turnPrompts++
        acpStats.last = { connId: id, sessionId: String(sessionId), at: Date.now() }
      }
      return originalPrompt(sessionId, text, ...args)
    }
    const originalClose = connection.close.bind(connection)
    connection.close = (...args) => {
      record.closedAt = Date.now()
      return originalClose(...args)
    }
    return connection
  }
}

// ── 对话材料：每次运行现场生成、互不相同的随机词 ──────────────────────────────

const WORD_POOL = [
  "苔痕", "雾凇", "铜绿", "枇杷", "琉璃", "鲸落", "沙鸥", "藻井", "柴扉", "檐角",
  "薄荷", "琥珀", "萤火", "荇菜", "菖蒲", "藤萝", "鲛绡", "螺钿", "珐琅", "楸木",
  "薜荔", "鹧鸪", "鸬鹚", "貔貅", "麒麟", "螭吻", "夔龙", "鸱吻", "甪端", "赑屃",
]
/** 词语「苔痕42」的词干是「苔痕」。模型复述时常常只写词干不带数字，答出词干同样证明它记得上一轮给过的词。 */
const wordStem = word => word.replace(/\d+$/, "")
/** 暗号「苔痕42-317」里带数字的那一段是「苔痕42」：要求回复里有它（连前面的随机数一起答对才算记得暗号）。 */
const codewordWord = codeword => codeword.split("-")[0]
/** 只为比对做的归一：去掉空白与引号、竖线一类的分隔符，各种横线统一成「-」。 */
const comparable = text => text.toLowerCase()
  .replace(/[\s"'“”‘’「」『』|｜、，,。.（）()]/g, "")
  .replace(/[-‐‑‒–—―]/g, "-")
/** 回复里出现了这个词语：完整词语（含数字）或只写词干都算。 */
const mentions = (reply, word) => {
  const text = comparable(reply)
  return text.includes(word.toLowerCase()) || text.includes(wordStem(word).toLowerCase())
}

// 每个词干一次运行里只发一次：两个用户、前后各轮的词干都不同，回复里出现某个词干才能唯一对应到某一轮。
const usedStems = new Set()
function nextWord(user) {
  for (let attempt = 0; attempt < 5000; attempt++) {
    const stem = WORD_POOL[randomInt(0, WORD_POOL.length)]
    if (usedStems.has(stem)) continue
    const word = `${stem}${randomInt(10, 100)}`
    const taken = USERS.some(other => other.words.has(word))
    if (taken) continue
    usedStems.add(stem)
    user.words.add(word)
    return word
  }
  throw new Error("词语池不够：每个词干一次运行只发一次，请减少 --turns")
}

/** 一期对话的提示词与期望值：第 1 轮播种，断线恢复轮单独成题，平台超时后的下一轮重新播种，其余轮先回忆再播种。 */
function buildTurn(user, round) {
  if (round === 1) {
    const word = nextWord(user)
    const codeword = `${word}-${randomInt(100, 1000)}`
    user.state.codeword = codeword
    user.state.justSeeded = true
    return {
      kind: "seed",
      text: `记住：这次对话的暗号是「${codeword}」。只回复“收到”两个字，不要使用任何工具。`,
      expect: reply => reply.includes("收到"),
      expectText: "收到",
      // 暗号里的词语就是「上一轮让你记住的词语」：下一轮回忆时以此为准（答整个暗号也算对）。
      word,
    }
  }
  if (round === reconnectAfter + 1) {
    const echo = nextWord(user)
    const word = nextWord(user)
    const codeword = user.state.codeword
    // 断线本身就会重建会话，恢复轮会重新确认基线：不必再补一轮重新播种。
    user.state.respawn = false
    user.state.justSeeded = false
    return {
      kind: "recover",
      text: "不要使用任何工具。第一行只回复这个词语：" + echo + "。" +
        `第二行：如果你还记得这次对话开始时我给你的暗号，就原样写出；不记得就写“不记得”。` +
        `然后记住新的词语：${word}，用于下一轮。`,
      expect: reply => mentions(reply, echo),
      expectText: echo,
      echo,
      word,
      codeword,
    }
  }
  // 上一轮被平台判了超时：平台已经结束了那个会话，下一条消息会落进新会话，旧暗号不可能再被记得。这一轮改为在新会话里
  // 重新播种，后面的轮次继续考查「同一会话内的上下文连续」；超时本身已经在那一轮记为失败，不在这里连带判错。
  if (user.state.respawn) {
    user.state.respawn = false
    const word = nextWord(user)
    const codeword = `${word}-${randomInt(100, 1000)}`
    user.state.codeword = codeword
    user.state.reseeded = true
    user.state.justSeeded = true
    return {
      kind: "reseed",
      text: `刚才那一轮的回答超时了，不用管它。重新记一下：从现在起，这次对话最新的暗号是「${codeword}」。只回复“收到”两个字，不要使用任何工具。`,
      expect: reply => reply.includes("收到"),
      expectText: "收到",
      word,
    }
  }
  const word = nextWord(user)
  const codeword = user.state.codeword
  const expectWord = user.state.expectWord
  // 上一轮只给了暗号：这一轮问「上一轮的词语」时点明就是暗号里除数字之外的那个词，避免模型判成“没有词语”。
  const clarify = user.state.justSeeded ? "（也就是暗号里除了数字之外的那个词）" : ""
  user.state.justSeeded = false
  return {
    kind: "recall",
    text: codeword
      ? user.state.reseeded
        // 重新播种的暗号不是在「第 1 轮」给的，改问「最新的暗号」；旧会话已经结束，新会话里只有这一个暗号。
        ? `不要使用任何工具，只根据我们这次对话回答：最新的暗号是什么？我上一轮让你记住的词语是什么${clarify}？按“暗号|词语”的格式回答，词语连同数字原样照抄。然后记住新的词语：${word}，用于下一轮。`
        : `不要使用任何工具，只根据我们这次对话回答：第 1 轮的暗号是什么？我上一轮让你记住的词语是什么${clarify}？按“暗号|词语”的格式回答，词语连同数字原样照抄。然后记住新的词语：${word}，用于下一轮。`
      : `不要使用任何工具，只根据我们这次对话回答：我上一轮让你记住的词语是什么？直接回答那个词语，连同数字原样照抄。然后记住新的词语：${word}，用于下一轮。`,
    // 暗号要答出带数字的那一段；上一轮的词语答全（含数字）或只答词干都算记得。
    expect: reply => expectWord !== null && mentions(reply, expectWord)
      && (codeword === null || comparable(reply).includes(codewordWord(codeword).toLowerCase())),
    expectText: codeword ? `${codewordWord(codeword)} + ${expectWord}（或词干 ${wordStem(String(expectWord))}）` : String(expectWord),
    word,
    codeword,
    expectWord,
  }
}

// ── 出站读取：OutboxTransport 里按工号取回私聊回复 ────────────────────────────

function replyFor(frames, person, from) {
  const parts = []
  for (const frame of frames.slice(from)) {
    const params = frame.params ?? {}
    const target = params.account ?? params.receiverId
    if (target !== person) continue
    if (frame.action === "im_add_emoji_reply") continue
    const text = typeof params.text === "string" ? params.text : typeof params.replyContent === "string" ? params.replyContent : ""
    if (text) parts.push(text)
  }
  return parts.length ? parts.join("\n") : ""
}

async function waitReply(person, from, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = replyFor(outbox.frames, person, from)
    if (text) return text
    await sleep(250)
  }
  return replyFor(outbox.frames, person, from)
}

/** 回合收尾：等编排层的在途任务结束，避免同一用户下一条消息被当成追加消息取消掉上一轮。 */
async function settleTurns() {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    await bot.orchestrator.idle?.()
    if ((bot.orchestrator.inflight?.size ?? 0) === 0) {
      await sleep(200)
      if ((bot.orchestrator.inflight?.size ?? 0) === 0) return
    }
    await sleep(100)
  }
  fail("编排层在途任务未在 15 秒内结束")
}

let outbox
let messageSeq = 0

/** 合成一条私聊文本消息交给真实编排层（与网关 parseWsMessage 的产物同形：groupId 空即私聊）。 */
function receive(user, text) {
  bot.orchestrator.receive({
    sender: user.id,
    groupId: "",
    text,
    msgId: `conv-${++messageSeq}`,
    quoted_content: "",
    senderName: user.name,
  })
}

// ── 单轮 ──────────────────────────────────────────────────────────────────────

async function runTurn(user, round) {
  const plan = buildTurn(user, round)
  const failuresBefore = failures.length
  const before = outbox.frames.length
  const classifyBefore = acpStats.classifyPrompts
  const turnBefore = acpStats.turnPrompts
  const startsAt = Date.now()
  acpStats.last = null
  receive(user, plan.text)
  const reply = await waitReply(user.id, before, (turnTimeoutSec + 30) * 1000)
  const ms = Date.now() - startsAt
  await settleTurns()
  const classifyDelta = acpStats.classifyPrompts - classifyBefore
  const turnDelta = acpStats.turnPrompts - turnBefore
  const prompt = acpStats.last
  const baseline = user.state.acp
  const reused = Boolean(prompt && baseline && prompt.connId === baseline.connId && prompt.sessionId === baseline.sessionId)
  const record = {
    round, user: user.tag, at: new Date().toISOString().slice(11, 19), ms,
    reply: (reply || "（无回复）").replace(/\s+/g, " ").slice(0, 80),
    conn: prompt?.connId ?? "-",
    session: prompt?.sessionId ? prompt.sessionId.slice(0, 8) : "-",
    reused: baseline ? (reused ? "是" : "否") : "-",
    classify: classifyDelta,
    ok: false,
  }
  records.push(record)
  const elapsed = `${(ms / 1000).toFixed(1)}s`
  const safeReply = reply ?? ""
  if (!reply) {
    fail(`${user.tag} 第 ${round} 轮 ${elapsed}：${turnTimeoutSec + 30} 秒内没有拿到回复`)
  } else if (PLATFORM_TIMEOUT_REPLY.test(reply)) {
    // 平台自己的超时路径：链路与超时提示都对，但这一轮没拿到 Agent 的回答，单独报出来，不混在「答错」里。
    // 平台超时会结束这个会话（AcpAgentRouter 对失败的一轮一律移除会话），下一轮要在新会话里重新播种。
    user.state.respawn = true
    fail(`${user.tag} 第 ${round} 轮 ${elapsed}：平台判定 Agent 超时或未给出回答（回答超时 ${ANSWER_TIMEOUT_SEC} 秒），回复=「${record.reply}」`)
  } else if (!plan.expect(reply)) {
    fail(`${user.tag} 第 ${round} 轮 ${elapsed}：答错（期望 ${plan.expectText}），回复=「${record.reply}」`)
  } else {
    // 串线检查：A 的回复里绝不能出现 B 的暗号/词语，反之亦然。按词干比对——只冒出别人的词干也算串线。
    const text = comparable(safeReply)
    for (const other of USERS) {
      if (other === user) continue
      for (const word of other.words) {
        if (text.includes(wordStem(word))) {
          fail(`${user.tag} 第 ${round} 轮：回复里出现了 ${other.tag} 的词语「${word}」（串线）`)
        }
      }
    }
  }
  // 断线恢复轮：如实记录「重连后是否还记得之前的暗号」，不作为失败条件。
  if (plan.kind === "recover") {
    const remembered = Boolean(plan.codeword) && comparable(safeReply).includes(codewordWord(plan.codeword).toLowerCase())
    reconnectMemory = remembered ? `记得（${plan.codeword}）` : "不记得"
    if (!remembered) user.state.codeword = null
    console.log(`${now()} 断线重连后上下文：${remembered ? `记得暗号 ${plan.codeword}` : "不记得暗号"}（仅记录，不作为失败条件）`)
  }
  if (plan.word) user.state.expectWord = plan.word
  // 每轮都要求复用上一轮的连接与会话；断线恢复轮接受重建，并把基线更新到新连接/新会话。
  if (prompt && baseline && !reused) {
    if (plan.kind === "recover") {
      console.log(`${now()} ACP 会话已重建：连接 #${baseline.connId}/${baseline.sessionId.slice(0, 8)} → ` +
        `#${prompt.connId}/${prompt.sessionId.slice(0, 8)}`)
    } else if (plan.kind === "reseed") {
      // 上一轮平台超时后会话已被平台结束，这一轮落在新会话里是预期内的：更新基线，不重复计失败。
      console.log(`${now()} ACP 会话已重建（上一轮平台超时会话已结束）：连接 #${baseline.connId}/${baseline.sessionId.slice(0, 8)} → ` +
        `#${prompt.connId}/${prompt.sessionId.slice(0, 8)}`)
    } else {
      fail(`${user.tag} 第 ${round} 轮未复用同一条 ACP 连接/会话：` +
        `#${baseline.connId}/${baseline.sessionId.slice(0, 8)} → #${prompt.connId}/${prompt.sessionId.slice(0, 8)}`)
    }
  }
  if (prompt) user.state.acp = { connId: prompt.connId, sessionId: prompt.sessionId }
  // 生产默认路径的核对：意图分类必须真的经过 Daemon 上的一次性 ACP 连接（每轮至少一次），而且用完即关；
  // 发给会话的提问每轮恰好一次。
  if (opts.noIntentRouter) {
    if (classifyDelta !== 0) fail(`${user.tag} 第 ${round} 轮：已关闭意图分类，却出现了 ${classifyDelta} 次分类调用`)
  } else if (classifyDelta === 0) {
    fail(`${user.tag} 第 ${round} 轮：没有观察到意图分类调用（生产默认路径应每轮先经一次性 ACP 连接做分类）`)
  }
  if (turnDelta < 1) fail(`${user.tag} 第 ${round} 轮：没有观察到发给会话的提问`)
  else if (turnDelta > 1) warn(`${user.tag} 第 ${round} 轮：发给会话的提问有 ${turnDelta} 次（正常应为 1 次）`)
  const leaked = acpStats.connects.filter(item => item.prompts > 0 && item.turnPrompts === 0 && item.closedAt === null)
  if (leaked.length) fail(`只用于意图分类的一次性 ACP 连接没有关闭：#${leaked.map(item => item.id).join("、#")}`)
  record.ok = failures.length === failuresBefore
  console.log(`${now()} ${user.tag} 第 ${String(round).padStart(2)} 轮 ${elapsed.padStart(6)} 复用=${record.reused} ` +
    `连接#${record.conn}/${record.session} 分类${classifyDelta} ${record.ok ? "OK" : "FAIL"} 「${record.reply}」`)
  // 只有「完全拿不到回复」才让外层中止后续轮次：链路已经不通，继续跑只会一轮轮等到超时。
  // 答错、串线、会话未复用这类失败已经记进 failures（最终判定仍是 FAIL），但要把后面的长空闲、断线重连跑完取证。
  return Boolean(reply)
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

async function setupPlatform() {
  mkdirSync(daemonHome, { recursive: true })
  daemonExe = path.join(daemonHome, "smbot-daemon.exe")
  copyFileSync(DAEMON_EXE, daemonExe)
  await warnRunningDaemons()

  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  atomicWriteJson(path.join(baseDir, "eabot_config", "config.json"), {
    bot_display_name: "服务经理智能团队",
    bot_mention_names: ["服务经理智能团队"],
    self_sender: "p_smbot",
    // 意图分类按生产默认值（开启）：每一轮问答先经一次一次性 ACP 调用把消息分类，再由会话槽位里的会话作答。
    // --no-intent-router 才关闭它，用于「每轮恰好一次 prompt、始终同一条连接」的严格计数口径。
    ...(opts.noIntentRouter ? { enable_intent_router: false } : {}),
    // 平台侧超时按现网取值（见文件头与 turnTimeoutSec 的说明），不随脚本的兜底等待压缩。
    answer_timeout_sec: ANSWER_TIMEOUT_SEC,
    router_timeout_sec: ROUTER_TIMEOUT_SEC,
    session_idle_sec: 7200,
    send_chunk_chars: 1200,
    agent_global_slots: 3,
  })

  const loader = new ConfigLoader(baseDir)
  loader.load()
  registry = loader.acpRegistry
  // 生产装配由 http/server.ts 按真实后台账号接线；隔离脚本没有账号库，按 ownerId=1 是管理员接线，
  // 否则新增角色绑定会被「普通成员的助手不能进共享角色」拒绝，策略根本存不进去。
  registry.isAdminOwner = ownerId => ownerId === 1
  atomicWriteJson(registry.workspace.file, workspace)
  assert.equal(registry.catalog().status, "ready")

  const save = policy => {
    const result = loader.writeAccessPolicy(policy, accessPolicyRevision(loader.readFileConfig(true)), new Set())
    assert.ok(result.ok, `合成策略保存失败：${result.ok ? "" : result.errors.join("；")}`)
    return result.policy
  }
  const a = USERS[0].id
  const b = USERS[1].id
  const first = save({ ...emptyAccessPolicy(), people: { [a]: "guest", [b]: "guest" } })
  assert.deepEqual(Object.values(first.people), ["guest", "guest"])
  const role = newAccessRole("验收成员")
  role.agentId = "assistant"
  role.capabilities.agent = true
  save({ ...first, roles: { ...first.roles, member: role }, people: { [a]: "member", [b]: "member" } })

  // 接入监听：真实注册表 + 真实凭据存储（主密钥与节点令牌经 DPAPI 保护，全部落在临时目录）。
  const listenerPort = await freePort()
  proxy = await startTcpProxy({ host: "127.0.0.1", port: listenerPort })
  const publicUrl = `${secure ? "wss" : "ws"}://127.0.0.1:${proxy.port}`
  const certStoreBefore = secure ? await certStoreSnapshot() : null
  listener = await startDaemonListener({
    listen: { host: "127.0.0.1", port: listenerPort, publicUrl, secure, releaseDir: RELEASE_DIR },
    registry, secrets: new AcpSecretStore(loader.configDir()), downloadOrigin: "http://127.0.0.1:3111",
  })
  assert.equal(listener.service.info().enabled, true)
  if (secure) {
    const certStoreAfter = await certStoreSnapshot()
    assert.deepEqual(certStoreAfter, certStoreBefore, "平台签发接入证书前后证书存储必须完全一致（私钥按主密钥方式保护，不写证书存储）")
    const total = Object.values(certStoreBefore).reduce((sum, list) => sum + list.length, 0)
    console.log(`TLS：接入证书目录 ${loader.configDir()}；四个证书存储前后一致（共 ${total} 张证书）`)
  }
  console.log(`平台接入监听 127.0.0.1:${listenerPort}，公开地址 ${publicUrl}（经本地 TCP 代理 127.0.0.1:${proxy.port}）`)

  // 按真实安装流程配对：安装命令的参数原样交给临时拷贝的 Daemon；不写自启动项。
  const pairing = listener.service.createPairing(1, { hostId: HOST_ID })
  const install = await daemon(["install", "--server", pairing.serverUrl, "--pair", pairing.pairingCode,
    ...(pairing.pin ? ["--pin", pairing.pin] : []), "--no-autostart"])
  console.log(`Daemon install 退出码 ${install.code}：${install.out.split("\n").at(-1)}`)
  assert.equal(install.code, 0, `Daemon 安装失败：${install.err}`)
  // TLS 形态必须带安装命令里的公钥指纹；明文回环没有证书，不能带 --pin。
  if (secure) {
    assert.match(pairing.pin, /^[0-9a-f]{64}$/, "TLS 形态应带平台公钥指纹")
    // 脚本自己从落盘证书算一遍公钥指纹：安装命令里的 --pin 必须等于它（契约 = 证书公钥 SPKI 的 SHA-256）；
    // 落盘记录里的私钥只能是受保护后的密文。
    const record = JSON.parse(readFileSync(path.join(loader.configDir(), "acp-daemon-tls.json"), "utf8"))
    const spki = new X509Certificate(record.cert).publicKey.export({ type: "spki", format: "der" })
    assert.equal(pairing.pin, createHash("sha256").update(spki).digest("hex"), "安装命令里的 --pin 必须等于平台证书公钥的 SHA-256")
    // 落盘的私钥必须是 DPAPI 保护块（以 DPAPI 提供程序 GUID 开头，判据与 acp-secrets.test.ts 相同），不能是任何形态的明文私钥。
    const keyBlob = Buffer.from(record.key, "base64")
    const DPAPI_HEADER = Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex")
    assert.equal(keyBlob.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER), true, "接入证书私钥应是 DPAPI CurrentUser 保护块")
    assert.equal(keyBlob.includes(Buffer.from("PRIVATE KEY", "utf8")), false, "接入证书私钥不能明文落盘")
    assert.equal(record.cert.includes("PRIVATE KEY"), false, "接入证书记录里的证书部分不能夹带私钥")
    console.log(`TLS：公钥指纹 ${pairing.pin}（脚本独立复算一致）`)
  } else assert.equal(pairing.pin, null, "明文回环不应带公钥指纹")
  await waitForState("online", "等待 Daemon 上线")
  const node = listener.service.nodeViews(registry.workspace.read().hosts)[HOST_ID]
  console.log(`Daemon 已上线：${node.computerName} · ${node.os} · 版本 ${node.daemonVersion}${secure ? " · TLS" : " · 明文回环"}`)

  // 机器人消息链路：不注入 agent（由 assembleBot 用真实 buildAgent 装配真实 AgentService），
  // 也不开 legacyTestMode（保持严格轨：分类 → 授权 → 路由 → 会话槽位）。
  instrumentDaemonChannel(registry.daemon)
  outbox = new OutboxTransport(null)
  bot = assembleBot({
    baseDir, loader, transport: outbox, callbackPort: 0, env: {}, dataMode: "isolated",
    templateRoot: REPO_ROOT, chunkGapMs: 0, batchDebounceMs: 100,
  })
  const client = bot.deps.agent.agent
  assert.equal(client.backend, "acp", "机器人消息链路必须接到真实 ACP Agent")
  console.log(`机器人已装配：backend=${client.backend}，策略 people=${Object.keys(loader.accessPolicy()?.people ?? {}).join(",")}`)
}

async function proxiedReconnect() {
  const started = Date.now()
  console.log(`${now()} 断开代理上的全部连接（Daemon 侧表现为 TCP 断开），等待重新上线…`)
  proxy.destroyAll()
  // 先尽力观察离线（Daemon 1 秒退避后就会重连，离线窗口可能很短）。
  let sawOffline = false
  for (let i = 0; i < 30 && Date.now() - started < 5_000; i++) {
    if (nodeState() === "offline") { sawOffline = true; break }
    await sleep(100)
  }
  await waitForState("online", "等待 Daemon 重连上线", 90_000)
  reconnectMs = Date.now() - started
  console.log(`${now()} Daemon 已重新上线，重连耗时 ${reconnectMs} ms（观察到离线窗口：${sawOffline ? "是" : "否（重连很快）"}）`)
  if (!sawOffline) fail("断线扰动后没有观察到节点的离线窗口，无法确认真的断过")
}

/** 一轮里 A、B 交错各问一次（每个用户等自己的回复落进 Outbox 再问下一位）。返回 false 只表示有人拿不到回复。 */
async function roundFor(round) {
  for (const [index, user] of USERS.entries()) {
    const replied = await runTurn(user, round)
    if (!replied) return false
    if (index < USERS.length - 1) await sleep(1500)
  }
  return true
}

async function conversation() {
  for (let round = 1; round <= turns; round++) {
    if (round > 1) {
      const previous = round - 1
      const sec = previous === longIdleAfter ? longGapSec : gapSec
      const label = previous === longIdleAfter ? "长空闲" : "空闲"
      if (sec > 0) {
        console.log(`${now()} ${label} ${sec} 秒（第 ${previous} 轮之后）…`)
        await sleep(sec * 1000)
      }
      if (previous === reconnectAfter) await proxiedReconnect()
    }
    const replied = await roundFor(round)
    // 长空闲之后的那一轮就是「长时间空转后是否还能答对」的判据：两位用户都拿到了回复且都答对才算正常。
    if (round === longIdleAfter + 1) {
      const roundRecords = records.filter(item => item.round === round)
      longIdleOk = replied && roundRecords.length === USERS.length && roundRecords.every(item => item.ok)
    }
    if (!replied) return false
  }
  return true
}

// ── 收尾 ──────────────────────────────────────────────────────────────────────

function printRecords() {
  if (!records.length) return
  console.log("\n—— 逐轮记录 ——")
  console.log("轮次 用户  时间       耗时    复用  连接/会话        分类  结果  回复前 80 字")
  for (const r of records) {
    console.log(`${String(r.round).padStart(2)}   ${r.user}   ${r.at}  ${(r.ms / 1000).toFixed(1).padStart(6)}s  ` +
      `${r.reused}    #${String(r.conn).padEnd(2)}/${r.session.padEnd(9)}  ${String(r.classify).padStart(2)}   ${r.ok ? "OK  " : "FAIL"}  ${r.reply}`)
  }
}

function summaryLine() {
  const seconds = Math.round((Date.now() - startedAt) / 1000)
  const total = `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, "0")} 秒`
  const state = fatal || failures.length ? "FAIL" : "PASS"
  const classifyOnly = acpStats.connects.filter(item => item.prompts > 0 && item.turnPrompts === 0).length
  return `${state} ${opts.preset} · ${secure ? "TLS" : "明文回环"} · ${turns} 轮/人 · 意图分类${opts.noIntentRouter ? "关闭" : "按生产默认开启"} · 总时长 ${total} · ` +
    `ACP 连接创建 ${acpStats.opens} 次（其中意图分类一次性连接 ${classifyOnly} 次）· prompt ${acpStats.prompts} 次 · ` +
    `重连耗时 ${reconnectMs === null ? "-" : `${reconnectMs} ms`} · 长空闲后${longIdleOk === null ? "未测" : longIdleOk ? "正常" : "异常"}`
}

const startedAt = Date.now()
let treePids = []

try {
  await setupPlatform()
  console.log(`开始对话：每人 ${turns} 轮，轮间空闲 ${gapSec} 秒，第 ${longIdleAfter} 轮后长空闲 ${longGapSec} 秒，第 ${reconnectAfter} 轮后断线扰动；` +
    `意图分类${opts.noIntentRouter ? "已关闭" : "按生产默认开启"}\n`)
  const ok = await conversation()
  if (!ok) console.log(`${now()} 有一轮拿不到回复，链路不通，停止后续轮次，开始收尾`)
  const tree = await daemonTree()
  treePids = tree.map(row => row.ProcessId)
  const agentSide = tree.filter(row => !underHome(row.ExecutablePath))
  console.log(`Daemon 进程树：${tree.length} 个进程（Agent 侧 ${agentSide.length} 个：${[...new Set(agentSide.map(row => row.Name))].join("、") || "无"}）`)
} catch (error) {
  fatal = error
  console.error(`\n运行失败：${error?.stack ?? error}`)
} finally {
  printRecords()
  try {
    if (daemonExe && existsSync(path.join(daemonHome, "config.json"))) {
      const stopped = await daemon(["stop"], 20_000).catch(error => ({ code: 1, err: String(error) }))
      console.log(`daemon stop 退出码 ${stopped.code}`)
    }
  } catch (error) {
    console.error(`daemon stop 失败：${String(error)}`)
  }
  try { bot?.close() } catch (error) { console.error(`关闭机器人失败：${String(error)}`) }
  try { store?.close() } catch { /* 由 bot.close 关闭 */ }
  await listener?.close().catch(() => undefined)
  await proxy?.close().catch(() => undefined)
  await sleep(500)
  // 核对整棵 Daemon 进程树（Daemon 本体 + 它拉起的 Agent 及其子进程）全部退出。
  if (treePids.length) {
    try {
      const deadline = Date.now() + 20_000
      let alive = new Set((await listProcesses()).map(row => row.ProcessId))
      while (Date.now() < deadline && treePids.some(pid => alive.has(pid))) {
        await sleep(500)
        alive = new Set((await listProcesses()).map(row => row.ProcessId))
      }
      const remaining = treePids.filter(pid => alive.has(pid))
      if (remaining.length) fail(`Daemon 停止后仍有进程未退出：${remaining.join("、")}`)
      else console.log(`Daemon 进程树清理 OK（${treePids.length} 个进程全部退出）`)
    } catch (error) {
      console.error(`进程树核对失败：${String(error)}`)
    }
  }
  // daemon stop 没生效时，常驻进程仍占用临时目录里的 EXE，rmSync 会 EPERM 并掩盖真正的失败原因。
  // 只结束可执行路径确实在本次临时目录下的进程。
  try {
    const leftovers = (await listProcesses()).filter(row => underHome(row.ExecutablePath))
    if (leftovers.length) {
      console.error(`清理：结束本次运行残留的 Daemon 进程 ${leftovers.map(row => `${row.Name}(${row.ProcessId})`).join("、")}`)
      fail(`清理前仍有 ${leftovers.length} 个临时目录下的进程残留`)
      await new Promise(resolve => {
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          `Stop-Process -Id ${leftovers.map(row => row.ProcessId).join(",")} -Force -ErrorAction SilentlyContinue`],
        { windowsHide: true, shell: false, stdio: "ignore" })
        child.on("close", resolve)
        child.on("error", resolve)
      })
      await sleep(500)
    }
    const after = (await listProcesses()).filter(row => underHome(row.ExecutablePath))
    if (after.length) fail(`收尾后仍有 ${after.map(row => `${row.Name}(${row.ProcessId})`).join("、")} 进程残留`)
    else console.log("进程清理 OK（临时目录下没有残留进程）")
  } catch (error) {
    console.error(`清理核对失败：${String(error)}`)
  }
  rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  console.log(`临时目录已删除：${!existsSync(baseDir)}（${baseDir}）`)
}

if (failures.length) {
  console.error(`\n失败项：`)
  for (const item of failures) console.error(`- ${item}`)
}
console.log(`\n断线重连后上下文记忆：${reconnectMemory ?? "（未测）"}（仅记录，不作为失败条件）`)
console.log(`\n${summaryLine()}`)
if (fatal || failures.length) process.exitCode = 1
