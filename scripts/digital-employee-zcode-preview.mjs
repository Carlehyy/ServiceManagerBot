#!/usr/bin/env node
/**
 * 真实 Agent 的数字员工预览与自检（可同时覆盖 zcode / codeagent / deepseek 三个预设；独立夹具，
 * 不改动 acp-preview.ts / fake-acp.mjs / 生产代码）。
 *
 * 目的：用真实 startServers + 合成普通成员真实 Cookie 登录 + 数字员工 Web API + 本机真实 Agent 进程，
 * 验证普通聊天、同会话续聊、多会话隔离与结构化追问；提供可直接在浏览器验收 /digital-employee 的预览入口，
 * 并支持用「停止文件」优雅退出（沿用 acp-preview.ts 的约定）。
 *
 * 用法（仓库根目录，先 npm run build 生成 dist/web；Daemon 路径另需 npm run build:daemon）：
 *   node scripts/digital-employee-zcode-preview.mjs                          # 预览（默认只种入 zcode 预设的助手）
 *   node scripts/digital-employee-zcode-preview.mjs --presets zcode,codeagent,deepseek
 *   node scripts/digital-employee-zcode-preview.mjs --presets all --self-check   # 逐个预设跑真实自检后退出
 *   node scripts/digital-employee-zcode-preview.mjs --daemon                 # 真实 Daemon + 真实 Agent（单实例锁空闲时才可用）
 * 可选参数：--presets <列表>  --zcode-bin <zcode.cjs>  --acp-server <zcode-acp-server/dist/cli.js>
 *           --model <模型ID>（只对 zcode 生效）  --turn-timeout-seconds <秒>  --help
 *
 * ── 预设与启动计划（与正式 Daemon 拉起这些预设的方式一致）─────────────────────────
 * 非 zcode 预设的「可执行文件定位 → 参数 → 环境变量」不在这里重写：直接 import Daemon 自己的
 * apps/smbot-daemon/src/agent-scripts.ts（Node 22.18+ 原生擦除类型），执行 where 逻辑用的同一段
 * PowerShell（windowsResolveCommand），再按 Daemon 的 rpc.buildLaunch 语义翻译：
 *   zcode     node.exe <zcode-acp-server>/dist/cli.js server        env: ZCODE_BIN=<resources/glm/zcode.cjs>
 *   codeagent <安装根>/bin/codeagentcli.exe --acp                   env: CLI_INSTALL_DIR、证书存在时 NODE_EXTRA_CA_CERTS/SSL_CERT_FILE、清空四个代理变量
 *   deepseek  "<桌面端>/DeepSeek Harness.exe" --require <shim> <dsh bin.js> --dsh-path <app.asar>/dsh
 *                                                                   env: ELECTRON_RUN_AS_NODE=1
 * 进程工作目录与 Daemon 的 stream cwd 同口径：助手自己的 cwd（本次落在临时目录）。不受 Node 类型擦除
 * 支持的运行环境会明确报错，不会改成猜测的命令行。
 *
 * ── --self-check 的口径（每个预设独立记账：PASS / FAIL / UNSUPPORTED）──────────────
 * 每个选中的预设都跑：真实 Cookie 登录后的助手列表检查、普通聊天（真实回复）、同会话续聊（能引用上一轮）、
 * 第二个会话的消息隔离与持久、结构化追问，并记录该预设 initialize 返回的 agentCapabilities 与实际
 * 出现过的 session/request_permission 次数（在传输层抓原始帧，平台不转存这两项）。
 * 为控制真实模型额度：每个预设整轮自检只发 3 条真实提示词（首轮口令 → 续聊 → 第二会话里的结构化追问）。
 *
 * 结构化追问的判定（三个预设同一套提示词，要求模型用提问工具一次问两个单选题：颜色 红/蓝、尺寸 小/大）：
 *   PASS         真实出现 elicitation/create，问答完成后本轮正常结束，且最终回复按所选答案作答
 *                （「颜色=蓝色，尺寸=大号」这类关键词-答案同句出现；罗列候选不算）。
 *   FAIL（缺陷） elicitation/create 确实发出但平台没转成 ASK 事件、ASK 里没有颜色/尺寸选项、提交答案失败、
 *                本轮超时/未正常结束、或最终回复没有按所选项作答。
 *   UNSUPPORTED  该预设的 Agent 根本没有 elicitation 能力迹象：initialize 未声明 elicitation 且全程没出现
 *                elicitation/create；或只发 session/request_permission（权限请求，平台按约定回 cancelled）。
 * UNSUPPORTED 绝不记成 PASS；也不为凑 PASS 放宽判定。
 * 另有一个跨预设的坑（不是平台缺陷，是自检必须绕开的表单语义）：ZCode 与 DeepSeek 的提问工具都会额外生成
 * 一个「自定义值 / Other」伴随字段（`q_<i>_other`、`question_<i>_custom`），该字段非空时 Agent 会丢弃同题
 * 的下拉选择（DeepSeek 的 answerFromElicitation 就是 `selected: custom.length > 0 ? [] : selected`）。
 * 自检对这类伴随字段一律留空，只提交显式选项，否则模型看到的是「都没有选中」。
 *
 * 隔离保证：
 * - 基目录、配置、账号、会话库、数字员工库、出站/日志全部落在 os.tmpdir()/smbot-zcode-preview-*；
 *   不读写仓库 eabot_config/ 与现网 data/，host 一律 127.0.0.1，端口动态分配并拒绝 3111/4080-4082。
 * - 启动前清除本进程继承的全部 SMBOT_* 环境（不继承真实网关/上游/端口配置）；不创建 GatewayClient，不连网关；
 *   不注入真实管理员 Bearer 之外的任何真实凭据，Bearer 只在临时目录随机生成。
 * - 真实 Agent 由本脚本按上面的启动计划在本机直接拉起，只走 stdio，不触网关、不占 Daemon 单实例锁。
 * - --daemon 只在本 Windows 账号的单实例锁空闲时运行：先探测正式 Daemon 的控制管道，占用则直接拒绝，不杀正式进程、
 *   不绕锁。Daemon 数据目录经 SMBOT_DAEMON_HOME 重定向到本次临时目录，安装带 --no-autostart（不写自启动项）。
 * - 预览退出（Ctrl+C / 停止文件）后先关连接、再按进程树收尾本次拉起的全部子进程，核对无残留
 *   （zcode-acp-server / codeagent / deepseek 相关）后删除本次临时目录；SMBOT_ZCODE_PREVIEW_KEEP_DATA=1 保留目录。
 *
 * 固定合成凭证（只存在于临时目录的账号库）：
 *   普通成员 h00950001 / zcode-preview-member（浏览器验收请用它登录，/digital-employee 只看自己的助手）
 *   管理员 admin / zcode-preview-admin（会按既有设计回到 /admin/users）
 * 停止文件：默认 <基目录>/STOP，可用 SMBOT_ZCODE_PREVIEW_STOP_FILE 指定；创建后 0.5 秒内优雅退出。
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, "..")
const DIST_ROOT = path.join(REPO_ROOT, "dist")
const DIST_SMBOT = path.join(DIST_ROOT, "smbot")
const WEB_DIR = path.join(DIST_ROOT, "web")
const DAEMON_EXE = path.join(REPO_ROOT, "apps", "smbot-daemon", "release", "smbot-daemon.exe")
const DAEMON_RELEASE_DIR = path.dirname(DAEMON_EXE)
const DAEMON_SCRIPTS = path.join(REPO_ROOT, "apps", "smbot-daemon", "src", "agent-scripts.ts")
const BASE_PREFIX = "smbot-zcode-preview-"
const SCRIPT_NAME = path.basename(fileURLToPath(import.meta.url))

/** 合成账号与资源（全部只落在临时目录）。 */
const MEMBER_USER = "h00950001"
const MEMBER_PASSWORD = "zcode-preview-member"
const ADMIN_PASSWORD = "zcode-preview-admin"
const MEMBER_NAME = "合成·数字员工"
const HOST_ID = "zcode_preview_host"
const HOST_NAME = "预览电脑（真实 Agent）"
/** 同会话续聊用的合成口令：只由助手在上一轮回答里出现，续聊时据此判断上下文是否仍在同一会话。 */
const RECALL_TOKEN = "ZQ4821"

/**
 * 三个预设：助手显示名必须能一眼区分预设；id 前缀同时决定临时工作目录与助手 ID。
 * model 留空表示用该 Agent 的默认模型（--model 只作用于 zcode：其它预设的模型清单不同）。
 */
const PRESETS = [
  { id: "zcode", label: "ZCode", agentId: "zcode_preview_agent", agentName: "ZCode 真机助手" },
  { id: "codeagent", label: "CodeAgent", agentId: "codeagent_preview_agent", agentName: "CodeAgent 真机助手" },
  { id: "deepseek", label: "DeepSeek", agentId: "deepseek_preview_agent", agentName: "DeepSeek 真机助手" },
]
const PRESET_BY_ID = new Map(PRESETS.map((preset) => [preset.id, preset]))
/** Daemon 的缺失原因码 → 中文说明（与 apps/smbot/src/agent/acp/environments.ts 的 MISSING_TEXT 同义）。 */
const MISSING_TEXT = {
  zcode: { node: "未找到 Node.js 22+", package: "未找到 zcode-acp-server（npm install -g zcode-acp-server）" },
  codeagent: { app: "未找到 CodeAgent 程序文件（<安装根>/bin/codeagentcli.exe）" },
  deepseek: {
    package: "未找到 @openma/deepseek-harness-acp（npm install -g @openma/deepseek-harness-acp）",
    desktop: "未找到 DeepSeek Harness 桌面端（需要 resources/app.asar）",
  },
}

const KEEP_DATA = process.env.SMBOT_ZCODE_PREVIEW_KEEP_DATA === "1"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** 启动中途失败时的兜底清理：只删本次新建的临时目录（KEEP_DATA 时不删）。 */
let cleanupOnFailure = null

// ── 命令行 ─────────────────────────────────────────────────────────────────────

function usage(problem, code = 2) {
  if (problem) console.error(`参数错误：${problem}`)
  console.error(`用法：
  node scripts/digital-employee-zcode-preview.mjs [--presets <列表>] [--daemon] [--self-check]
      [--zcode-bin <zcode.cjs>] [--acp-server <zcode-acp-server/dist/cli.js>]
      [--model <模型ID>] [--turn-timeout-seconds <秒>]

--presets 取 zcode / codeagent / deepseek 的逗号列表（默认 zcode；all 表示三个全选）。
不传 --self-check 时启动预览并等待停止文件（默认 <基目录>/STOP，SMBOT_ZCODE_PREVIEW_STOP_FILE 可覆盖）。
--self-check 对每个选中预设跑一遍真实自检（每个预设 3 条真实提示词），跑完自动退出。
--daemon 需要本 Windows 账号的单实例锁空闲（正式 Daemon 在运行时会被拒绝，不杀正式进程、不绕锁）。`)
  process.exit(code)
}

function parsePresetList(raw) {
  const wanted = new Set()
  for (const part of String(raw).split(",")) {
    const id = part.trim().toLowerCase()
    if (!id) continue
    if (id === "all") {
      for (const preset of PRESETS) wanted.add(preset.id)
      continue
    }
    if (!PRESET_BY_ID.has(id)) usage(`未知预设：${id}（可选 ${PRESETS.map((preset) => preset.id).join("/")} 或 all）`)
    wanted.add(id)
  }
  if (wanted.size === 0) usage("--presets 需要至少一个预设")
  // 固定按 PRESETS 顺序种入，界面与日志的次序与命令行写法无关。
  return PRESETS.filter((preset) => wanted.has(preset.id))
}

function parseArgs(argv) {
  const opts = {
    daemon: false,
    selfCheck: false,
    presets: parsePresetList(process.env.SMBOT_ZCODE_PREVIEW_PRESETS?.trim() || "zcode"),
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
    else if (flag === "--presets") opts.presets = parsePresetList(value())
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
const PRESET_LABEL = (preset) => `[${preset.label}]`

/** 只继承回环/临时目录能解释的环境：清除全部 SMBOT_*，避免误连真实网关、上游与现网端口。 */
function scrubInheritedEnv() {
  for (const key of Object.keys(process.env)) {
    // 本脚本自己的 SMBOT_ZCODE_PREVIEW_* 是操作参数（停止文件、端口、预设、ZCode 路径），不能被清掉。
    if (key.startsWith("SMBOT_") && !key.startsWith("SMBOT_ZCODE_PREVIEW_")) delete process.env[key]
  }
}

const stamp = () => new Date().toISOString().slice(11, 19)
const log = (scope, message) => console.log(`[${stamp()}] [${scope}] ${message}`)
const errorText = (error) => (error instanceof Error ? error.message : String(error))

// ── 运行时定位（真实 Agent） ───────────────────────────────────────────────────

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

/**
 * Daemon 的预设定位脚本。不复制粘贴那段 PowerShell：直接 import Daemon 的 agent-scripts.ts
 * （Node 22.18+ 原生擦除类型），保证 codeagent / deepseek 的定位规则与正式 Daemon 完全同源。
 */
let daemonScripts
async function loadDaemonScripts() {
  if (daemonScripts !== undefined) return daemonScripts
  daemonScripts = null
  if (!isFile(DAEMON_SCRIPTS)) {
    log("预设", `未找到 Daemon 的定位脚本：${DAEMON_SCRIPTS}`)
    return null
  }
  try {
    daemonScripts = await import(pathToFileURL(DAEMON_SCRIPTS).href)
  } catch (error) {
    log("预设", `无法加载 Daemon 的定位脚本（需要 Node 22.18+ 的 TypeScript 擦除支持）：${errorText(error)}`)
    return null
  }
  return daemonScripts
}

/** 与 Daemon 的 rpc.parseRuntimeFacts 同口径：marker 之间每行 key=value，路径必须是盘符或 UNC 绝对路径。 */
const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/
function parseRuntimeFacts(stdout, marker) {
  const lines = String(stdout ?? "").split(/\r?\n/)
  const start = lines.indexOf(marker)
  const end = start < 0 ? -1 : lines.indexOf(marker, start + 1)
  if (start < 0 || end < 0) return null
  let file = null
  let missing = null
  let hasZcodeBin = false
  let hasInstallDir = false
  const args = []
  const facts = { file: "", args }
  for (const line of lines.slice(start + 1, end)) {
    const at = line.indexOf("=")
    if (at < 0) return null
    const key = line.slice(0, at)
    const value = line.slice(at + 1)
    if (key === "missing") { missing = value === "" ? null : value; continue }
    if (key === "file") { if (!WINDOWS_ABSOLUTE.test(value)) return null; file = value; continue }
    if (key === "arg") { args.push(value); continue }
    if (key === "zcodebin") { hasZcodeBin = true; facts.zcodeBin = value; continue }
    if (key === "installdir") { if (!WINDOWS_ABSOLUTE.test(value)) return null; hasInstallDir = true; facts.installDir = value; continue }
    if (key === "certfile") { if (!WINDOWS_ABSOLUTE.test(value)) return null; facts.certFile = value; continue }
    if (key === "electron") { facts.electron = value === "1"; continue }
    return null
  }
  if (file === null) return { missing }
  if (!hasZcodeBin) delete facts.zcodeBin
  if (!hasInstallDir) {
    delete facts.installDir
    delete facts.certFile
  }
  facts.file = file
  return { runtime: facts }
}

/** 与 Daemon 的 locateRuntime 同口径：定位失败时带上明确原因，不猜命令行。 */
function resolveRuntimeFacts(scripts, presetId) {
  const invocation = scripts.powerShellInvocation(scripts.windowsResolveCommand(presetId))
  const result = spawnSync(invocation.file, invocation.args, {
    encoding: "utf8",
    env: { ...process.env, ...invocation.env },
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`${presetId} 运行时定位失败：PowerShell 退出码 ${result.status ?? "-"}`)
  const parsed = parseRuntimeFacts(result.stdout, scripts.WINDOWS_RESOLVE_MARKER)
  if (parsed === null) throw new Error(`${presetId} 运行时定位输出无法解析（Daemon 的 marker 不完整）`)
  if ("missing" in parsed) {
    const text = MISSING_TEXT[presetId]?.[parsed.missing ?? ""] ?? `缺少 ${parsed.missing ?? "未知组件"}`
    throw new Error(`${presetId} 未安装：${text}`)
  }
  return parsed.runtime
}

/**
 * 与 Daemon 的 rpc.buildLaunch 逐条对应（zcode 设 ZCODE_BIN；codeagent 设 CLI_INSTALL_DIR、
 * 证书存在时补 NODE_EXTRA_CA_CERTS/SSL_CERT_FILE 并清空四个代理变量；deepseek 用
 * ELECTRON_RUN_AS_NODE=1 + --require 注入 console shim，放在其它参数之前）。
 */
function buildLaunch(facts, shimFile, exists) {
  const env = {}
  const args = [...facts.args]
  if (facts.zcodeBin !== undefined) env.ZCODE_BIN = facts.zcodeBin
  if (facts.installDir !== undefined) {
    env.CLI_INSTALL_DIR = facts.installDir
    if (facts.certFile !== undefined && exists(facts.certFile)) {
      env.NODE_EXTRA_CA_CERTS = facts.certFile
      env.SSL_CERT_FILE = facts.certFile
    }
    env.HTTP_PROXY = ""
    env.HTTPS_PROXY = ""
    env.http_proxy = ""
    env.https_proxy = ""
  }
  if (facts.electron === true) {
    env.ELECTRON_RUN_AS_NODE = "1"
    args.unshift("--require", shimFile)
  }
  return { file: facts.file, args, env }
}

/** Electron 桌面端的 console shim：内容与 Daemon 写入的完全一致，只是放在本次临时目录里。 */
function ensureElectronShim(ctx, scripts) {
  const dir = path.join(ctx.baseDir, "acp")
  const file = path.join(dir, "electron-console-shim.cjs")
  mkdirSync(dir, { recursive: true })
  if (!existsSync(file)) writeFileSync(file, scripts.ELECTRON_CONSOLE_SHIM, { encoding: "utf8", mode: 0o600 })
  return file
}

/** 每个预设一个真实存在的临时工作目录：既是 session/new 的 cwd，也是 Agent 进程的 cwd（与 Daemon 同口径）。 */
function ensureWorkspaceDirs(ctx) {
  for (const preset of ctx.presets) mkdirSync(path.join(ctx.baseDir, "workspace", preset.id), { recursive: true })
}

/**
 * 三个预设的启动计划：cwd 用助手自己的工作目录（与 Daemon 的 stream cwd 同口径）。
 * zcode 保留 --zcode-bin/--acp-server 覆盖，优先值顺序：显式参数 → Daemon 定位结果 → 既有启发式。
 */
async function prepareLaunches(ctx) {
  const needDaemon = ctx.presets.some((preset) => preset.id !== "zcode")
  const scripts = needDaemon ? await loadDaemonScripts() : null
  if (needDaemon && scripts === null) {
    throw new Error("无法加载 Daemon 的预设定位脚本 apps/smbot-daemon/src/agent-scripts.ts（需要 Node 22.18+）；" +
      "codeagent / deepseek 的启动方式必须与正式 Daemon 一致，本脚本不会退化成猜测的命令行。" +
      "可只跑 zcode，或用 --daemon 让正式 Daemon 自己拉起。")
  }
  const launches = new Map()
  for (const preset of ctx.presets) {
    const cwd = path.join(ctx.baseDir, "workspace", preset.id)
    if (preset.id === "zcode") {
      let facts = null
      try {
        facts = scripts === null ? null : resolveRuntimeFacts(scripts, "zcode")
      } catch (error) {
        // 覆盖参数存在时定位失败不致命（例如临时换了一个 ZCode 入口）；否则交给下面的兜底报错。
        log("预设", `zcode 的 Daemon 定位失败，改用本地兜底：${errorText(error)}`)
      }
      const entry = ARGS.acpServer || (facts?.args?.[0] ?? "") || locateAcpServer("")
      const zcodeBin = ARGS.zcodeBin || (facts?.zcodeBin ?? "") || locateZcodeBin("")
      if (!isFile(entry)) throw new Error("未找到 zcode-acp-server（先 npm install -g zcode-acp-server，或用 --acp-server 指定 dist/cli.js）")
      if (!isFile(zcodeBin)) throw new Error("未找到 ZCode 桌面入口（resources/glm/zcode.cjs）。请打开 ZCode 桌面端，或用 --zcode-bin 指定")
      // 参数与 Daemon 的 RESOLVER_ZCODE 相同：node <cli.js> server。
      launches.set("zcode", { file: facts?.file || process.execPath, args: [entry, "server"], env: { ZCODE_BIN: zcodeBin }, cwd })
      continue
    }
    const facts = resolveRuntimeFacts(scripts, preset.id)
    const shim = preset.id === "deepseek" ? ensureElectronShim(ctx, scripts) : ""
    const launch = buildLaunch(facts, shim, isFile)
    if (!isFile(launch.file)) throw new Error(`${preset.id} 的启动文件不存在：${launch.file}`)
    launches.set(preset.id, { ...launch, cwd })
  }
  return launches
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

/** 全新基目录：合成配置 + 账号 + 每个选中预设一个助手（同一台合成电脑、各自独立工作目录）。 */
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

  // 助手工作区：主机与全部助手同属合成成员；每个预设的 cwd 指向本次临时目录里自己的子目录。
  const workspace = parseWorkspace({
    version: WORKSPACE_VERSION,
    hosts: [{ id: HOST_ID, ownerId: memberId, name: HOST_NAME, kind: "daemon", os: "windows" }],
    profiles: ctx.presets.map((preset) => ({
      id: preset.agentId, ownerId: memberId, name: preset.agentName, preset: preset.id, hostId: HOST_ID,
      cwd: path.join(ctx.baseDir, "workspace", preset.id),
      ...(preset.id === "zcode" && ARGS.model ? { model: ARGS.model } : {}),
    })),
  })
  writeFileSync(path.join(configDir, ACP_WORKSPACE_FILE), serializeWorkspace(workspace), "utf8")
  return { auth, memberId, configDir }
}

// ── 本机 ACP 传输 + 原始帧嗅探 ─────────────────────────────────────────────────

/** 本脚本拉起的全部 ACP 子进程（退出时逐个收尾：先 SIGTERM，再按进程树强杀，避免临时目录被 cwd 占用）。 */
const liveChildren = new Set()

/**
 * 每个预设一份嗅探账本。平台不转存 initialize 的 agentCapabilities，也不记录
 * session/request_permission，所以这两项只能在传输层抓原始帧：值与次数都是实测，不做推断。
 */
function createPresetTap(preset) {
  return {
    preset: preset.id,
    connections: 0,
    initialize: null,
    initializeError: null,
    permissionRequests: 0,
    elicitRequests: [],
    elicitReplies: [],
    otherRequests: new Map(),
  }
}

/** 一帧 elicitation/create 的事实摘要（字段名/类型/标题/候选），用于报告里的诊断，不参与判定。 */
function summarizeElicitation(params) {
  const raw = params && typeof params === "object" ? params : {}
  const properties = raw.requestedSchema && typeof raw.requestedSchema === "object" && raw.requestedSchema.properties
    && typeof raw.requestedSchema.properties === "object" ? raw.requestedSchema.properties : {}
  const optionTitles = (field) => {
    const list = Array.isArray(field?.oneOf) ? field.oneOf : Array.isArray(field?.items?.anyOf) ? field.items.anyOf : []
    return list.map((option) => (typeof option?.title === "string" ? option.title : String(option?.const ?? ""))).filter(Boolean)
  }
  return {
    mode: typeof raw.mode === "string" ? raw.mode : "",
    message: typeof raw.message === "string" ? raw.message.slice(0, 120) : "",
    fields: Object.entries(properties).map(([name, field]) => ({
      name,
      type: typeof field?.type === "string" ? field.type : "",
      title: typeof field?.title === "string" ? field.title.slice(0, 60) : "",
      options: optionTitles(field).slice(0, 8),
    })),
  }
}

/** 单条连接的帧嗅探：上行记 method/id，下行按 id 归类响应、按 method 归类 agent 请求。 */
function makeFrameSniffer(tap) {
  tap.connections += 1
  const decoderIn = new StringDecoder("utf8")
  const decoderOut = new StringDecoder("utf8")
  let inBuffer = ""
  let outBuffer = ""
  const outbound = new Map()
  const agentRequests = new Map()
  const MAX_BUFFER = 4 * 1024 * 1024

  const takeLines = (buffer, chunk, decoder) => {
    let text = buffer + decoder.write(chunk)
    const lines = text.split("\n")
    text = lines.pop() ?? ""
    if (text.length > MAX_BUFFER) text = ""
    return { lines, rest: text }
  }

  const onOutbound = (message) => {
    if (typeof message.method === "string" && message.id !== undefined) {
      outbound.set(message.id, message.method)
      return
    }
    if (message.id === undefined) return
    const request = agentRequests.get(message.id)
    if (!request) return
    agentRequests.delete(message.id)
    if (request.method === "elicitation/create") {
      const result = message.result ?? {}
      tap.elicitReplies.push({
        action: typeof result.action === "string" ? result.action : message.error ? "error" : "unknown",
        keys: result.content && typeof result.content === "object" ? Object.keys(result.content) : [],
        // 只保存自检自己提交的合成答案，便于事后核对「提交了什么 / Agent 看到什么」。
        content: result.content && typeof result.content === "object" ? JSON.stringify(result.content).slice(0, 300) : "",
      })
      if (!tap.elicitRequests.at(-1)?.reply) tap.elicitRequests.at(-1).reply = tap.elicitReplies.at(-1)
    }
  }

  const onInbound = (message) => {
    if (typeof message.method === "string") {
      if (message.id === undefined) return // 通知（session/update 等）不计入
      if (message.method === "session/request_permission") {
        tap.permissionRequests += 1
      } else if (message.method === "elicitation/create") {
        tap.elicitRequests.push(summarizeElicitation(message.params))
      } else {
        tap.otherRequests.set(message.method, (tap.otherRequests.get(message.method) ?? 0) + 1)
      }
      agentRequests.set(message.id, { method: message.method })
      return
    }
    if (message.id === undefined) return
    const method = outbound.get(message.id)
    outbound.delete(message.id)
    if (method !== "initialize") return
    if (message.error) {
      tap.initializeError = JSON.stringify(message.error).slice(0, 300)
      return
    }
    const result = message.result && typeof message.result === "object" ? message.result : null
    tap.initialize = {
      agentInfo: result?.agentInfo ?? null,
      agentCapabilities: result?.agentCapabilities ?? null,
    }
  }

  return {
    inbound(chunk) {
      const { lines, rest } = takeLines(inBuffer, chunk, decoderIn)
      inBuffer = rest
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try { onInbound(JSON.parse(trimmed)) } catch { /* 非 JSON 行只可能是日志，忽略 */ }
      }
    },
    outbound(chunk) {
      const { lines, rest } = takeLines(outBuffer, chunk, decoderOut)
      outBuffer = rest
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try { onOutbound(JSON.parse(trimmed)) } catch { /* 同上 */ }
      }
    },
  }
}

/** 与 Daemon 的 streams.ts 一致：直接 spawn 原生可执行文件（shell:false）、stdio 三段管道、隐藏窗口。 */
function makeLocalTransport(launch, tap) {
  return (sink) => {
    const sniffer = makeFrameSniffer(tap)
    const options = launch
    const child = spawn(options.file, [...options.args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    })
    liveChildren.add(child)
    let stderrBytes = 0
    child.stdin?.on("error", () => sink.writeFailed())
    child.stdout?.on("data", (chunk) => {
      sniffer.inbound(chunk)
      sink.data(chunk.toString("utf8"))
    })
    child.stdout?.on("end", () => sink.end())
    child.stdout?.on("error", () => sink.end())
    child.stderr?.on("data", (chunk) => { stderrBytes += chunk.length })
    child.on("error", () => { liveChildren.delete(child); sink.spawnFailed() })
    child.on("exit", (code, signal) => { liveChildren.delete(child); sink.exit(code, signal) })
    return {
      get stderrBytes() { return stderrBytes },
      countStderr(bytes) { stderrBytes += bytes },
      write(data) {
        const stdin = child.stdin
        if (!stdin || stdin.destroyed || stdin.writableEnded) return false
        try {
          sniffer.outbound(data)
          stdin.write(data)
          return true
        } catch { return false }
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

/**
 * 收尾本脚本拉起的 ACP 进程树：先让 ACP 连接自己关（平台会发 SIGTERM），留给它一段退出时间，
 * 再对仍然存活的子进程按进程树强杀。ZCode / DeepSeek 适配器会再拉起子进程，只杀直接子进程不够。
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
    const preset = PRESET_BY_ID.get(agent.profile.preset)
    const launch = ctx.launches.get(agent.profile.preset)
    if (!preset || !launch) throw new Error(`预设 ${agent.profile.preset} 没有可用的启动计划`)
    const tap = ctx.taps.get(preset.id)
    // 连接层只读 sessionCwd/model；可执行文件、参数、cwd、env 由传输工厂按同一份启动计划拉起。
    const options = { ...session }
    return new AcpConnection(makeLocalTransport(launch, tap), options)
  }
}

// ── 进程快照与残留核对（只针对本次拉起的进程） ────────────────────────────────

/** 只匹配 Agent 运行时相关的进程；本脚本自己的进程与命令行不算。 */
const AGENT_PROCESS_PATTERN = /zcode-acp-server|zcode\.cjs|codeagentcli|codeagent-launcher|deepseek-harness-acp|DeepSeek Harness\.exe|app-server/i

function processTable() {
  const script = [
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -or $_.CommandLine } | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress",
  ].join("\n")
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) return []
  let rows
  try { rows = JSON.parse(String(result.stdout ?? "").trim() || "[]") } catch { return [] }
  if (!Array.isArray(rows)) rows = [rows]
  return rows.filter((row) => row && typeof row.ProcessId === "number" && typeof row.CommandLine === "string")
}

function isAgentProcess(row) {
  if (row.ProcessId === process.pid) return false
  const text = `${row.ExecutablePath ?? ""} ${row.CommandLine ?? ""}`
  // 本脚本自己的命令行里带 zcode 字样，不能被当成 Agent 残留。
  if (SCRIPT_NAME && text.includes(SCRIPT_NAME)) return false
  return AGENT_PROCESS_PATTERN.test(text)
}

function agentProcessesOf(rows) {
  return rows.filter(isAgentProcess)
}

/** 等待本次新出现的 Agent 相关进程消失；返回仍然存活的那些（空数组表示干净）。 */
async function waitForNoResidualAgents(ctx, timeoutMs = 5000) {
  const before = new Set(ctx.processSnapshot.map((row) => row.ProcessId))
  const deadline = Date.now() + timeoutMs
  let survivors = []
  while (Date.now() < deadline) {
    survivors = agentProcessesOf(processTable()).filter((row) => !before.has(row.ProcessId))
    if (survivors.length === 0) return []
    await sleep(500)
  }
  return survivors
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
  const lowerRoot = root.toLowerCase()
  return processTable().filter((row) => typeof row.ExecutablePath === "string" && row.ExecutablePath.toLowerCase().startsWith(lowerRoot))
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
      "只想验收数字员工聊天可去掉 --daemon（真实 Agent 仍会运行）。")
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
        log("Daemon", `stop 未成功（继续清理）：${errorText(error)}`)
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
 * 选项文案由真实 Agent 提供，脚本按语义（题目标题/描述 + 候选文案）选中并回填，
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
 * 结构化表单里的「自定义值 / Other」伴随字段：它的值会覆盖同一题的显式选择。
 * 三个预设的命名不同，语义一致，实测都会丢弃下拉选择：
 *   ZCode 的 AskUserQuestion：`q_0` + `q_0_other`（标题「↳ or type a custom value (overrides the selection)」）
 *   DeepSeek 的 ask_user_question：`question_0` + `question_0_custom`（标题「Other」，说明「Type a custom answer.」），
 *     其 answerFromElicitation 是 `selected: custom.length > 0 ? [] : selected`。
 * 自检必须把伴随字段留空，否则模型收到的答案会被改写成空选择（实测 DeepSeek 直接回「都没有选中」）。
 */
const COMPANION_SUFFIX = /_(other|custom)$/

function companionQuestionIds(questions) {
  const ids = new Set()
  for (const question of questions) {
    const id = String(question.id ?? "")
    const label = String(question.label ?? "")
    const description = String(question.description ?? "")
    if (COMPANION_SUFFIX.test(id)) { ids.add(id); continue }
    if (label.startsWith("↳")) { ids.add(id); continue }
    if (/^(other|custom)$/i.test(label) && /custom|自定义|其他/i.test(description)) ids.add(id)
  }
  return ids
}

/**
 * 生成某一题的合成答案，并回传这道题对应的语义选项（kind/label/value）。
 * 颜色/尺寸题：有候选时优先选「蓝色」「大号」，没有候选的文本题直接答这两个值；
 * 其余题保持原来的通用合法答案（多选按 minItems 取够数量，数值/布尔按类型）。
 * 伴随自定义文本字段一律留空，让下拉选择成为模型实际收到的答案。
 */
function answerForQuestion(question, companion) {
  if (companion) return { values: [""], chosen: null }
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
  const answerErrors = []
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
          const questions = event.ask.questions ?? []
          const companions = companionQuestionIds(questions)
          const answers = []
          for (const question of questions) {
            const answer = answerForQuestion(question, companions.has(String(question.id ?? "")))
            answers.push(answer.values)
            if (answer.chosen && !choices.some((choice) => choice.kind === answer.chosen.kind)) choices.push(answer.chosen)
          }
          log("自检", `收到结构化追问（${answers.length} 个字段）：` + questions.map((question, index) => {
            const value = answers[index].join("/") || "（空）"
            const options = Array.isArray(question.options) && question.options.length > 0
              ? `[${question.options.map((option) => option.label ?? option.value).join("/")}]`
              : ""
            const tag = companions.has(String(question.id ?? "")) ? "（伴随字段，留空）" : ""
            return `${question.id}:${question.label ?? ""}${options}=${value}${tag}`
          }).join("；"))
          try {
            await client.request("POST", `${CONVERSATIONS}/${conversationId}/asks/${event.ask.id}/answer`, { answers })
          } catch (error) {
            answerErrors.push(errorText(error))
            log("自检", `提交答案未成功：${errorText(error)}`)
          }
        }
      }
    }
    const last = [...assistant.values()].at(-1)
    if (page.status === "idle" && last && last.status !== "running") {
      return { userMessage: sent.message, assistant: last, asks, choices, errors, answerErrors, timedOut: false }
    }
    if (!page.hasMore) await sleep(400)
  }
  const last = [...assistant.values()].at(-1)
  return { userMessage: sent.message, assistant: last ?? null, asks, choices, errors, answerErrors, timedOut: true }
}

// ── 自检 ───────────────────────────────────────────────────────────────────────

const checks = []
function record(name, result, detail) {
  checks.push({ name, result, detail })
  log("结果", `${result}  ${name}${detail ? `：${detail}` : ""}`)
}

/** 只作为报告事实的记录（原文、能力协商等），不参与 PASS/FAIL 统计。 */
const notes = []
function note(name, text) {
  notes.push({ name, text })
  log("记录", `${name}：${text}`)
}

function textOf(turn) {
  return String(turn.assistant?.text ?? "")
}

const compact = (value, max = 120) => String(value ?? "").replace(/\s+/g, " ").slice(0, max)

/** 未选中的对照选项：回复如果还在罗列它们，说明只是把候选念了一遍，不算消费了选择。 */
const NON_CHOSEN_OPTIONS = ["红色", "小号"]

/**
 * 「按选项语义回答了」的判定：答案词必须在颜色/尺寸这类关键词的同一小句内相邻出现
 * （如「颜色=蓝色」）。只看子串会把「请分别选择「红色」或「蓝色」」这种罗列当成已选答案。
 */
function mentionsNear(text, kind, choice, window = 12) {
  const hay = text.toLowerCase()
  const keys = (kind === "color" ? ["颜色", "色彩", "color"] : ["尺寸", "尺码", "大小", "size"]).map((key) => key.toLowerCase())
  const tokens = [choice.label, choice.value]
    .map((value) => String(value ?? "").trim().toLowerCase())
    .filter((token) => token.length > 0)
  for (const token of tokens) {
    let from = 0
    for (;;) {
      const at = hay.indexOf(token, from)
      if (at < 0) break
      const before = hay.slice(Math.max(0, at - window), at)
      // 句子边界之后才算同一小句：跨句的关键词不能给后面的罗列背书。
      const boundary = Math.max(-1, ...["。", "；", "！", "？", "\n", ";", "!", "?"].map((mark) => before.lastIndexOf(mark)))
      const clause = boundary >= 0 ? before.slice(boundary + 1) : before
      if (keys.some((key) => clause.includes(key))) return true
      from = at + 1
    }
  }
  return false
}

/** 结构化追问的提示词：三个预设共用一套，工具名留给模型自己选（AskUserQuestion 或 elicitation 表单）。 */
const STRUCTURED_PROMPT =
  "请用你的提问工具（表单提问，例如 AskUserQuestion 或 elicitation 表单）一次向我提两个单选题，" +
  "然后按我的选择回答：第 1 题标题含「颜色」，选项「红色」「蓝色」；第 2 题标题含「尺寸」，选项「小号」「大号」。" +
  "等我选完后，用一句话复述：颜色=…，尺寸=…。如果无法提问，请直接回复：不支持提问。"

/** 每个预设各自一套检查：登录后助手列表 → 聊天 → 续聊 → 第二会话（含结构化追问）。 */
async function selfCheckPreset(ctx, client, preset) {
  const label = PRESET_LABEL(preset)
  const tap = ctx.taps.get(preset.id)
  const agents = await client.request("GET", "/api/admin/digital-employee/agents")
  const listed = (agents.agents ?? []).find((item) => item.id === preset.agentId)
  record(`${label} 助手列表包含本人该预设助手`, listed && listed.description === preset.id ? "PASS" : "FAIL",
    `agents=${(agents.agents ?? []).map((item) => `${item.id}(${item.description})`).join(",") || "无"}`)
  if (!listed) return
  if (listed.offline) {
    record(`${label} 助手在线（本地直接拉起）`, "FAIL", "catalog 标记该助手离线，会话无法建立")
    return
  }

  // 1) 普通聊天：一条极短提示词，要求只复述口令。
  const conversationA = (await client.request("POST", CONVERSATIONS, { agentId: preset.agentId, title: `${preset.label} 自检·会话一` })).conversation
  const first = await runTurn(ctx, client, conversationA.id, `请只回复六个字符，不要解释：${RECALL_TOKEN}`)
  const firstText = textOf(first)
  record(`${label} 普通聊天：真实回复`, !first.timedOut && first.assistant?.status === "complete" && firstText.trim().length > 0 ? "PASS" : "FAIL",
    `${first.assistant?.status ?? "无回复"}${first.timedOut ? "（超时）" : ""} 原文=${JSON.stringify(firstText)}`)
  note(`${label} 首轮回复原文`, firstText || "（空）")

  // 2) 同会话续聊：上一轮的口令只存在于 Agent 会话上下文里，新会话不可能知道。
  const follow = await runTurn(ctx, client, conversationA.id, "上一条你回复的内容是什么？请原样重复，不要解释。")
  const followText = textOf(follow)
  record(`${label} 同会话续聊：能引用上一轮内容`, followText.includes(RECALL_TOKEN) ? "PASS" : "FAIL",
    `续聊原文=${JSON.stringify(followText)}（期望包含 ${RECALL_TOKEN}）`)
  note(`${label} 续聊回复原文`, followText || "（空）")

  // 3) 第二个会话：这条消息同时用来验证多会话隔离与结构化追问（控制真实模型调用次数）。
  const conversationB = (await client.request("POST", CONVERSATIONS, { agentId: preset.agentId, title: `${preset.label} 自检·会话二` })).conversation
  // 追问判定只看本轮窗口内的帧：前两轮若有 elicitation/权限请求，不能算到结构化追问头上。
  const elicitBase = tap.elicitRequests.length
  const permissionBase = tap.permissionRequests
  const structured = await runTurn(ctx, client, conversationB.id, STRUCTURED_PROMPT)
  const elicitWindow = tap.elicitRequests.slice(elicitBase)
  const permissionWindow = tap.permissionRequests - permissionBase
  const finalText = textOf(structured)
  note(`${label} 结构化追问最终回复原文`, finalText || "（空）")

  // 3a) 消息隔离与持久：只看落库的会话行，与模型是否答好无关。
  const messagesA = (await client.request("GET", `${CONVERSATIONS}/${conversationA.id}/messages`)).messages ?? []
  const messagesB = (await client.request("GET", `${CONVERSATIONS}/${conversationB.id}/messages`)).messages ?? []
  const listedConversations = (await client.request("GET", CONVERSATIONS)).conversations ?? []
  const ids = new Set(listedConversations.map((item) => item.id))
  const bSides = messagesB.map((message) => message.role).sort().join("+")
  const isolated = messagesB.length === 2 && bSides === "assistant+user"
    && messagesB.every((message) => message.conversationId === conversationB.id)
    && !messagesB.some((message) => String(message.text ?? "").includes(RECALL_TOKEN))
    && messagesA.length >= 4
    && ids.has(conversationA.id) && ids.has(conversationB.id)
  record(`${label} 多会话：第二会话消息隔离并持久`, isolated ? "PASS" : "FAIL",
    `会话一 ${messagesA.length} 条、会话二 ${messagesB.length} 条（${bSides || "空"}）、列表 ${listedConversations.length} 个` +
    (structured.assistant?.status === "complete" ? "" : `；会话二本轮状态=${structured.assistant?.status ?? "无回复"}`))

  // 4) 结构化追问：三个预设同一口径，结论只按实测帧与最终回复判定。
  const color = structured.choices.find((choice) => choice.kind === "color")
  const size = structured.choices.find((choice) => choice.kind === "size")
  /**
   * 是否真的按所选答案作答：
   *   1) 颜色/尺寸关键词与所选答案在同一小句内相邻出现（「颜色=蓝色，尺寸=大号」），或
   *   2) 同时提到两个所选答案，且全文没有再把未选中的对照选项罗列出来。
   * 只做 (2) 会误判「请选择红色或蓝色」这类提示；只做 (1) 会漏掉「你选了蓝色和大号」。
   */
  const consumed = () => {
    if (mentionsNear(finalText, "color", color) && mentionsNear(finalText, "size", size)) return true
    const hay = finalText.toLowerCase()
    const both = [color, size].every((choice) => [choice.label, choice.value]
      .map((value) => String(value ?? "").trim().toLowerCase())
      .some((token) => token.length > 0 && hay.includes(token)))
    return both && !NON_CHOSEN_OPTIONS.some((option) => finalText.includes(option))
  }
  const elicitSeen = elicitWindow.length
  const elicitFrame = elicitWindow.at(-1)
  const replyAction = elicitFrame?.reply?.action ?? "无"
  const summary = `elicitation/create=${elicitSeen} 次（最近一次 reply=${replyAction}）、request_permission=${permissionWindow} 次、` +
    `颜色=${color?.label ?? "未选"}、尺寸=${size?.label ?? "未选"}`
  const structuredName = `${label} 结构化追问（elicitation 表单问答）`
  if (structured.asks.length === 0) {
    if (ARGS.daemon) {
      // --daemon 时 Agent 由 Daemon 进程拉起，原始帧不在本进程里：没有 ASK 时无法区分
      // 「Agent 没有发起」与「平台没有转发」，只能如实标为无法判定，不冒充 FAIL 也不冒充 PASS。
      record(structuredName, "UNSUPPORTED",
        `本轮没有 ASK 事件；--daemon 模式下看不到传输层原始帧，无法区分 Agent 未发起与平台未转发，` +
        `结论待用默认（本机直接拉起）路径复核；${summary}`)
    } else if (elicitSeen > 0) {
      record(structuredName, "FAIL",
        `Agent 发了 elicitation/create 但平台没有转成 ASK 事件（最后一次 reply=${replyAction}），本轮${structured.timedOut ? "超时" : "已结束"}；${summary}`)
    } else if (permissionWindow > 0) {
      record(structuredName, "UNSUPPORTED",
        `该预设本轮只发 session/request_permission（${permissionWindow} 次，平台按约定回 cancelled），没有 elicitation/create；${summary}`)
    } else {
      const declared = tap.initialize?.agentCapabilities?.elicitation
      record(structuredName, "UNSUPPORTED",
        `该预设本轮没有发起 elicitation/create${declared ? "" : "，initialize 也未声明 elicitation 能力"}；${summary}`)
    }
  } else if (!color || !size) {
    record(structuredName, "FAIL", `ASK 已出现但没有同时提供可选的「颜色」「尺寸」问题（已答 ${structured.choices.length} 类）；${summary}`)
  } else if (structured.answerErrors.length > 0) {
    record(structuredName, "FAIL", `提交答案失败：${compact(structured.answerErrors.join("；"), 200)}；${summary}`)
  } else if (structured.timedOut || structured.assistant?.status !== "complete") {
    record(structuredName, "FAIL", `回答后本轮未正常结束（${structured.assistant?.status ?? "无回复"}）；${summary}`)
  } else if (!consumed()) {
    record(structuredName, "FAIL",
      `最终回复没有按所选项作答（仍未同时包含「颜色=所选」「尺寸=所选」）；${summary}；原文=${JSON.stringify(finalText)}`)
  } else {
    record(structuredName, "PASS", `最终回复已按所选项作答；${summary}`)
  }

  // 5) 本轮事件流不该出现平台错误事件。
  const errors = [first, follow, structured].flatMap((turn) => turn.errors)
  record(`${label} 本轮事件流无错误事件`, errors.length === 0 ? "PASS" : "FAIL", compact(errors.join("；"), 200))
}

async function selfCheck(ctx, client) {
  const me = await client.login(MEMBER_USER, MEMBER_PASSWORD)
  record("合成成员真实 Cookie 登录", me?.username === MEMBER_USER ? "PASS" : "FAIL", `身份 ${me?.username ?? "-"}（${me?.role ?? "user"}）`)

  for (const preset of ctx.presets) {
    try {
      await selfCheckPreset(ctx, client, preset)
    } catch (error) {
      record(`${PRESET_LABEL(preset)} 自检执行`, "FAIL", errorText(error))
    }
  }
}

/** 每个预设的能力协商事实：initialize 的 agentCapabilities 与 request_permission 实测次数。 */
function recordCapabilities(ctx) {
  if (ARGS.daemon) {
    note("initialize 能力协商", "--daemon 模式下 Agent 由 Daemon 拉起，initialize / request_permission 的原始帧不在本进程，未记录")
    return
  }
  for (const preset of ctx.presets) {
    const tap = ctx.taps.get(preset.id)
    const capabilities = tap.initialize?.agentCapabilities ?? null
    const capabilitiesText = capabilities === null ? "（没有拿到 initialize 结果）" : JSON.stringify(capabilities)
    record(`${PRESET_LABEL(preset)} initialize 能力协商`, tap.initialize ? "PASS" : "FAIL",
      `agentInfo=${tap.initialize?.agentInfo ? `${tap.initialize.agentInfo.name ?? "?"} ${tap.initialize.agentInfo.version ?? ""}`.trim() : "-"}` +
      `；elicitation 声明=${capabilities?.elicitation ? "有" : "无"}；agentCapabilities=${capabilitiesText}` +
      `；request_permission=${tap.permissionRequests} 次；elicitation/create=${tap.elicitRequests.length} 次` +
      `；其它 agent 请求=${[...tap.otherRequests].map(([method, count]) => `${method}×${count}`).join(",") || "无"}` +
      (tap.initializeError ? `；initialize 错误=${tap.initializeError}` : ""))
    if (tap.elicitRequests.length > 0) {
      note(`${PRESET_LABEL(preset)} elicitation 帧`, tap.elicitRequests.map((frame, index) => {
        const fields = frame.fields.map((field) => `${field.name}(${field.type}「${field.title}」${field.options.length ? `[${field.options.join("|")}]` : ""})`).join(",")
        return `#${index + 1} fields=${fields}；reply=${frame.reply?.action ?? "无"} content=${frame.reply?.content || "{}"}`
      }).join("；"))
    }
  }
}

function printSelfCheckSummary(ctx) {
  const pass = checks.filter((item) => item.result === "PASS")
  const fail = checks.filter((item) => item.result === "FAIL")
  const unsupported = checks.filter((item) => item.result === "UNSUPPORTED")
  console.log("")
  console.log("================ 自检结果 ================")
  for (const item of checks) console.log(`  ${item.result.padEnd(11)} ${item.name}${item.detail ? `：${item.detail}` : ""}`)
  console.log(`  合计 ${checks.length} 项：PASS ${pass.length}、FAIL ${fail.length}、UNSUPPORTED ${unsupported.length}`)
  if (notes.length > 0) {
    console.log("---------------- 事实记录 ----------------")
    for (const item of notes) console.log(`  ${item.name}：${item.text}`)
  }
  console.log("---------------- 启动计划 ----------------")
  for (const preset of ctx.presets) {
    const launch = ctx.launches.get(preset.id)
    console.log(`  ${preset.id}（${preset.agentName}）：${launch ? [launch.file, ...launch.args].join(" ") : "（由 Daemon 拉起）"}`)
    if (launch && Object.keys(launch.env).length > 0) console.log(`      env：${JSON.stringify(launch.env)}`)
  }
  console.log("==========================================")
  return fail.length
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

/** 停止文件/基目录的「长路径」写法：临时目录常被 8.3 短名折叠（H00914~1），Explorer 里更好粘贴。 */
function longWindowsPath(value) {
  try { return realpathSync.native(value) } catch { /* 文件还不存在时按父目录解析 */ }
  try { return path.join(realpathSync.native(path.dirname(value)), path.basename(value)) } catch { return value }
}

async function main() {
  scrubInheritedEnv()
  if (!existsSync(path.join(DIST_SMBOT, "admin", "digital-employee.js"))) {
    throw new Error("dist 里没有数字员工产物，请先在仓库根目录执行 npm run build")
  }
  if (!existsSync(path.join(WEB_DIR, "index.html"))) {
    throw new Error("未找到候选前端产物 dist/web，请先在仓库根目录执行 npm run build")
  }

  const mod = await loadModules()
  const forbidden = new Set([mod.PRODUCTION_PORTS.ws, mod.PRODUCTION_PORTS.callback, mod.PRODUCTION_PORTS.admin, 3111])
  const taken = new Set()
  const baseDir = mkdtempSync(path.join(os.tmpdir(), BASE_PREFIX))
  cleanupOnFailure = () => {
    if (KEEP_DATA) return
    try { rmSync(baseDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* 尽力而为 */ }
  }
  mkdirSync(path.join(baseDir, "logs"), { recursive: true })
  const stopFile = process.env.SMBOT_ZCODE_PREVIEW_STOP_FILE?.trim() || path.join(baseDir, "STOP")
  if (existsSync(stopFile)) throw new Error(`停止文件已存在，请先删除后再启动：${stopFile}`)

  // 先取进程快照：之后只核对「本次新增」的 Agent 进程，既有进程（含正式 Daemon 与历史 zcode-acp-server）不动也不管。
  const processSnapshot = processTable()

  const ctx = {
    mod, baseDir, stopFile, presets: ARGS.presets, taken, forbidden, ports: null, configDir: null,
    registry: null, daemon: null, daemonPort: 0, launches: new Map(), taps: new Map(), processSnapshot,
  }
  for (const preset of ctx.presets) ctx.taps.set(preset.id, createPresetTap(preset))

  const ui = await pickPort("SMBOT_ZCODE_PREVIEW_UI_PORT", taken, forbidden)
  const admin = await pickPort("SMBOT_ZCODE_PREVIEW_ADMIN_PORT", taken, forbidden)
  const callback = await pickPort("SMBOT_ZCODE_PREVIEW_CALLBACK_PORT", taken, forbidden)
  ctx.ports = { host: "127.0.0.1", callback, admin, ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" }

  log("预览", `基目录 ${baseDir}`)
  log("预览", `预设 ${ctx.presets.map((preset) => preset.id).join(",")}${ARGS.selfCheck ? "（自检模式）" : ""}`)
  // 每个预设一个真实存在的临时工作目录（zcode 的 session/new 与 daemon 的 stream.open 都要求绝对存在的目录）。
  ensureWorkspaceDirs(ctx)
  if (ARGS.daemon) {
    // 由目标机上的 Daemon 自己解析预设启动计划：本脚本不重复造一份，也不写 shim。
    log("预览", "启动计划由 Daemon 解析（--daemon）")
  } else {
    // 启动计划先解析：缺组件时在启动服务前失败，不会留下半个实例。
    ctx.launches = await prepareLaunches(ctx)
    for (const preset of ctx.presets) {
      const launch = ctx.launches.get(preset.id)
      log(preset.label, `启动计划 ${[launch.file, ...launch.args].join(" ")}${Object.keys(launch.env).length ? `；env=${JSON.stringify(launch.env)}` : ""}；cwd=${launch.cwd}`)
    }
  }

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
  if (catalog.status !== "ready") throw new Error(`合成助手工作区无效（${catalog.status}）`)
  for (const preset of ctx.presets) {
    const agent = catalog.agents.get(preset.agentId)
    if (!agent) throw new Error(`合成助手工作区缺少 ${preset.agentId}`)
    if (agent.ownerId !== seeded.memberId) throw new Error(`合成助手 ${preset.agentId} 未归属合成成员`)
    if (agent.profile.preset !== preset.id) throw new Error(`合成助手 ${preset.agentId} 的预设不是 ${preset.id}`)
    if (agent.offline) throw new Error(`合成助手 ${preset.agentId} 处于离线状态（Daemon 未上线）`)
  }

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
      log("Daemon", `关闭 Daemon 时出错（继续清理）：${errorText(error)}`)
    }
    try {
      await servers.close()
    } catch (error) {
      log("预览", `关闭监听时出错（继续清理）：${errorText(error)}`)
    }
    // ACP 进程树必须收干净：Agent 会以临时目录里的工作目录为 cwd，
    // 进程还在时 Windows 不允许删除该目录。先等平台的关闭链把子进程收掉，再强杀剩下的进程树。
    await reapChildren(6000)
    // 收尾后核对：本次新增的 zcode-acp-server / codeagent / deepseek 相关进程必须全部消失。
    const survivors = await waitForNoResidualAgents(ctx, 5000)
    record("收尾核对：本次拉起的 Agent 进程无残留", survivors.length === 0 ? "PASS" : "FAIL",
      survivors.length === 0 ? "本次新增的 zcode-acp-server / codeagent / deepseek 相关进程已全部退出" :
        survivors.map((row) => `${row.Name ?? "?"}#${row.ProcessId}`).join("、"))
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
      record("收尾核对：临时目录已删除", !existsSync(baseDir) ? "PASS" : "FAIL",
        !existsSync(baseDir) ? baseDir : `${baseDir}（${failure ? errorText(failure) : "仍存在"}）`)
    } else {
      log("预览", `已按 SMBOT_ZCODE_PREVIEW_KEEP_DATA=1 保留临时目录 ${baseDir}`)
    }
    const exitCode = ARGS.selfCheck ? (checks.some((item) => item.result === "FAIL") ? 1 : 0) : code
    if (ARGS.selfCheck) printSelfCheckSummary(ctx)
    process.exit(exitCode)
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
      record("自检执行", "FAIL", errorText(error))
    }
    recordCapabilities(ctx)
    // 退出码在 shutdown 里按最终清单（含收尾核对）判定：任何 FAIL 即非 0，UNSUPPORTED 不算失败。
    await shutdown(0)
    return
  }

  console.log("")
  console.log("============================================================")
  console.log("  数字员工 · 真实 Agent 预览（合成数据，绝不触碰 3111/4080-4082）")
  console.log(`  浏览器打开：http://127.0.0.1:${ui}/digital-employee`)
  console.log(`  登录（普通成员）：${MEMBER_USER} / ${MEMBER_PASSWORD}`)
  console.log(`  登录（管理员，回 /admin/users）：admin / ${ADMIN_PASSWORD}`)
  console.log("  本次种入的助手（预设 → 显示名）：")
  for (const preset of ctx.presets) {
    console.log(`    ${preset.id.padEnd(10)} → ${preset.agentName}（${preset.agentId}${preset.id === "zcode" && ARGS.model ? `，模型 ${ARGS.model}` : ""}）`)
  }
  console.log(`  管理 API：http://127.0.0.1:${admin}/api/admin/health`)
  console.log(`  停止文件（绝对路径，创建后 0.5 秒内优雅退出）：${longWindowsPath(stopFile)}`)
  console.log("  停止方式：创建上面的文件，或本终端 Ctrl+C（会先收尾子进程再删临时目录）")
  console.log(`  退出后${KEEP_DATA ? "保留" : "删除"}本次临时目录；保留请设 SMBOT_ZCODE_PREVIEW_KEEP_DATA=1`)
  console.log(`  基目录：${longWindowsPath(baseDir)}`)
  for (const preset of ctx.presets) {
    const launch = ctx.launches.get(preset.id)
    console.log(`  ${preset.id} 启动计划：${launch ? [launch.file, ...launch.args].join(" ") : "由 Daemon 解析并拉起"}`)
  }
  if (ctx.daemon) console.log(`  Daemon：ws://127.0.0.1:${ctx.daemonPort}/api/daemon/ws（临时数据目录 ${ctx.daemon.home}）`)
  else console.log("  Daemon：未启用（默认路径在本机直接拉起真实 Agent；--daemon 需要单实例锁空闲）")
  console.log("  首次回复通常需要 10-30 秒（真实模型），期间页面显示运行中。")
  console.log("============================================================")
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  if (cleanupOnFailure) cleanupOnFailure()
  process.exit(1)
})
