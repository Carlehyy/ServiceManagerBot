#!/usr/bin/env node
/**
 * 真实 ZCode 的数字员工预览与自检（独立夹具，不改动 acp-preview.ts / fake-acp.mjs / 生产代码）。
 *
 * 目的：用真实 startServers + 合成普通成员真实 Cookie 登录 + 数字员工 Web API + 真实 ZCode 助手，
 * 验证普通聊天、同会话续聊、多会话与结构化追问；提供可直接在浏览器验收 /digital-employee 的预览入口，
 * 并支持用「停止文件」优雅退出（沿用 acp-preview.ts 的约定）。
 *
 * 用法（仓库根目录，先 npm run build 生成 dist/web，Daemon 路径另需 npm run build:daemon）：
 *   node scripts/digital-employee-zcode-preview.mjs                     # 浏览器预览（真实 ZCode，不经 Daemon）
 *   node scripts/digital-employee-zcode-preview.mjs --self-check        # 自动跑聊天/续聊/多会话/结构化追问后退出
 *   node scripts/digital-employee-zcode-preview.mjs --daemon            # 真实 Daemon + 真实 ZCode（单实例锁空闲时才可用）
 *   node scripts/digital-employee-zcode-preview.mjs --daemon --self-check
 * 可选参数：--zcode-bin <zcode.cjs>  --acp-server <zcode-acp-server/dist/cli.js>  --model <模型ID>
 *           --turn-timeout-seconds <秒>  --help
 *
 * --self-check 的结构化追问口径：要求真实 ZCode 发起 AskUserQuestion，并固定用两个合成选项
 * （颜色=蓝色、尺寸=大号）。脚本按题目标题/候选文案选中并提交这两个答案，只有最终回复里同时出现
 * 这两个被选中的答案才算 PASS；未发起 ASK、ASK 里没有颜色/尺寸两类选项、或回复没有消费答案都记 FAIL。
 * ZCode 的 AskUserQuestion 经 ACP 表单转发时会为每题附加一个「自定义值」文本字段（q_<i>_other），
 * 该字段非空会覆盖下拉选择，所以自检把它留空，只提交下拉值。
 *
 * 隔离保证：
 * - 基目录、配置、账号、会话库、数字员工库、出站/日志全部落在 os.tmpdir()/smbot-zcode-preview-*；
 *   不读写仓库 eabot_config/ 与现网 data/，host 一律 127.0.0.1，端口动态分配并拒绝 3111/4080-4082。
 * - 启动前清除本进程继承的全部 SMBOT_* 环境（不继承真实网关/上游/端口配置）；不创建 GatewayClient，不连网关；
 *   不注入真实管理员 Bearer 之外的任何真实凭据，Bearer 只在临时目录随机生成。
 * - 真实 ZCode 由 zcode-acp-server 在本机拉起（与 Daemon 在目标机上的启动方式相同），只连接回环，不触网关。
 * - --daemon 只在本 Windows 账号的单实例锁空闲时运行：先探测正式 Daemon 的控制管道，占用则直接拒绝，不杀正式进程、
 *   不绕锁。Daemon 数据目录经 SMBOT_DAEMON_HOME 重定向到本次临时目录，安装带 --no-autostart（不写自启动项）。
 * - 预览退出（Ctrl+C / 停止文件）后关闭全部监听、数字员工运行态与 Daemon，并删除本次临时目录；
 *   SMBOT_ZCODE_PREVIEW_KEEP_DATA=1 保留目录便于排查。
 *
 * 固定合成凭证（只存在于临时目录的账号库）：
 *   普通成员 h00950001 / zcode-preview-member（浏览器验收请用它登录，/digital-employee 只看自己的助手）
 *   管理员 admin / zcode-preview-admin（会按既有设计回到 /admin/users）
 * 停止文件：默认 <基目录>/STOP，可用 SMBOT_ZCODE_PREVIEW_STOP_FILE 指定；创建后 0.5 秒内优雅退出。
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, "..")
const DIST_ROOT = path.join(REPO_ROOT, "dist")
const DIST_SMBOT = path.join(DIST_ROOT, "smbot")
const WEB_DIR = path.join(DIST_ROOT, "web")
const DAEMON_EXE = path.join(REPO_ROOT, "apps", "smbot-daemon", "release", "smbot-daemon.exe")
const DAEMON_RELEASE_DIR = path.dirname(DAEMON_EXE)
const BASE_PREFIX = "smbot-zcode-preview-"

/** 合成账号与资源（全部只落在临时目录）。 */
const MEMBER_USER = "h00950001"
const MEMBER_PASSWORD = "zcode-preview-member"
const ADMIN_PASSWORD = "zcode-preview-admin"
const MEMBER_NAME = "合成·数字员工"
const HOST_ID = "zcode_preview_host"
const HOST_NAME = "ZCode 预览电脑"
const AGENT_ID = "zcode_preview_agent"
const AGENT_NAME = "ZCode 真机助手"
/** 同会话续聊用的合成口令：只由助手在上一轮回答里出现，续聊时据此判断上下文是否仍在同一会话。 */
const RECALL_TOKEN = "ZQ4821"

const KEEP_DATA = process.env.SMBOT_ZCODE_PREVIEW_KEEP_DATA === "1"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** 启动中途失败时的兜底清理：只删本次新建的临时目录（KEEP_DATA 时不删）。 */
let cleanupOnFailure = null

// ── 命令行 ─────────────────────────────────────────────────────────────────────

function usage(problem, code = 2) {
  if (problem) console.error(`参数错误：${problem}`)
  console.error(`用法：
  node scripts/digital-employee-zcode-preview.mjs [--daemon] [--self-check]
      [--zcode-bin <zcode.cjs>] [--acp-server <zcode-acp-server/dist/cli.js>]
      [--model <模型ID>] [--turn-timeout-seconds <秒>]

不传 --self-check 时启动预览并等待停止文件（默认 <基目录>/STOP，SMBOT_ZCODE_PREVIEW_STOP_FILE 可覆盖）。
--daemon 需要本 Windows 账号的单实例锁空闲（正式 Daemon 在运行时会被拒绝，不杀正式进程、不绕锁）。`)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = {
    daemon: false,
    selfCheck: false,
    zcodeBin: process.env.SMBOT_ZCODE_PREVIEW_ZCODE_BIN?.trim() || process.env.ZCODE_BIN?.trim() || "",
    acpServer: process.env.SMBOT_ZCODE_PREVIEW_ACP_SERVER?.trim() || "",
    model: process.env.SMBOT_ZCODE_PREVIEW_MODEL?.trim() || "",
    turnTimeoutSec: Number(process.env.SMBOT_ZCODE_PREVIEW_TURN_TIMEOUT_SEC ?? 300),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined || next.startsWith("--")) usage(`${flag} 缺少参数值`)
      return next
    }
    if (flag === "--daemon") opts.daemon = true
    else if (flag === "--self-check") opts.selfCheck = true
    else if (flag === "--zcode-bin") opts.zcodeBin = value()
    else if (flag === "--acp-server") opts.acpServer = value()
    else if (flag === "--model") opts.model = value()
    else if (flag === "--turn-timeout-seconds") {
      const raw = value()
      if (!/^\d+$/.test(raw) || Number(raw) < 10) usage("--turn-timeout-seconds 需要不小于 10 的整数")
      opts.turnTimeoutSec = Number(raw)
    } else if (flag === "--help" || flag === "-h") usage(undefined, 0)
    else usage(`未知参数：${flag}`)
  }
  return opts
}

const ARGS = parseArgs(process.argv.slice(2))
if (!Number.isFinite(ARGS.turnTimeoutSec) || ARGS.turnTimeoutSec < 10) ARGS.turnTimeoutSec = 300
const TURN_TIMEOUT_MS = ARGS.turnTimeoutSec * 1000

/** 只继承回环/临时目录能解释的环境：清除全部 SMBOT_*，避免误连真实网关、上游与现网端口。 */
function scrubInheritedEnv() {
  for (const key of Object.keys(process.env)) {
    // 本脚本自己的 SMBOT_ZCODE_PREVIEW_* 是操作参数（停止文件、端口、ZCode 路径），不能被清掉。
    if (key.startsWith("SMBOT_") && !key.startsWith("SMBOT_ZCODE_PREVIEW_")) delete process.env[key]
  }
}

const stamp = () => new Date().toISOString().slice(11, 19)
const log = (scope, message) => console.log(`[${stamp()}] [${scope}] ${message}`)

// ── 运行时定位（真实 ZCode） ───────────────────────────────────────────────────

function isFile(value) {
  if (typeof value !== "string" || value.length === 0) return false
  try {
    return statSync(value).isFile()
  } catch {
    return false
  }
}

function firstFile(candidates) {
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return ""
}

/** zcode-acp-server 的定位顺序：显式参数 → 环境 → Node 自带全局根 → npm 全局根 → AppData/npm。 */
function locateAcpServer(explicit) {
  const dir = path.dirname(process.execPath)
  const candidates = [
    explicit,
    path.join(dir, "node_modules", "zcode-acp-server", "dist", "cli.js"),
    path.join(process.env.APPDATA ?? "", "npm", "node_modules", "zcode-acp-server", "dist", "cli.js"),
  ]
  const npmRoot = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "npm root -g"], {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
  })
  if (npmRoot.status === 0) {
    for (const line of String(npmRoot.stdout ?? "").split(/\r?\n/)) {
      const root = line.trim()
      if (root) candidates.push(path.join(root, "zcode-acp-server", "dist", "cli.js"))
    }
  }
  return firstFile(candidates)
}

/** ZCode 桌面入口。与 Daemon 的 Get-SmbotZcodeBin 同口径：PATH 的 zcode.exe、默认安装目录、运行中的桌面端。 */
function locateZcodeBin(explicit) {
  const local = process.env.LOCALAPPDATA ?? ""
  const programFiles = process.env.ProgramFiles ?? ""
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? ""
  const candidates = [
    explicit,
    local ? path.join(local, "Programs", "ZCode", "resources", "glm", "zcode.cjs") : "",
    programFiles ? path.join(programFiles, "ZCode", "resources", "glm", "zcode.cjs") : "",
    programFilesX86 ? path.join(programFilesX86, "ZCode", "resources", "glm", "zcode.cjs") : "",
  ]
  // PATH 上的 zcode.exe 只用于推导安装根目录里的 resources\glm\zcode.cjs（桌面端 exe 本身不能作为 ACP 入口）。
  const where = spawnSync("where", ["zcode.exe"], { encoding: "utf8", timeout: 10_000, windowsHide: true })
  if (where.status === 0) {
    for (const line of String(where.stdout ?? "").split(/\r?\n/)) {
      const exe = line.trim()
      if (exe) candidates.push(path.join(path.dirname(exe), "resources", "glm", "zcode.cjs"))
    }
  }
  const found = firstFile(candidates)
  if (found) return found
  // 运行中的 ZCode 桌面端：取可执行文件所在目录下的 resources\glm\zcode.cjs（与 Daemon 的进程来源同一做法）。
  const script = [
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "Get-Process -Name '*zcode*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ } | Sort-Object -Unique",
  ].join("\n")
  const scan = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
  })
  if (scan.status === 0) {
    for (const line of String(scan.stdout ?? "").split(/\r?\n/)) {
      const exe = line.trim()
      if (exe && /^[A-Za-z]:[\\/]/.test(exe)) candidates.push(path.join(path.dirname(exe), "resources", "glm", "zcode.cjs"))
    }
  }
  return firstFile(candidates)
}

// ── 端口与目录 ─────────────────────────────────────────────────────────────────

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error("未取得空闲端口"))))
    })
  })
}

async function pickPort(envName, taken, forbidden) {
  const fixed = Number(process.env[envName] ?? "")
  if (Number.isInteger(fixed) && fixed > 0) {
    if (forbidden.has(fixed)) throw new Error(`${envName}=${fixed} 属于现网端口，拒绝使用`)
    if (taken.has(fixed)) throw new Error(`${envName}=${fixed} 与其它预览端口重复`)
    taken.add(fixed)
    return fixed
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = await freePort()
    if (!forbidden.has(port) && !taken.has(port)) {
      taken.add(port)
      return port
    }
  }
  throw new Error("无法分配空闲回环端口")
}

// ── 合成数据播种 ───────────────────────────────────────────────────────────────

/** 全新基目录：合成配置 + 账号 + 助手工作区；不复制任何真实配置。 */
async function seedBase(ctx) {
  const { emptyAccessPolicy, validateAccessPolicy, parseWorkspace, serializeWorkspace, WORKSPACE_VERSION, ACP_WORKSPACE_FILE, AuthService } = ctx.mod
  const configDir = path.join(ctx.baseDir, "eabot_config")
  mkdirSync(configDir, { recursive: true })
  const policy = emptyAccessPolicy()
  const checked = validateAccessPolicy(policy)
  if (!checked.policy) throw new Error(`合成权限策略无效: ${checked.errors.join("；")}`)
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
    bot_display_name: "服务经理智能团队",
    bot_mention_names: ["服务经理智能团队", "服务经理Bot", "ServiceManagerBot", "服务经理"],
    self_sender: "p_smbot",
    send_chunk_chars: 1200,
    enable_intent_router: false,
    group_ids: [],
    access_policy: policy,
  }, null, 2), "utf8")
  writeFileSync(path.join(configDir, "config.schema.json"), JSON.stringify({ properties: {} }), "utf8")

  // 账号：管理员由 AuthService 种入（id=1），普通成员随后创建并改成固定口令（跳过首次改密门禁）。
  const auth = new AuthService({ dir: configDir, env: { SMBOT_ADMIN_PASSWORD: ADMIN_PASSWORD } })
  const created = auth.createPlatformUser({
    username: MEMBER_USER, name: MEMBER_NAME, email: `${MEMBER_USER}@example.com`, role: "user",
  })
  if (!created.ok) throw new Error(`无法创建合成成员账号（${created.code}）`)
  const changed = auth.changePassword(created.user.id, created.initialPassword, MEMBER_PASSWORD)
  if (changed !== "ok") throw new Error(`无法设置合成成员口令（${changed}）`)
  const memberId = created.user.id

  // 助手工作区：主机与助手同属合成成员，cwd 指向本次临时目录（ZCode 的 session/new 需要真实存在的目录）。
  const workspace = parseWorkspace({
    version: WORKSPACE_VERSION,
    hosts: [{ id: HOST_ID, ownerId: memberId, name: HOST_NAME, kind: "daemon", os: "windows" }],
    profiles: [{
      id: AGENT_ID, ownerId: memberId, name: AGENT_NAME, preset: "zcode", hostId: HOST_ID, cwd: ctx.workDir,
      ...(ARGS.model ? { model: ARGS.model } : {}),
    }],
  })
  writeFileSync(path.join(configDir, ACP_WORKSPACE_FILE), serializeWorkspace(workspace), "utf8")
  return { auth, memberId, configDir }
}

// ── 本机 ACP 传输（真实 ZCode；仅测试夹具用的子进程传输，与 daemon 在目标机上的启动参数一致） ────────────

/** 本脚本拉起的全部 ACP 子进程（退出时逐个收尾：先 SIGTERM，再按进程树强杀，避免临时目录被 cwd 占用）。 */
const liveChildren = new Set()

function localTransportFactory(options) {
  return (sink) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    })
    liveChildren.add(child)
    let stderrBytes = 0
    child.stdin?.on("error", () => sink.writeFailed())
    child.stdout?.on("data", (chunk) => sink.data(chunk.toString("utf8")))
    child.stdout?.on("end", () => sink.end())
    child.stdout?.on("error", () => sink.end())
    child.stderr?.on("data", (chunk) => { stderrBytes += chunk.length })
    child.on("spawn", () => { /* 已启动 */ })
    child.on("error", () => { liveChildren.delete(child); sink.spawnFailed() })
    child.on("exit", (code, signal) => { liveChildren.delete(child); sink.exit(code, signal) })
    return {
      get stderrBytes() { return stderrBytes },
      countStderr(bytes) { stderrBytes += bytes },
      write(data) {
        const stdin = child.stdin
        if (!stdin || stdin.destroyed || stdin.writableEnded) return false
        try { stdin.write(data); return true } catch { return false }
      },
      endInput() {
        const stdin = child.stdin
        if (stdin && !stdin.destroyed && !stdin.writableEnded) stdin.end()
      },
      terminate() { child.kill("SIGTERM") },
      kill() { child.kill("SIGKILL") },
    }
  }
}

/** 与 Daemon 的 buildLaunch 同口径：node <zcode-acp-server> server + ZCODE_BIN。 */
/**
 * 收尾本脚本拉起的 ACP 进程树：先让 ACP 连接自己关（平台会发 SIGTERM），留给它一段退出时间，
 * 再对仍然存活的子进程按进程树强杀。ZCode 适配器会再拉起 app-server 子进程，只杀直接子进程不够。
 */
async function reapChildren(timeoutMs = 6000) {
  if (liveChildren.size === 0) return
  const deadline = Date.now() + timeoutMs
  while (liveChildren.size > 0 && Date.now() < deadline) {
    for (const child of [...liveChildren]) {
      if (child.exitCode !== null || child.signalCode !== null) { liveChildren.delete(child); continue }
      try {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000, windowsHide: true })
      } catch {
        try { child.kill("SIGKILL") } catch { /* 已退出 */ }
      }
    }
    if (liveChildren.size === 0) break
    await sleep(200)
  }
}

function makeLocalOpener(ctx) {
  const { AcpConnection, planSession } = ctx.mod
  return (agent) => {
    const session = planSession(agent.profile, agent.host)
    if (!session) throw new Error("助手的工作区参数无效（预设、主机或 cwd 不合法）")
    const options = {
      command: process.execPath,
      args: [ctx.acpServer, "server"],
      // 进程自身的 cwd 用系统临时根：会话 cwd 由 session/new 显式传入，这样退出时不会有人把临时基目录当 cwd 占住。
      cwd: os.tmpdir(),
      env: { ...process.env, ZCODE_BIN: ctx.zcodeBin },
      ...session,
    }
    return new AcpConnection(localTransportFactory(options), options)
  }
}

// ── 真实 Daemon ────────────────────────────────────────────────────────────────

/** 与 daemon 的 controlPipeName 同算法；同一 Windows 账号的正式 Daemon 会占用它（单实例锁）。 */
function controlPipeName() {
  const userName = process.env.USERNAME ?? process.env.USER ?? "user"
  const digest = createHash("sha256").update(userName.toLowerCase()).digest("hex").slice(0, 16)
  return `\\\\.\\pipe\\smbot-daemon-${digest}`
}

function pipeListening(pipeName) {
  return new Promise((resolve) => {
    const socket = net.connect(pipeName)
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    socket.setTimeout(2000, () => done(false))
  })
}

function runProcess(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env: options.env ?? process.env,
      cwd: options.cwd,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const out = []
    const err = []
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${path.basename(file)} ${args[0] ?? ""} 超时（${options.timeoutMs ?? 120_000} ms）`))
    }, options.timeoutMs ?? 120_000)
    child.stdout.on("data", (chunk) => out.push(chunk))
    child.stderr.on("data", (chunk) => err.push(chunk))
    child.on("error", (error) => { clearTimeout(timer); reject(error) })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(out).toString("utf8").trim(), stderr: Buffer.concat(err).toString("utf8").trim() })
    })
  })
}

/** 临时 Daemon 数据目录下的残留进程（只处理本次临时目录里的，不碰正式进程）。 */
function processesUnder(root) {
  const script = [
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress",
  ].join("\n")
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", timeout: 30_000, windowsHide: true,
  })
  if (result.status !== 0) return []
  let rows
  try { rows = JSON.parse(String(result.stdout ?? "").trim() || "[]") } catch { return [] }
  if (!Array.isArray(rows)) rows = [rows]
  const lowerRoot = root.toLowerCase()
  return rows.filter((row) => typeof row.ExecutablePath === "string" && row.ExecutablePath.toLowerCase().startsWith(lowerRoot))
}

async function startDaemonLeg(ctx) {
  const load = (relative) => import(pathToFileURL(path.join(DIST_SMBOT, relative)).href)
  const [{ startDaemonListener }, { AcpSecretStore }] = await Promise.all([
    load("agent/acp/daemon-listener.js"),
    load("agent/acp/secrets.js"),
  ])
  const AcpRegistry = ctx.mod.AcpRegistry
  if (process.platform !== "win32") throw new Error("Daemon 只支持 Windows")
  if (!existsSync(DAEMON_EXE)) throw new Error(`未找到 Daemon 产物：${DAEMON_EXE}（先执行 npm run build:daemon）`)
  const releaseFile = path.join(DAEMON_RELEASE_DIR, "release.json")
  if (!existsSync(releaseFile)) throw new Error(`未找到 Daemon 发布清单：${releaseFile}`)
  const pipe = controlPipeName()
  if (await pipeListening(pipe)) {
    throw new Error(`本 Windows 账号已有 Daemon 在运行（控制管道 ${pipe} 被占用，单实例锁生效）。` +
      "按约定不杀正式进程、不绕锁：请先停掉正式 Daemon 或换一个 Windows 账号，再用 --daemon 重试；" +
      "只想验收数字员工聊天可去掉 --daemon（真实 ZCode 仍会运行）。")
  }
  // 与 Daemon 的运行时定位同口径预检：zcode-acp-server 与其能拉起的 ZCode 桌面入口都要能找到。
  const doctor = await runProcess(DAEMON_EXE, ["doctor"], {
    env: { ...process.env, SMBOT_DAEMON_HOME: path.join(ctx.baseDir, "daemon-home") }, timeoutMs: 120_000,
  }).catch((error) => ({ code: -1, stdout: "", stderr: String(error) }))
  log("Daemon", `doctor 退出码 ${doctor.code}：${doctor.stdout.replace(/\r?\n/g, " / ").slice(0, 400)}`)
  const zcodeLine = doctor.stdout.split(/\r?\n/).find((line) => line.trim().startsWith("zcode:")) ?? ""
  if (!zcodeLine.includes("已安装")) {
    throw new Error(`Daemon 定位不到 ZCode 运行时（doctor：${zcodeLine || "无输出"}）。` +
      "请确认已 npm install -g zcode-acp-server 并打开过 ZCode 桌面端，或改用默认（不经 Daemon）路径。")
  }

  const registry = new AcpRegistry(ctx.configDir)
  const plainProtector = { protect: (key) => key, unprotect: (blob) => blob }
  const secrets = new AcpSecretStore(ctx.configDir, { key: Buffer.alloc(32, 7), protector: plainProtector })
  const port = await pickPort("SMBOT_ZCODE_PREVIEW_DAEMON_PORT", ctx.taken, ctx.forbidden)
  ctx.daemonPort = port
  const listener = await startDaemonListener({
    registry,
    secrets,
    protector: plainProtector,
    listen: { host: "127.0.0.1", port, publicUrl: `ws://127.0.0.1:${port}`, secure: false, releaseDir: DAEMON_RELEASE_DIR },
    downloadOrigin: `http://127.0.0.1:${ctx.ports.admin}`,
    tls: null,
  })
  ctx.daemon = {
    listener,
    registry,
    service: listener.service,
    home: path.join(ctx.baseDir, "daemon-home"),
    async stop() {
      try {
        await runProcess(DAEMON_EXE, ["stop"], {
          env: { ...process.env, SMBOT_DAEMON_HOME: ctx.daemon.home }, timeoutMs: 60_000,
        })
      } catch (error) {
        log("Daemon", `stop 未成功（继续清理）：${error instanceof Error ? error.message : String(error)}`)
      }
      for (const row of processesUnder(ctx.daemon.home)) {
        try { process.kill(row.ProcessId, "SIGKILL") } catch { /* 进程可能已退出 */ }
      }
      await listener.close().catch(() => undefined)
      ctx.daemon = null
    },
  }
  log("Daemon", `接入监听 ws://127.0.0.1:${port}/api/daemon/ws（明文回环，仅自测），数据目录 ${ctx.daemon.home}`)
  // 注册表必须是同一个实例：startServers 的 acpDaemon 与 loader 的 registry 共用节点代次与工作区。
  ctx.registry = registry
  return registry
}

async function pairDaemon(ctx, client) {
  const pairing = await client.request("POST", "/api/admin/acp/hosts/pairing", { hostId: HOST_ID })
  if (!pairing?.pairingCode) throw new Error("平台未返回配对码")
  log("Daemon", `已生成配对码（电脑 ${HOST_ID}），开始真实 install 配对`)
  const install = await runProcess(DAEMON_EXE, [
    "install",
    "--server", `ws://127.0.0.1:${ctx.daemonPort}`,
    "--pair", pairing.pairingCode,
    "--no-autostart",
    "--yes",
  ], {
    env: { ...process.env, SMBOT_DAEMON_HOME: ctx.daemon.home },
    timeoutMs: 180_000,
  })
  log("Daemon", `install 退出码 ${install.code}：${(install.stdout || install.stderr).replace(/\r?\n/g, " / ").slice(0, 500)}`)
  if (install.code !== 0) throw new Error(`Daemon 安装/配对失败：${install.stderr || install.stdout}`)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const view = ctx.daemon?.service.nodeViews(ctx.daemon.registry.workspace.read().hosts)[HOST_ID]
    if (view?.state === "online") {
      log("Daemon", `电脑已上线（Daemon ${view.daemonVersion ?? "-"}，${view.computerName ?? "-"}）`)
      return
    }
    await sleep(300)
  }
  throw new Error("等待 Daemon 上线超时（60 秒）；请检查本次临时目录下的 daemon.log")
}

// ── HTTP 客户端（真实 Cookie 登录） ────────────────────────────────────────────

function makeClient(base) {
  let cookie = ""
  const origin = base
  async function raw(method, apiPath, body) {
    const response = await fetch(new URL(apiPath, base), {
      method,
      headers: {
        "content-type": "application/json",
        origin,
        ...(cookie ? { cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json = {}
    try { json = text ? JSON.parse(text) : {} } catch { json = { raw: text } }
    return { response, json, text }
  }
  return {
    get cookie() { return cookie },
    async login(username, password) {
      const { response, json } = await raw("POST", "/api/auth/login", { username, password })
      if (!response.ok) throw new Error(`登录失败（${username}）：HTTP ${response.status} ${json.error ?? ""}`)
      const setCookies = typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie") ?? ""]
      const session = setCookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("smbot_session="))
      if (!session) throw new Error("登录响应没有下发会话 Cookie")
      cookie = session
      const me = await raw("GET", "/api/auth/me")
      if (!me.response.ok) throw new Error(`登录后读取身份失败：HTTP ${me.response.status}`)
      return me.json.user ?? me.json
    },
    async request(method, apiPath, body) {
      const { response, json, text } = await raw(method, apiPath, body)
      if (!response.ok) throw new Error(`${method} ${apiPath} → HTTP ${response.status}：${json.error ?? text.slice(0, 200)}`)
      return json
    },
  }
}

// ── 数字员工对话驱动 ───────────────────────────────────────────────────────────

const CONVERSATIONS = "/api/admin/digital-employee/conversations"

/**
 * 结构化自检固定用两个合成选项：颜色=蓝色、尺寸=大号。
 * 选项文案由真实 ZCode 提供，脚本按语义（题目标题/描述 + 候选文案）选中并回填，
 * 之后必须核对最终回复里同时出现这两个被选中的答案，才算模型真的消费了回答。
 */
const STRUCTURED_CHOICES = {
  color: { preferred: "蓝色", question: /颜色|色彩|color/i, option: /蓝色|^蓝$|blue/i },
  size: { preferred: "大号", question: /尺寸|尺码|大小|size/i, option: /大号|大码|^l$|large/i },
}

/** 按题目标题/描述判断这道题是不是「颜色」「尺寸」两类合成选项之一。 */
function questionChoiceKind(question) {
  const text = `${question.id ?? ""} ${question.label ?? ""} ${question.description ?? ""}`
  if (STRUCTURED_CHOICES.color.question.test(text)) return "color"
  if (STRUCTURED_CHOICES.size.question.test(text)) return "size"
  return null
}

/**
 * ZCode 的 AskUserQuestion 经 ACP 表单转发时，每道题会生成两个字段：下拉选择 `q_<i>` 和一个
 * 「或输入自定义值」的伴随文本字段 `q_<i>_other`，而解析时非空的伴随文本会覆盖下拉选择。
 * 自检必须把伴随文本留空，否则模型收到的答案会被改写成空/通用文本（实测会变成「已确认」）。
 */
function isCompanionField(question) {
  const id = String(question.id ?? "")
  const label = String(question.label ?? "")
  return /_other$/.test(id) || label.startsWith("↳") ||
    /custom value|overrides the selection|combined with the selection/i.test(label)
}

/**
 * 生成某一题的合成答案，并回传这道题对应的语义选项（kind/label/value）。
 * 颜色/尺寸题：有候选时优先选「蓝色」「大号」，没有候选的文本题直接答这两个值；
 * 其余题保持原来的通用合法答案（多选按 minItems 取够数量，数值/布尔按类型）。
 * 伴随自定义文本字段一律留空，让下拉选择成为模型实际收到的答案。
 */
function answerForQuestion(question) {
  if (isCompanionField(question)) return { values: [""], chosen: null }
  const kind = questionChoiceKind(question)
  if (Array.isArray(question.options) && question.options.length > 0) {
    const wanted = question.multiSelect ? Math.max(1, Number(question.minItems ?? 1)) : 1
    const preferred = kind === null ? null : question.options.find((option) =>
      STRUCTURED_CHOICES[kind].option.test(String(option.label ?? "")) || STRUCTURED_CHOICES[kind].option.test(String(option.value ?? ""))) ?? null
    const values = preferred
      ? [preferred.value, ...question.options.filter((option) => option !== preferred).slice(0, Math.max(0, wanted - 1)).map((option) => option.value)]
      : question.options.slice(0, Math.max(1, Math.min(wanted, question.options.length))).map((option) => option.value)
    const chosen = preferred
      ? { kind, label: String(preferred.label ?? preferred.value), value: String(preferred.value) }
      : kind === null
        ? null
        : { kind, label: String(question.options[0].label ?? question.options[0].value), value: String(question.options[0].value) }
    return { values, chosen }
  }
  if (kind !== null) {
    const preferred = STRUCTURED_CHOICES[kind].preferred
    return { values: [preferred], chosen: { kind, label: preferred, value: preferred } }
  }
  if (question.type === "boolean") return { values: ["true"], chosen: null }
  if (question.type === "number") {
    const minimum = typeof question.minimum === "number" ? question.minimum : 1
    const maximum = typeof question.maximum === "number" ? question.maximum : minimum
    const value = Math.min(Math.max(1, minimum), maximum)
    return { values: [String(Number.isFinite(value) ? value : 1)], chosen: null }
  }
  const minimum = typeof question.minLength === "number" ? question.minLength : 0
  let text = "已确认"
  while (text.length < minimum) text += "确认"
  if (typeof question.maxLength === "number") text = text.slice(0, question.maxLength)
  return { values: [text], chosen: null }
}

/**
 * 发送一条消息并等到本轮结束。cursor 从「发送前的最新事件」开始，避免重放历史；
 * 结构化 ASK 出现时按问题形状给出合法答案，再继续等到会话回到空闲。
 * choices 汇总本次实际提交的颜色/尺寸选项，供调用方核对模型的最终回复。
 */
async function runTurn(ctx, client, conversationId, text, options = {}) {
  const begin = await client.request("GET", `${CONVERSATIONS}/${conversationId}/events?after=latest`)
  let cursor = begin.lastEventId
  const sent = await client.request("POST", `${CONVERSATIONS}/${conversationId}/messages`, {
    clientMessageId: randomUUID(),
    text,
  })
  const assistant = new Map()
  const asks = []
  const choices = []
  const errors = []
  const answered = new Set()
  const deadline = Date.now() + TURN_TIMEOUT_MS
  while (Date.now() < deadline) {
    const page = await client.request("GET", `${CONVERSATIONS}/${conversationId}/events?after=${cursor}`)
    cursor = page.lastEventId
    for (const event of page.events ?? []) {
      if (event.type === "message" && event.message?.role === "assistant") assistant.set(event.message.id, event.message)
      if (event.type === "error") errors.push(event.error)
      if (event.type === "ask" && event.ask) {
        asks.push(event.ask)
        if (options.answerAsks !== false && !answered.has(event.ask.id)) {
          answered.add(event.ask.id)
          const answers = []
          for (const question of event.ask.questions ?? []) {
            const answer = answerForQuestion(question)
            answers.push(answer.values)
            if (answer.chosen && !choices.some((choice) => choice.kind === answer.chosen.kind)) choices.push(answer.chosen)
          }
          log("自检", `收到结构化追问（${answers.length} 个字段）：` + (event.ask.questions ?? []).map((question, index) => {
            const value = answers[index].join("/") || "（空）"
            const options = Array.isArray(question.options) && question.options.length > 0
              ? `[${question.options.map((option) => option.label ?? option.value).join("/")}]`
              : ""
            return `${question.id}:${question.label ?? ""}${options}=${value}`
          }).join("；"))
          try {
            await client.request("POST", `${CONVERSATIONS}/${conversationId}/asks/${event.ask.id}/answer`, { answers })
          } catch (error) {
            log("自检", `提交答案未成功：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }
    const last = [...assistant.values()].at(-1)
    if (page.status === "idle" && last && last.status !== "running") {
      return {
        userMessage: sent.message,
        assistant: last,
        asks,
        choices,
        errors,
        timedOut: false,
      }
    }
    if (!page.hasMore) await sleep(400)
  }
  const last = [...assistant.values()].at(-1)
  return { userMessage: sent.message, assistant: last ?? null, asks, choices, errors, timedOut: true }
}

// ── 自检 ───────────────────────────────────────────────────────────────────────

const checks = []
function record(name, result, detail) {
  checks.push({ name, result, detail })
  log("结果", `${result}  ${name}${detail ? `：${detail}` : ""}`)
}

function textOf(turn) {
  return String(turn.assistant?.text ?? "")
}

async function selfCheck(ctx, client) {
  const me = await client.login(MEMBER_USER, MEMBER_PASSWORD)
  record("合成成员真实 Cookie 登录", me?.username === MEMBER_USER ? "PASS" : "FAIL", `身份 ${me?.username ?? "-"}`)

  const agents = await client.request("GET", "/api/admin/digital-employee/agents")
  const agent = (agents.agents ?? []).find((item) => item.id === AGENT_ID)
  record("可用助手只含本人助手", agent ? "PASS" : "FAIL", `agents=${(agents.agents ?? []).map((item) => item.id).join(",")}`)
  if (!agent) return

  // 1) 普通聊天
  const conversationA = (await client.request("POST", CONVERSATIONS, { agentId: AGENT_ID, title: "ZCode 自检·会话一" })).conversation
  const first = await runTurn(ctx, client, conversationA.id, `请只回复六个字符，不要解释：${RECALL_TOKEN}`)
  const firstText = textOf(first)
  record("普通聊天：真实 ZCode 回复", !first.timedOut && first.assistant?.status === "complete" && firstText.length > 0 ? "PASS" : "FAIL",
    `${first.assistant?.status ?? "无回复"}${first.timedOut ? "（超时）" : ""} 文本=${firstText.replace(/\s+/g, " ").slice(0, 80)}`)

  // 2) 同会话续聊：上一轮的口令只存在于 Agent 会话上下文里，新会话不可能知道。
  const follow = await runTurn(ctx, client, conversationA.id, "上一条你回复的内容是什么？请原样重复，不要解释。")
  const followText = textOf(follow)
  if (firstText.includes(RECALL_TOKEN)) {
    const kept = followText.includes(RECALL_TOKEN)
    record("同会话续聊：上下文仍在同一会话", kept ? "PASS" : "FAIL",
      `上一轮=${firstText.replace(/\s+/g, " ").slice(0, 40)}；续聊=${followText.replace(/\s+/g, " ").slice(0, 60)}`)
  } else {
    record("同会话续聊：上下文仍在同一会话", "SKIP", "首轮未按口令回复，续聊无法判定")
  }

  // 3) 多会话：同一助手再开一个会话，消息与事件互不串线。
  const conversationB = (await client.request("POST", CONVERSATIONS, { agentId: AGENT_ID, title: "ZCode 自检·会话二" })).conversation
  const second = await runTurn(ctx, client, conversationB.id, "你好，这是另一个独立会话。请只回复四个字：会话二好")
  record("多会话：第二个会话可独立对话", !second.timedOut && second.assistant?.status === "complete" ? "PASS" : "FAIL",
    `回复=${textOf(second).replace(/\s+/g, " ").slice(0, 60)}`)

  const messagesA = (await client.request("GET", `${CONVERSATIONS}/${conversationA.id}/messages`)).messages ?? []
  const messagesB = (await client.request("GET", `${CONVERSATIONS}/${conversationB.id}/messages`)).messages ?? []
  const isolated = messagesB.every((message) => message.conversationId === conversationB.id)
    && !messagesB.some((message) => message.text.includes(RECALL_TOKEN))
    && messagesA.some((message) => message.text.includes(RECALL_TOKEN))
  record("多会话：消息按会话隔离且各自持久", isolated && messagesA.length >= 4 && messagesB.length >= 2 ? "PASS" : "FAIL",
    `会话一 ${messagesA.length} 条、会话二 ${messagesB.length} 条`)
  const listed = await client.request("GET", CONVERSATIONS)
  const ids = new Set((listed.conversations ?? []).map((item) => item.id))
  record("会话列表包含两个会话", ids.has(conversationA.id) && ids.has(conversationB.id) ? "PASS" : "FAIL",
    `conversations=${(listed.conversations ?? []).length}`)

  // 4) 结构化追问：必须真的出现 ASK，且必须核对最终回复同时包含所选的「蓝色」「大号」。
  //    未发起 ASK 记 FAIL（不再计为成功）；ASK 出现但拿不到颜色/尺寸两类选项、或回复没消费答案，同样 FAIL。
  const structured = await runTurn(ctx, client,
    conversationA.id,
    "请调用 AskUserQuestion 工具，一次向我提两个单选题：第 1 题标题必须包含「颜色」，选项为「红色」和「蓝色」；" +
    "第 2 题标题必须包含「尺寸」，选项为「小号」和「大号」。请等我回答后，用一句话原样复述我选中的颜色和尺寸（格式：颜色=…，尺寸=…）。")
  const color = structured.choices.find((choice) => choice.kind === "color")
  const size = structured.choices.find((choice) => choice.kind === "size")
  const finalText = textOf(structured)
  const mentions = (choice) => {
    const hay = finalText.toLowerCase()
    return [choice.label, choice.value].map((value) => String(value ?? "").trim().toLowerCase())
      .some((token) => token.length > 0 && hay.includes(token))
  }
  const summary = `颜色=${color?.label ?? "未选"}、尺寸=${size?.label ?? "未选"}；最终回复=${finalText.replace(/\s+/g, " ").slice(0, 100)}`
  if (structured.asks.length === 0) {
    record("结构化追问：真实 ZCode 表单问答", "FAIL",
      `本轮未发起 AskUserQuestion（${structured.timedOut ? "等待超时" : "正常结束"}），不能记为成功`)
  } else if (!color || !size) {
    record("结构化追问：真实 ZCode 表单问答", "FAIL",
      `ASK 出现但未同时提供可选的「颜色」「尺寸」问题（已答 ${structured.choices.length} 类）`)
  } else if (structured.timedOut || structured.assistant?.status !== "complete") {
    record("结构化追问：真实 ZCode 表单问答", "FAIL",
      `回答后本轮未正常结束（${structured.assistant?.status ?? "无回复"}）；${summary}`)
  } else if (!mentions(color) || !mentions(size)) {
    record("结构化追问：真实 ZCode 表单问答", "FAIL", `最终回复未同时包含所选答案；${summary}`)
  } else {
    record("结构化追问：真实 ZCode 表单问答", "PASS", `最终回复已同时包含所选答案；${summary}`)
  }

  // 5) 错误码不出现本轮以外的异常。
  const errors = [first, follow, second, structured].flatMap((turn) => turn.errors)
  record("本轮事件流无错误事件", errors.length === 0 ? "PASS" : "FAIL", errors.join("；").slice(0, 200))
}

// ── 主流程 ─────────────────────────────────────────────────────────────────────

async function loadModules() {
  const load = (relative) => import(pathToFileURL(path.join(DIST_SMBOT, relative)).href)
  const [stdio, launch, registry, workspace, auth, token, paths, policy, loader, server, ports] = await Promise.all([
    load("agent/acp/stdio.js"),
    load("agent/acp/launch.js"),
    load("agent/acp/registry.js"),
    load("agent/acp/workspace.js"),
    load("admin/auth.js"),
    load("admin/token.js"),
    load("paths.js"),
    load("acl/access-policy.js"),
    load("config/loader.js"),
    load("http/server.js"),
    load("config/ports.js"),
  ])
  return {
    AcpConnection: stdio.AcpConnection,
    planSession: launch.planSession,
    AcpRegistry: registry.AcpRegistry,
    parseWorkspace: workspace.parseWorkspace,
    serializeWorkspace: workspace.serializeWorkspace,
    WORKSPACE_VERSION: workspace.WORKSPACE_VERSION,
    ACP_WORKSPACE_FILE: workspace.ACP_WORKSPACE_FILE,
    AuthService: auth.AuthService,
    loadOrCreateToken: token.loadOrCreateToken,
    runtimeDataPath: paths.runtimeDataPath,
    emptyAccessPolicy: policy.emptyAccessPolicy,
    validateAccessPolicy: policy.validateAccessPolicy,
    ConfigLoader: loader.ConfigLoader,
    startServers: server.startServers,
    PRODUCTION_PORTS: ports.PRODUCTION_PORTS,
  }
}

async function main() {
  scrubInheritedEnv()
  if (!existsSync(path.join(DIST_SMBOT, "admin", "digital-employee.js"))) {
    throw new Error("dist 里没有数字员工产物，请先在仓库根目录执行 npm run build")
  }
  if (!existsSync(path.join(WEB_DIR, "index.html"))) {
    throw new Error("未找到候选前端产物 dist/web，请先在仓库根目录执行 npm run build")
  }
  const acpServer = locateAcpServer(ARGS.acpServer)
  if (!acpServer) throw new Error("未找到 zcode-acp-server（先 npm install -g zcode-acp-server，或用 --acp-server 指定 dist/cli.js）")
  const zcodeBin = locateZcodeBin(ARGS.zcodeBin)
  if (!zcodeBin) throw new Error("未找到 ZCode 桌面入口（resources/glm/zcode.cjs）。请打开 ZCode 桌面端，或用 --zcode-bin 指定")

  const mod = await loadModules()
  const forbidden = new Set([mod.PRODUCTION_PORTS.ws, mod.PRODUCTION_PORTS.callback, mod.PRODUCTION_PORTS.admin, 3111])
  const taken = new Set()
  const baseDir = mkdtempSync(path.join(os.tmpdir(), BASE_PREFIX))
  cleanupOnFailure = () => {
    if (KEEP_DATA) return
    try { rmSync(baseDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* 尽力而为 */ }
  }
  const workDir = path.join(baseDir, "workspace")
  mkdirSync(workDir, { recursive: true })
  mkdirSync(path.join(baseDir, "logs"), { recursive: true })
  const stopFile = process.env.SMBOT_ZCODE_PREVIEW_STOP_FILE?.trim() || path.join(baseDir, "STOP")
  if (existsSync(stopFile)) throw new Error(`停止文件已存在，请先删除后再启动：${stopFile}`)

  const ctx = {
    mod, baseDir, workDir, acpServer, zcodeBin, stopFile,
    taken, forbidden, ports: null, configDir: null, registry: null, daemon: null, daemonPort: 0,
  }
  const ui = await pickPort("SMBOT_ZCODE_PREVIEW_UI_PORT", taken, forbidden)
  const admin = await pickPort("SMBOT_ZCODE_PREVIEW_ADMIN_PORT", taken, forbidden)
  const callback = await pickPort("SMBOT_ZCODE_PREVIEW_CALLBACK_PORT", taken, forbidden)
  ctx.ports = { host: "127.0.0.1", callback, admin, ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" }

  log("预览", `基目录 ${baseDir}`)
  log("ZCode", `acp=${acpServer}`)
  log("ZCode", `入口=${zcodeBin}${ARGS.model ? ` 模型=${ARGS.model}` : "（默认模型）"}`)

  const seeded = await seedBase(ctx)
  ctx.configDir = seeded.configDir
  let registry
  if (ARGS.daemon) {
    registry = await startDaemonLeg(ctx)
  } else {
    registry = new mod.AcpRegistry(ctx.configDir, makeLocalOpener(ctx))
    ctx.registry = registry
  }
  registry.isAdminOwner = (ownerId) => seeded.auth.isAdminOwner(ownerId)

  const loader = new mod.ConfigLoader(baseDir, undefined, registry)
  loader.load()
  const catalog = registry.catalog()
  const agent = catalog.agents.get(AGENT_ID)
  if (catalog.status !== "ready" || !agent) throw new Error(`合成助手工作区无效（${catalog.status}）`)
  if (agent.ownerId !== seeded.memberId) throw new Error("合成助手未归属合成成员")
  if (agent.offline) throw new Error("合成助手处于离线状态（Daemon 未上线）")

  const servers = await mod.startServers({
    ports: ctx.ports,
    webDir: WEB_DIR,
    admin: {
      baseDir,
      loader,
      token: mod.loadOrCreateToken(seeded.configDir, {}),
      ports: ctx.ports,
      startedAt: new Date(),
      env: {},
      auth: seeded.auth,
      hostDiagnostics: false,
      dataMode: "isolated",
      accessPolicy: () => loader.accessPolicy(),
      agentBackend: "acp",
      overviewRuntime: {
        gateway: () => ({ enabled: false, connected: false, authenticated: false }),
        agent: () => ({ backend: "acp" }),
      },
      ...(ctx.daemon ? { acpDaemon: ctx.daemon.service } : {}),
    },
    callback: { disabled: true },
    // 上游用替身：不读取任何真实地址，也不发往任何真实账号。
    xiaolubanUpstream: async () => "accepted",
  })

  let stopping = false
  const shutdown = async (code = 0) => {
    if (stopping) return
    stopping = true
    log("预览", "开始优雅退出（只影响本次临时实例，不碰正式进程）")
    let failure = null
    try {
      if (ctx.daemon) await ctx.daemon.stop()
    } catch (error) {
      log("Daemon", `关闭 Daemon 时出错（继续清理）：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await servers.close()
    } catch (error) {
      log("预览", `关闭监听时出错（继续清理）：${error instanceof Error ? error.message : String(error)}`)
    }
    // ACP 进程树必须收干净：ZCode 适配器与它拉起的 app-server 会以临时目录里的会话目录为 cwd，
    // 进程还在时 Windows 不允许删除该目录。先等平台的关闭链把子进程收掉，再强杀剩下的进程树。
    await reapChildren(6000)
    await sleep(300)
    if (!KEEP_DATA) {
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        try {
          rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
          failure = null
          break
        } catch (error) {
          failure = error
          await sleep(800)
        }
      }
      if (failure === null) log("预览", "已删除本次临时目录")
      else log("预览", `临时目录未删除（${baseDir}）：${failure instanceof Error ? failure.message : String(failure)}`)
    } else {
      log("预览", `已按 SMBOT_ZCODE_PREVIEW_KEEP_DATA=1 保留临时目录 ${baseDir}`)
    }
    process.exit(code)
  }
  process.on("SIGINT", () => void shutdown(0))
  process.on("SIGTERM", () => void shutdown(0))
  const watcher = setInterval(() => {
    if (!stopping && existsSync(stopFile)) {
      log("预览", `检测到停止文件 ${stopFile}，开始优雅退出`)
      void shutdown(0)
    }
  }, 500)
  watcher.unref()

  const client = makeClient(`http://127.0.0.1:${admin}`)
  // 启动即做一次真实登录，尽早暴露账号或路由问题；自检模式随后继续跑聊天。
  const me = await client.login(MEMBER_USER, MEMBER_PASSWORD)
  log("预览", `合成成员登录成功：${me?.username ?? MEMBER_USER}（${me?.role ?? "user"}）`)

  if (ARGS.daemon) await pairDaemon(ctx, client)

  if (ARGS.selfCheck) {
    try {
      await selfCheck(ctx, client)
    } catch (error) {
      record("自检执行", "FAIL", error instanceof Error ? error.message : String(error))
    }
    const failed = checks.filter((item) => item.result === "FAIL")
    console.log("")
    console.log("================ 自检结果 ================")
    for (const item of checks) console.log(`  ${item.result.padEnd(4)} ${item.name}${item.detail ? `：${item.detail}` : ""}`)
    console.log(`  合计 ${checks.length} 项：PASS ${checks.filter((i) => i.result === "PASS").length}、` +
      `SKIP ${checks.filter((i) => i.result === "SKIP").length}、FAIL ${failed.length}`)
    console.log("==========================================")
    await shutdown(failed.length === 0 ? 0 : 1)
    return
  }

  console.log("")
  console.log("============================================================")
  console.log("  数字员工 · 真实 ZCode 预览（合成数据，绝不触碰 3111/4080-4082）")
  console.log(`  浏览器打开：http://localhost:${ui}/digital-employee`)
  console.log(`  登录（普通成员）：${MEMBER_USER} / ${MEMBER_PASSWORD}`)
  console.log(`  登录（管理员，回 /admin/users）：admin / ${ADMIN_PASSWORD}`)
  console.log(`  助手：${AGENT_NAME}（${AGENT_ID}，真实 ZCode${ARGS.model ? `，模型 ${ARGS.model}` : "，默认模型"}）`)
  console.log(`  管理 API：http://127.0.0.1:${admin}/api/admin/health`)
  console.log(`  停止文件：${stopFile}`)
  console.log(`  停止方式：创建上面的文件（0.5 秒内优雅退出），或本终端 Ctrl+C`)
  console.log(`  退出后${KEEP_DATA ? "保留" : "删除"}本次临时目录；保留请设 SMBOT_ZCODE_PREVIEW_KEEP_DATA=1`)
  console.log(`  基目录：${baseDir}`)
  console.log(`  ZCode ACP：${acpServer}`)
  console.log(`  ZCode 入口：${zcodeBin}`)
  if (ctx.daemon) console.log(`  Daemon：ws://127.0.0.1:${ctx.daemonPort}/api/daemon/ws（临时数据目录 ${ctx.daemon.home}）`)
  else console.log("  Daemon：未启用（默认路径在本机直接拉起真实 ZCode；--daemon 需要单实例锁空闲）")
  console.log("  首次回复通常需要 10-30 秒（真实模型），期间页面显示运行中。")
  console.log("============================================================")
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  if (cleanupOnFailure) cleanupOnFailure()
  process.exit(1)
})
