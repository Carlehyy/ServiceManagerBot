/**
 * 显式运行的真实 ACP 验收：助手经 Daemon 通道在真实 Agent 上运行。只在已获授权的隔离环境中使用，见 docs/architecture/local-acp.md。
 *
 * 用法（先 npm run build 与 npm run build:daemon）：
 *   node scripts/acp-session-smoke.mjs --isolated <zcode|codeagent|deepseek> <模型ID|-> <Windows 绝对工作目录> [--tls]
 * 模型 ID 传 `-` 表示用预设的默认模型。
 *
 * 隔离保证：
 * - 平台侧的接入监听、配置目录、会话库全部落在 os.tmpdir()/smbot-daemon-smoke-* 下，只监听 127.0.0.1 的空闲端口；
 *   不读写仓库 eabot_config/ 与现网 data/，不连网关。安装包目录只读引用 apps/smbot-daemon/release。
 * - Daemon 运行的是构建产物 smbot-daemon.exe 的一份临时拷贝，数据目录经 SMBOT_DAEMON_HOME 重定向到临时目录；
 *   安装时带 --no-autostart，全程不调用 autostart / uninstall：不写登录自启动项，也不碰本机已安装的正式 Daemon。
 * - 不加 --tls 为明文回环，仅供快速自测；加 --tls 才走真实链路：平台在临时配置目录里用 Node 原生代码签发接入证书
 *   （不调用 PowerShell/.NET 签发、不写证书存储，脚本会核对运行前后四个证书存储不变），私钥经 DPAPI CurrentUser
 *   保护后写入 acp-daemon-tls.json（脚本核对它不是明文）。Daemon 按安装命令固定的是平台公钥指纹，不是整张证书；
 *   脚本自己从落盘证书算一遍公钥指纹，核对它与安装命令里的 --pin 一致。与 docs/architecture/local-acp.md 一致。
 *   加 --tls 时还验证三件事：错误的 --pin 在握手阶段中止且不消耗配对码；公开主机名变化触发证书换发（与到期续期是
 *   同一条路径：同一把密钥、新证书）后，已配对的 Daemon 免重配重新上线；撤销后旧令牌立即失效，用旧配置重启仍被拒绝。
 * - 同一 Windows 账号已有正式 Daemon 在运行时，隔离实例会因单实例锁直接退出；脚本会给出提示，不影响正式实例。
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
import { AcpSecretStore, dpapiProtector } from "../dist/smbot/agent/acp/secrets.js"
import { buildAgent } from "../dist/smbot/agent/factory.js"
import { AgentService } from "../dist/smbot/agent/service.js"
import { AgentSessionStore } from "../dist/smbot/agent/session-store.js"
import { Messenger, OutboxTransport } from "../dist/smbot/chat/sender.js"
import { accessPolicyRevision, atomicWriteJson, ConfigLoader } from "../dist/smbot/config/loader.js"
import { handleSession } from "../dist/smbot/features/intent/handlers.js"
import { SessionRouter } from "../dist/smbot/session/router.js"
import { JsonTemplates } from "../dist/smbot/templates/store.js"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")
const DAEMON_EXE = path.join(REPO_ROOT, "apps", "smbot-daemon", "release", "smbot-daemon.exe")
const RELEASE_DIR = path.dirname(DAEMON_EXE)
const HOST_ID = "lab"
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const [flag, preset, model, cwd, tlsFlag, ...extra] = process.argv.slice(2)
if (flag !== "--isolated" || !preset || acpPreset(preset) === null || !model || !cwd || !/^[A-Za-z]:[\\/]/.test(cwd) ||
    (tlsFlag !== undefined && tlsFlag !== "--tls") || extra.length) {
  throw new Error("用法：node scripts/acp-session-smoke.mjs --isolated <zcode|codeagent|deepseek> <模型ID|-> <Windows 绝对工作目录> [--tls]")
}
const secure = tlsFlag === "--tls"
if (!existsSync(DAEMON_EXE)) throw new Error(`未找到 Daemon 安装包：${DAEMON_EXE}（先执行 npm run build:daemon）`)
if (!existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`)

const workspace = parseWorkspace({
  version: 3,
  hosts: [{ id: HOST_ID, ownerId: 1, name: "隔离 Daemon 电脑", kind: "daemon", os: "windows" }],
  // 托管助手必须显式绑定主机：parseWorkspace 会拒绝缺少 hostId 的 profile。
  profiles: [{ id: "assistant", ownerId: 1, name: "隔离助手", preset, hostId: HOST_ID, cwd, ...(model === "-" ? {} : { model }) }],
})
const a = "a00000001", b = "b00000002"
const dm = person => `dm_${person}`
const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-smoke-"))
const daemonHome = path.join(baseDir, "daemon-home")
let store, client, listener, daemonExe, registry
const daemonEnv = { ...process.env, SMBOT_DAEMON_HOME: daemonHome }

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

/**
 * 必须异步执行：平台侧的接入监听就跑在同一个 Node 进程里，spawnSync 会阻塞事件循环，
 * Daemon 的 WebSocket 握手永远等不到响应（实测 install 反复 "Opening handshake has timed out" 直到超时）。
 * exe 与 env 可以换：错误公钥指纹用例要在另一个数据目录里跑同一份安装包，不能碰已经配对好的那一个。
 */
function runDaemon(exe, env, args, timeout = 90_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] })
    const out = []
    const err = []
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`daemon ${args[0]} 超时（${timeout} ms）`))
    }, timeout)
    // 按字节收集、结束时再整体解码：中文提示被拆在两个数据块里时逐块解码会出乱码，断言就找不到关键字。
    child.stdout.on("data", chunk => { out.push(chunk) })
    child.stderr.on("data", chunk => { err.push(chunk) })
    child.on("error", error => { clearTimeout(timer); reject(error) })
    child.on("close", code => {
      clearTimeout(timer)
      resolve({ code, out: Buffer.concat(out).toString("utf8").trim(), err: Buffer.concat(err).toString("utf8").trim() })
    })
  })
}
const daemon = (args, timeout) => runDaemon(daemonExe, daemonEnv, args, timeout)

const nodeState = () => listener.service.nodeViews(registry.workspace.read().hosts)[HOST_ID]?.state
async function waitForState(state, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (nodeState() === state) return
    await sleep(200)
  }
  const log = path.join(daemonHome, "logs", "daemon.log")
  const tail = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-8).join("\n") : "（没有日志文件）"
  throw new Error(`${label}超时。Daemon 日志末尾：\n${tail}\n同一账号的正式 Daemon 若在运行，隔离实例会因单实例锁退出，请先停掉它或换一个账号再试`)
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
 * 只读：当前用户与本机的「个人」「中间证书颁发机构」四个证书存储里的全部证书指纹
 * （New-SelfSignedCertificate 那类做法会同时写入这两类存储）。平台签发接入证书完全由 Node 完成、不碰证书存储，
 * 运行前后这四份清单必须完全一致，否则说明签发过程往证书存储里写了东西。
 * 这里调用 PowerShell 只是为了枚举证书存储，不做任何写入。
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
 * Windows 的 ParentProcessId 在父进程退出后不会清空，PID 被复用时会把它人（例如 explorer.exe
 * 早于 Daemon 创建）误算成后代；只接受创建时间不早于 Daemon 根进程的候选。
 */
async function daemonTree() {
  const rows = await listProcesses()
  const roots = rows.filter(row => underHome(row.ExecutablePath))
  assert.ok(roots.length >= 1, "没有在进程清单里找到临时目录中的 Daemon，无法核对进程树")
  const rootSince = Math.min(...roots.map(createdMs).filter(Boolean))
  // 取不到创建时间时退回「全部后代」的旧口径，宁可多算也不要漏掉真正的 Agent 子进程。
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

try {
  mkdirSync(daemonHome, { recursive: true })
  daemonExe = path.join(daemonHome, "smbot-daemon.exe")
  copyFileSync(DAEMON_EXE, daemonExe)

  const loader = new ConfigLoader(baseDir)
  // 模块级绑定在 try 内赋值：nodeState / waitForState 在模块顶层定义并引用它，
  // 不能用块内 const（闭包看不到），也不能像原先那样等监听启动之后才声明（TDZ）。
  registry = loader.acpRegistry
  // 生产装配由 http/server.ts 按真实后台账号接线；隔离脚本没有账号库，按 ownerId=1 是管理员接线，
  // 否则新增角色绑定会被「普通成员的助手不能进共享角色」拒绝，策略根本存不进去。
  registry.isAdminOwner = ownerId => ownerId === 1
  mkdirSync(loader.configDir())
  atomicWriteJson(loader.acpRegistry.workspace.file, workspace)
  assert.equal(loader.acpRegistry.catalog().status, "ready")
  const save = policy => {
    const result = loader.writeAccessPolicy(policy, accessPolicyRevision(loader.readFileConfig(true)), new Set())
    assert.ok(result.ok, "合成策略保存失败")
    return result.policy
  }
  const first = save({ ...emptyAccessPolicy(), people: { [a]: "guest", [b]: "guest" } })
  assert.deepEqual(Object.values(first.people), ["guest", "guest"])
  const role = newAccessRole("验收成员")
  role.agentId = "assistant"
  role.capabilities.agent = true
  const policy = save({ ...first, roles: { ...first.roles, member: role }, people: { [a]: "member", [b]: "member" } })
  const accessPolicy = () => loader.accessPolicy()

  // 接入监听：真实注册表 + 真实凭据存储（主密钥与节点令牌经 DPAPI 保护，全部落在临时目录）。
  const port = await freePort()
  const publicUrl = `${secure ? "wss" : "ws"}://127.0.0.1:${port}`
  const certStoreBefore = secure ? await certStoreSnapshot() : null
  listener = await startDaemonListener({
    listen: { host: "127.0.0.1", port, publicUrl, secure, releaseDir: RELEASE_DIR },
    registry, secrets: new AcpSecretStore(loader.configDir()), downloadOrigin: "http://127.0.0.1:3111",
  })
  assert.equal(listener.service.info().enabled, true)
  let publicKeyPin = null
  if (secure) {
    // 平台在这里真实签发了接入证书（证书名是 127.0.0.1 与本机计算机名，共两个）：证书存储前后必须一致。
    const certStoreAfter = await certStoreSnapshot()
    assert.deepEqual(certStoreAfter, certStoreBefore, "平台签发接入证书前后证书存储必须完全一致（签发全由 Node 完成）")
    const total = Object.values(certStoreBefore).reduce((sum, list) => sum + list.length, 0)
    const tlsFile = path.join(loader.configDir(), "acp-daemon-tls.json")
    // 落盘记录：私钥只能是受保护后的密文，不能出现明文 PEM；记录里的指纹必须等于从证书公钥独立算出的 SHA-256。
    const record = JSON.parse(readFileSync(tlsFile, "utf8"))
    assert.equal(record.version, 2, "接入证书记录应是 v2（长期密钥 + 证书）")
    const keyBlob = Buffer.from(record.key, "base64")
    // 落盘的必须是 DPAPI 保护块（以 DPAPI 提供程序 GUID 开头，判据与 acp-secrets.test.ts 相同），不能是任何形态的明文私钥。
    const DPAPI_HEADER = Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex")
    assert.equal(keyBlob.subarray(0, DPAPI_HEADER.length).equals(DPAPI_HEADER), true, "接入证书私钥应是 DPAPI CurrentUser 保护块")
    assert.equal(keyBlob.includes(Buffer.from("PRIVATE KEY", "utf8")), false, "接入证书私钥不能明文落盘")
    assert.equal(record.cert.includes("PRIVATE KEY"), false, "接入证书记录里的证书部分不能夹带私钥")
    const spki = new X509Certificate(record.cert).publicKey.export({ type: "spki", format: "der" })
    publicKeyPin = createHash("sha256").update(spki).digest("hex")
    assert.equal(record.fingerprint, publicKeyPin, "记录里的公钥指纹必须等于从证书公钥独立算出的指纹")
    console.log(`TLS 证书文件：${tlsFile}；私钥为受保护密文（${keyBlob.length} 字节）；四个证书存储前后一致（共 ${total} 张证书）`)
  }

  // 按真实安装流程配对：安装命令的参数原样交给临时拷贝的 Daemon；不写自启动项。
  const pairing = listener.service.createPairing(1, { hostId: HOST_ID })
  if (secure) {
    // 错误的公钥指纹：Daemon 必须在探测证书后立刻中止，不发送配对码、不落任何配对配置；
    // 这条配对码随后仍能用于正常安装，说明它没有被这次失败的尝试消耗掉。
    const strangerHome = path.join(baseDir, "stranger-home")
    mkdirSync(strangerHome, { recursive: true })
    const strangerExe = path.join(strangerHome, "smbot-daemon.exe")
    copyFileSync(DAEMON_EXE, strangerExe)
    const wrongPin = (pairing.pin[0] === "0" ? "f" : "0").repeat(64)
    const refused = await runDaemon(strangerExe, { ...process.env, SMBOT_DAEMON_HOME: strangerHome },
      ["install", "--server", pairing.serverUrl, "--pair", pairing.pairingCode, "--pin", wrongPin, "--no-autostart"])
    assert.notEqual(refused.code, 0, "公钥指纹不符时 install 不应成功")
    assert.match(`${refused.out}\n${refused.err}`, /--pin 不一致/, `公钥指纹不符时应给出明确原因，实际：${refused.out} | ${refused.err}`)
    assert.equal(existsSync(path.join(strangerHome, "config.json")), false, "公钥指纹不符时不应落任何配对配置")
    assert.equal(listener.service.pairingStatus(pairing.pairingCode).state, "pending", "公钥指纹不符的尝试不应消耗配对码")
    // 有的电脑系统级设了 NODE_TLS_REJECT_UNAUTHORIZED=0，Daemon 一启动 Node 就会打一条警告到 stderr（进程名可能是 node 或
    // 打包后的 smbot-daemon）；展示时跳过这条警告和紧跟的「--trace-warnings」提示行。
    const noise = line => line === "" || /^\([\w.-]+:\d+\) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED/.test(line) ||
      /^\(Use `.+--trace-warnings/.test(line)
    const refuseReason = `${refused.err}\n${refused.out}`.split("\n").map(line => line.trim()).find(line => !noise(line)) ?? ""
    console.log(`错误公钥指纹 OK（握手阶段中止：${refuseReason.slice(0, 60)}…；未落配对配置，配对码未被消耗）`)
  }
  const install = await daemon(["install", "--server", pairing.serverUrl, "--pair", pairing.pairingCode,
    ...(pairing.pin ? ["--pin", pairing.pin] : []), "--no-autostart"])
  console.log(`Daemon install 退出码 ${install.code}：${install.out.split("\n").at(-1)}`)
  assert.equal(install.code, 0, `Daemon 安装失败：${install.err}`)
  // TLS 形态必须带安装命令里的公钥指纹，且与脚本独立算出的一致；明文回环没有证书，不能带 --pin。
  if (secure) {
    assert.match(pairing.pin, /^[0-9a-f]{64}$/, "TLS 形态应带平台公钥指纹")
    assert.equal(pairing.pin, publicKeyPin, "安装命令里的 --pin 必须等于平台证书公钥的 SHA-256")
  } else assert.equal(pairing.pin, null, "明文回环不应带公钥指纹")
  await waitForState("online", "等待 Daemon 上线")
  const node = listener.service.nodeViews(registry.workspace.read().hosts)[HOST_ID]
  console.log(`Daemon 已上线：${node.computerName} · ${node.os} · 版本 ${node.daemonVersion}${secure ? " · TLS" : " · 明文回环"}`)

  store = new AgentSessionStore(path.join(baseDir, "state.json"), undefined, path.join(baseDir, "sessions.db"))
  client = buildAgent({ baseDir, config: loader.current, accessPolicy, acpRegistry: registry, store })
  const agent = new AgentService(client, 120)
  const router = new SessionRouter(store)
  const deps = {
    live: (key, fallback) => loader.get(key, fallback), agent, router, store,
    templates: new JsonTemplates(path.resolve(import.meta.dirname, "../templates")),
    messenger: new Messenger(new OutboxTransport(), { accessPolicy }),
  }
  function command(question, topic) {
    const reply = handleSession(deps, { question, chatKey: dm(a), sender: a })
    assert.ok(reply.answer.includes(topic), `话题命令响应异常：${question}`)
    assert.equal(router.currentTopic(dm(a), "chat"), topic)
    assert.equal(router.currentTopic(dm(b), "chat"), "main")
  }
  // source.signal 由路由器转成取消；超时用 timeoutSec 单独限制。
  function ask(person, text, { signal, ...options } = {}) {
    const convKey = dm(person)
    return agent.askResult(text, router.key(convKey, "chat"), {
      requesterId: person, source: { convKey, tier: "public", stillAllowed: client.captureRoute(person), ...(signal ? { signal } : {}) },
      ...options,
    })
  }
  async function denied(person) {
    const result = await ask(person, "This request must be denied.")
    assert.ok(!result.ok && !result.accepted && result.error === "access_denied" && !result.sessionId, "未授权请求应在发送前拒绝")
  }
  await denied("c00000003")
  const marks = new Set()
  while (marks.size < 3) marks.add(String(randomInt(100000, 1000000)))
  const [main, peer, topic] = marks
  const sessions = new Map()
  async function turn(person, mark, recall = false) {
    const slot = router.key(dm(person), "chat")
    const label = `${person === a ? "A" : "B"}/${router.currentTopic(dm(person), "chat")}/${recall ? "recall" : "seed"}`
    const started = Date.now()
    const result = await ask(person, recall
      ? "What is the six-digit number I gave you earlier in this conversation? Reply with the number only. Do not use tools."
      : `Remember this six-digit number for this conversation: ${mark}. Reply with the number only. Do not use tools.`)
    assert.ok(result.ok && result.accepted && result.sessionId, `${label} 请求失败 ${result.error}`)
    assert.equal(result.meta.agentId, "assistant")
    assert.equal(result.meta.stopReason, "end_turn")
    assert.ok(client.hasSession(slot), `${label} 会话未保留`)
    if (recall) assert.ok(sessions.get(slot) === result.sessionId, `${label} 未复用原会话`)
    else {
      assert.ok(!sessions.has(slot) && ![...sessions.values()].includes(result.sessionId), `${label} 复用了其他会话`)
      sessions.set(slot, result.sessionId)
    }
    for (const other of marks) if (other !== mark) assert.ok(!result.text.includes(other), `${label} 出现其他会话的标记`)
    assert.ok(result.text.match(/\b\d{6}\b/g)?.includes(mark), `${label} 未答出本会话的标记`)
    console.log(`${label} OK (${Date.now() - started} ms)`)
  }
  await turn(a, main)
  await turn(b, peer)
  command("/新话题", "t1")
  await turn(a, topic)
  command("/会话 切 main", "main")
  await turn(a, main, true)
  await turn(b, peer, true)
  command("/会话 切 t1", "t1")
  await turn(a, topic, true)
  assert.equal(sessions.size, 3)
  assert.deepEqual(router.listSessions().map(s => s.key).sort(), [...sessions.keys()].sort())

  // 取消：长任务进行中中止，之后同一会话仍可继续提问（Agent 进程由 Daemon 保留或重启）。
  const slotA = router.key(dm(a), "chat")
  const controller = new AbortController()
  const started = Date.now()
  const pending = ask(a, "Write a 3000-word story about a lighthouse keeper. Reply with the story only.", { signal: controller.signal })
  const cancelTimer = setTimeout(() => controller.abort(), 3000)
  const cancelled = await pending
  clearTimeout(cancelTimer)
  if (cancelled.ok) console.log(`取消用例未触发：模型 ${(Date.now() - started) / 1000} 秒内已完成，跳过`)
  else {
    assert.ok(cancelled.error === "aborted" || cancelled.error === "timeout", `取消后的失败码异常：${cancelled.error}`)
    console.log(`取消 OK（${cancelled.error}，${Date.now() - started} ms）`)
  }
  const afterCancel = await ask(a, "Reply with the single word: ready")
  assert.ok(afterCancel.ok, `取消后继续提问失败：${afterCancel.error}`)

  // 超时：超过给定时限的请求按超时失败；模型过快时如实跳过。
  const limited = await ask(b, "List the numbers 1 to 600, one per line, no other text.", { timeoutSec: 8 })
  if (limited.ok) console.log("超时用例未触发：模型 8 秒内已完成，跳过")
  else {
    assert.equal(limited.error, "timeout", `超时后的失败码异常：${limited.error}`)
    console.log("超时 OK")
  }

  // 断线：停止 Daemon 后提问按「电脑未连接」失败；重新启动后恢复。
  const tree = await daemonTree()
  // Win32_Process.ExecutablePath 对部分进程可能读不到（null）：这类进程按未知来源记为 Agent 侧，
  // 不能让 toLowerCase() 直接抛 TypeError。
  const agentProcesses = tree.filter(row => !underHome(row.ExecutablePath))
  console.log(`Daemon 进程树：${tree.length} 个进程（其中 Agent 侧 ${agentProcesses.length} 个：${[...new Set(agentProcesses.map(row => row.Name))].join("、") || "无"}）`)
  const stopped = await daemon(["stop"])
  assert.equal(stopped.code, 0, `停止 Daemon 失败：${stopped.err}`)
  await waitForState("offline", "等待 Daemon 离线", 15_000)
  const offline = await ask(a, "Reply with the single word: ping")
  assert.ok(!offline.ok && offline.error === "acp_host_offline", `Daemon 停止后应报电脑未连接，实际：${offline.error || "成功"}`)
  console.log("断线提示 OK（acp_host_offline）")
  const orphanDeadline = Date.now() + 20_000
  let left = tree
  while (left.length && Date.now() < orphanDeadline) {
    await sleep(500)
    const alive = new Set((await listProcesses()).map(row => row.ProcessId))
    left = tree.filter(row => alive.has(row.ProcessId))
  }
  assert.deepEqual(left.map(row => `${row.Name}(${row.ProcessId})`), [], "Daemon 停止后仍有进程残留")
  console.log(`进程树清理 OK（${tree.length} 个进程全部退出）`)

  const restarted = await daemon(["start"])
  assert.equal(restarted.code, 0, `重新启动 Daemon 失败：${restarted.err}`)
  await waitForState("online", "等待 Daemon 重新上线")
  const recovered = await ask(b, "Reply with the single word: back")
  assert.ok(recovered.ok, `Daemon 恢复后提问失败：${recovered.error}`)
  console.log("恢复 OK")

  if (secure) {
    // 证书换发：与到期续期是同一条代码路径（同一把密钥、新证书）。做法与 local-acp.md 第 13 节「证书续期」判据相同——
    // 公开主机名换成证书还没覆盖的名字后重启接入监听；已配对的 Daemon 只认公钥指纹，不需要重新配对就能连上。
    const tlsFile = path.join(loader.configDir(), "acp-daemon-tls.json")
    const record = JSON.parse(readFileSync(tlsFile, "utf8"))
    await listener.close()
    listener = await startDaemonListener({
      listen: { host: "127.0.0.1", port, publicUrl: `wss://localhost:${port}`, secure, releaseDir: RELEASE_DIR },
      registry, secrets: new AcpSecretStore(loader.configDir()), downloadOrigin: "http://127.0.0.1:3111",
    })
    const reissued = JSON.parse(readFileSync(tlsFile, "utf8"))
    assert.notEqual(reissued.cert, record.cert, "换发后应是一张新证书")
    // DPAPI 每次保护都重新加盐，同一把私钥重新落盘后密文必然不同：只在内存里比较解开后的私钥，
    // 用布尔断言，失败时也不会把密文或明文打进日志。
    const unprotect = blob => dpapiProtector().unprotect(Buffer.from(blob, "base64"))
    assert.equal(unprotect(reissued.key).equals(unprotect(record.key)), true, "换发必须沿用同一把私钥")
    // 记录里的名字可能带 dns: / ip: 前缀，按去掉前缀后的名字比对。
    const plainNames = Array.isArray(reissued.names) ? reissued.names.map(name => String(name).replace(/^(dns|ip):/i, "")) : []
    assert.ok(plainNames.includes("localhost") && plainNames.includes("127.0.0.1"),
      `换发后的证书名应同时包含新的公开主机名和原有名字，实际：${JSON.stringify(reissued.names)}`)
    const validTo = pem => new X509Certificate(pem).validTo
    assert.ok(Date.parse(validTo(reissued.cert)) > Date.parse(validTo(record.cert)), "换发后的有效期应当向后顺延")
    assert.equal(createHash("sha256").update(new X509Certificate(reissued.cert).publicKey.export({ type: "spki", format: "der" })).digest("hex"),
      publicKeyPin, "换发后的公钥指纹必须不变")
    await waitForState("online", "等待 Daemon 在证书换发后重新上线", 60_000)
    const renewed = await ask(b, "Reply with the single word: renewed")
    assert.ok(renewed.ok, `证书换发后提问失败：${renewed.error}`)
    console.log(`证书换发 OK（同一把密钥、新证书、公钥指纹不变；已配对电脑免重配重新上线；有效期至 ${validTo(record.cert)} → ${validTo(reissued.cert)}）`)
  }

  save({ ...policy, blocked: [a] })
  await denied(a)
  const deadline = Date.now() + 5000
  while (router.listSessions(dm(a)).length && Date.now() < deadline) await sleep(100)
  assert.equal(router.listSessions(dm(a)).length, 0, "撤权后主话题和分支话题的会话记录仍未清除")
  assert.ok([...sessions.keys()].filter(key => key.split("|")[1] === dm(a)).every(key => !client.hasSession(key)))

  // 撤销：令牌立即失效、常驻进程退出且不再重连；用旧配置再启动也只会被平台拒绝（4000），必须重新配对。
  const treeBeforeRevoke = await daemonTree()
  listener.service.revoke(HOST_ID)
  assert.equal(nodeState(), "revoked", "撤销后电脑应显示为已撤销")
  const daemonLog = path.join(daemonHome, "logs", "daemon.log")
  const refusals = () => existsSync(daemonLog) ? (readFileSync(daemonLog, "utf8").match(/连接关闭 code=4000/g) ?? []).length : 0
  const waitForRefusals = async (count, label) => {
    const deadline = Date.now() + 20_000
    while (refusals() < count && Date.now() < deadline) await sleep(300)
    assert.equal(refusals() >= count, true, `${label}：Daemon 日志里应有 ${count} 条被平台拒绝（4000）的记录，实际 ${refusals()} 条`)
  }
  const waitForGone = async (pids, label) => {
    const deadline = Date.now() + 20_000
    let left = pids
    while (left.length && Date.now() < deadline) {
      await sleep(500)
      const alive = new Set((await listProcesses()).map(row => row.ProcessId))
      left = pids.filter(pid => alive.has(pid))
    }
    assert.deepEqual(left, [], `${label}后仍有进程残留：PID ${left.join("、")}`)
  }
  await waitForRefusals(1, "撤销后")
  await waitForGone(treeBeforeRevoke.map(row => row.ProcessId), "撤销")
  const staleRestart = await daemon(["start"])
  assert.equal(staleRestart.code, 0, `用旧配置重启 Daemon 失败：${staleRestart.err}`)
  await waitForRefusals(2, "用旧配置重启后")
  assert.equal(nodeState(), "revoked", "被撤销的电脑不应重新上线")
  // 第二次被拒绝后的常驻进程是新起的：按可执行路径所在目录等它退出。
  {
    const deadline = Date.now() + 20_000
    let left = []
    do {
      await sleep(500)
      left = (await listProcesses()).filter(row => underHome(row.ExecutablePath))
    } while (left.length && Date.now() < deadline)
    assert.deepEqual(left.map(row => `${row.Name}(${row.ProcessId})`), [], "用旧配置重启被拒后常驻进程仍在运行")
  }
  console.log(`撤销 OK（旧令牌立即失效，${treeBeforeRevoke.length} 个进程全部退出；用旧配置重启仍被平台拒绝）`)

  const extraChecks = [secure ? "错误公钥指纹被拒" : null, secure ? "证书换发免重配" : null, "撤销后旧令牌失效"].filter(Boolean).join(" · ")
  console.log(`PASS ${preset}${model === "-" ? "" : `/${model}`} · 3 个独立会话 · 3 次原会话续聊 · 取消 / 超时 / 断线 / 恢复 · 名单外和撤权请求均被拒绝 · ${extraChecks}`)
} finally {
  if (daemonExe && existsSync(path.join(daemonHome, "config.json"))) await daemon(["stop"], 15_000).catch(() => undefined)
  client?.close()
  store?.close()
  await listener?.close().catch(() => undefined)
  await sleep(500)
  // daemon stop 没生效时，常驻进程仍占用临时目录里的 EXE，rmSync 会 EPERM 并掩盖真正的失败原因。
  // 只结束可执行路径确实在本次临时目录下的进程。
  try {
    const leftovers = (await listProcesses()).filter(row => underHome(row.ExecutablePath))
    if (leftovers.length) {
      console.error(`清理：结束本次运行残留的 Daemon 进程 ${leftovers.map(row => `${row.Name}(${row.ProcessId})`).join("、")}`)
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
  rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
