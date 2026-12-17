import { createHash, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { remoteTransportEnv, sshKnownHostsOption } from "./launch.js"

export { sshKnownHostsOption } from "./launch.js"

export interface SshIdentity { identityFile: string; knownHostsFile: string }
export interface SshIdentityHost { id: string; ownerId?: number; target: string; port?: number; os?: "windows" | "linux" }
export interface SshCommandResult { code: number; stdout: string; stderr: string }
export type SshCommandRunner = (command: string, args: string[], timeoutMs?: number) => Promise<SshCommandResult>

export type SshFailureKind = "changed" | "unknown" | "denied" | "resolve" | "timeout" | "refused" | "other"

/** 只按 OpenSSH 的稳定错误片段分类；调用方负责翻译成固定文案，不把 stderr 原文交给浏览器。 */
export function sshFailureKind(stderr: string): SshFailureKind {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return "changed"
  if (/Host key verification failed/i.test(stderr)) return "unknown"
  if (/Permission denied/i.test(stderr)) return "denied"
  if (/Could not resolve hostname|Name or service not known|No such host is known/i.test(stderr)) return "resolve"
  if (/timed out|operation timed out/i.test(stderr)) return "timeout"
  if (/Connection refused/i.test(stderr)) return "refused"
  return "other"
}

const ID = /^[a-z][a-z0-9_-]{0,47}$/
const locks = new Map<string, Promise<unknown>>()

/** 材料按“地址 + 端口”区分，端口缺省即 22：显式填 22 与留空是同一份材料。判断地址是否变化时也用这个口径，
 *  否则只改端口栏的写法就会把正在使用的私钥与信任记录当成旧地址材料删掉。 */
export function sshAddressKey(host: { target: string; port?: number }): string { return JSON.stringify([host.target, host.port ?? 22]) }

/** 地址变化后使用新材料，旧目标的信任不会隐式授予新地址。 */
export function sshIdentityPaths(configDir: string, host: SshIdentityHost): SshIdentity {
  if (!ID.test(host.id) || !Number.isSafeInteger(host.ownerId) || host.ownerId! < 1) throw new Error("主机缺少有效的成员归属")
  const target = createHash("sha256").update(sshAddressKey(host)).digest("hex").slice(0, 24)
  const dir = path.join(configDir, "acp-ssh", String(host.ownerId), host.id, target)
  return { identityFile: path.join(dir, "id_ed25519"), knownHostsFile: path.join(dir, "known_hosts") }
}

export function sshTool(name: "ssh" | "ssh-keygen" | "ssh-keyscan"): string {
  const system = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", `${name}.exe`)
  return process.platform === "win32" && existsSync(system) ? system : name
}

export const runSshCommand: SshCommandRunner = (command, args, timeoutMs = 20_000) => new Promise((resolve, reject) => {
  const env = remoteTransportEnv(process.env)
  const child = spawn(command, args, { cwd: os.homedir(), env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = "", stderr = "", size = 0
  let failed = false
  const timer = setTimeout(() => { failed = true; child.kill(); reject(new Error("SSH 操作超时")) }, timeoutMs)
  const receive = (which: "stdout" | "stderr", chunk: Buffer) => {
    size += chunk.length
    if (size > 512 * 1024) { failed = true; child.kill(); clearTimeout(timer); reject(new Error("SSH 返回内容过大")); return }
    if (which === "stdout") stdout += chunk.toString("utf8")
    else stderr += chunk.toString("utf8")
  }
  child.stdout.on("data", chunk => receive("stdout", chunk))
  child.stderr.on("data", chunk => receive("stderr", chunk))
  child.once("error", () => { failed = true; clearTimeout(timer); reject(new Error("OpenSSH 工具不可用")) })
  child.once("close", code => { clearTimeout(timer); if (!failed) resolve({ code: code ?? 1, stdout, stderr }) })
})

async function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(operation)
  locks.set(key, current)
  try { return await current } finally { if (locks.get(key) === current) locks.delete(key) }
}

function publicKey(file: string): string {
  const value = readFileSync(`${file}.pub`, "utf8").trim()
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: .*)?$/.test(value)) throw new Error("SSH 公钥文件无效")
  return value
}

/** 私钥仅服务账号读取，不把登录密码或密钥内容交给浏览器。 */
export async function ensureSshIdentity(configDir: string, host: SshIdentityHost, runner = runSshCommand): Promise<{ publicKey: string }> {
  const files = sshIdentityPaths(configDir, host)
  return serialized(files.identityFile, async () => {
    const dir = path.dirname(files.identityFile)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform === "win32") {
      const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME
      if (!user) throw new Error("无法识别运行账号，未启用 SSH 密钥")
      const directoryAcl = await runner("icacls.exe", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)(F)`])
      if (directoryAcl.code !== 0) throw new Error("无法限制 SSH 身份目录权限")
    }
    if (!existsSync(files.identityFile)) {
      const staging = path.join(dir, `key-${randomUUID()}`)
      try {
        const generated = await runner(sshTool("ssh-keygen"), ["-q", "-t", "ed25519", "-N", "", "-C", `smbot-${host.ownerId}-${host.id}`, "-f", staging])
        if (generated.code !== 0) throw new Error("无法生成 SSH 专用密钥")
        chmodSync(staging, 0o600)
        if (process.platform === "win32") {
          const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME
          if (!user) throw new Error("无法识别运行账号，未启用 SSH 密钥")
          const acl = await runner("icacls.exe", [staging, "/inheritance:r", "/grant:r", `${user}:(R,W)`])
          if (acl.code !== 0) throw new Error("无法限制 SSH 私钥文件权限")
        }
        renameSync(`${staging}.pub`, `${files.identityFile}.pub`)
        renameSync(staging, files.identityFile)
      } finally {
        rmSync(staging, { force: true })
        rmSync(`${staging}.pub`, { force: true })
      }
    }
    return { publicKey: publicKey(files.identityFile) }
  })
}

export interface ScannedHostKey { fingerprint: string; line: string }

/** 只接受一个 Ed25519 主机密钥，确认时保存同一个 key，避免二次接受新密钥。
 *  keyscan 输出三段；客户端握手写入的主机公钥可能带注释（Linux 的 ssh-keygen -A 生成的就是这样），第四段起忽略。 */
export function parseScannedHostKey(output: string, hostname: string, port = 22): ScannedHostKey {
  const found = new Set<string>()
  for (const raw of output.split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/)
    if (parts.length >= 3 && parts[1] === "ssh-ed25519" && /^[A-Za-z0-9+/]+={0,2}$/.test(parts[2]!)) found.add(parts[2]!)
  }
  if (found.size !== 1) throw new Error("未取得唯一的 SSH 主机密钥，请核对地址与端口")
  const key = [...found][0]!
  const bytes = Buffer.from(key, "base64")
  if (bytes.length !== 51 || bytes.readUInt32BE(0) !== 11 || bytes.subarray(4, 15).toString() !== "ssh-ed25519" || bytes.readUInt32BE(15) !== 32) {
    throw new Error("SSH 主机密钥格式无效")
  }
  const fingerprint = `ssh-ed25519 SHA256:${createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "")}`
  const target = port === 22 ? hostname : `[${hostname}]:${port}`
  return { fingerprint, line: `${target} ssh-ed25519 ${key}` }
}

/** 系统自带的 ssh-keyscan 可能无法与较新服务端协商密钥交换（Windows 9.5 对 sntrup761x25519 报 choose_kex 错误），机器繁忙时也会间歇失败。
 *  回退用同一客户端完成握手：主机公钥写入一次性临时文件，读出即删。信任模型与 keyscan 相同，结果只是待确认的候选指纹，确认前不用于任何连接，
 *  因此这里不校验主机密钥，并关闭所有能关的认证方式。客户端仍会先尝试 none 认证：服务端照例拒绝后会话即结束；
 *  个别允许空账号登录的服务端会建立会话，此时远端只执行一次无副作用的 exit。 */
async function probeHostKey(host: SshIdentityHost, hostname: string, runner: SshCommandRunner): Promise<ScannedHostKey | null> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-hostkey-"))
  const file = path.join(dir, "known_hosts")
  try {
    writeFileSync(file, "", { mode: 0o600, flag: "wx" })
    await runner(sshTool("ssh"), [
      "-F", process.platform === "win32" ? "NUL" : "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
      "-o", sshKnownHostsOption(file), "-o", "GlobalKnownHostsFile=none", "-o", "VerifyHostKeyDNS=no", "-o", "UpdateHostKeys=no",
      // -F 只排除用户级配置：系统级 ssh_config 里认证后才生效的本地命令与端口转发也一并关掉。
      "-o", "PermitLocalCommand=no", "-o", "ClearAllForwardings=yes",
      "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes", "-o", "PubkeyAuthentication=no", "-o", "PasswordAuthentication=no",
      // 用旧选项名：较老的客户端不认识 KbdInteractiveAuthentication，新版本仍把它作为别名接受。
      "-o", "ChallengeResponseAuthentication=no", "-o", "HostbasedAuthentication=no", "-o", "GSSAPIAuthentication=no",
      "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "ConnectTimeout=8",
      "-p", String(host.port ?? 22), "--", host.target, "exit",
    ], 15_000)
    const content = readFileSync(file, "utf8")
    return content.trim() ? parseScannedHostKey(content, hostname, host.port) : null
  } catch {
    return null
  } finally {
    // 超时分支刚终止客户端，Windows 上文件句柄释放得稍晚，带重试删除，不让清理异常盖住真正的结果。
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 尽力而为 */ }
  }
}

export async function scanSshHost(host: SshIdentityHost, runner = runSshCommand): Promise<ScannedHostKey> {
  const hostname = host.target.split("@").at(-1)!
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(hostname)) throw new Error("请填写有效的 SSH 主机地址")
  // keyscan 缺失、启动不了或超时（runner 抛出）与返回非零同样处理：都改用客户端握手。
  const scanned = await runner(sshTool("ssh-keyscan"), ["-T", "8", "-t", "ed25519", "-p", String(host.port ?? 22), hostname], 12_000)
    .then((result) => (result.code === 0 ? result.stdout : ""), () => "")
  try { return parseScannedHostKey(scanned, hostname, host.port) } catch { /* 继续用客户端握手取得同一把主机公钥 */ }
  const probed = await probeHostKey(host, hostname, runner)
  if (!probed) throw new Error("无法取得主机指纹，请检查地址、端口和 SSH 服务")
  return probed
}

export function trustedSshHost(configDir: string, host: SshIdentityHost, key: ScannedHostKey): boolean {
  try { return readFileSync(sshIdentityPaths(configDir, host).knownHostsFile, "utf8").trim() === key.line } catch { return false }
}

export async function trustSshHost(configDir: string, host: SshIdentityHost, fingerprint: string, runner = runSshCommand): Promise<void> {
  const key = await scanSshHost(host, runner)
  if (key.fingerprint !== fingerprint) throw new Error("主机指纹已变化，请重新检测并核对")
  const files = sshIdentityPaths(configDir, host)
  await serialized(files.identityFile, async () => {
    mkdirSync(path.dirname(files.knownHostsFile), { recursive: true, mode: 0o700 })
    const staging = `${files.knownHostsFile}.${randomUUID()}.tmp`
    try {
      writeFileSync(staging, `${key.line}\n`, { mode: 0o600, flag: "wx" })
      renameSync(staging, files.knownHostsFile)
    } finally { rmSync(staging, { force: true }) }
  })
}

export function sshConnectionArgs(host: SshIdentityHost, identity: SshIdentity, script: string): string[] {
  return ["-F", process.platform === "win32" ? "NUL" : "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes", "-o", "GlobalKnownHostsFile=none", "-o", sshKnownHostsOption(identity.knownHostsFile),
    "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    "-i", identity.identityFile, "-p", String(host.port ?? 22), "--", host.target, script]
}
