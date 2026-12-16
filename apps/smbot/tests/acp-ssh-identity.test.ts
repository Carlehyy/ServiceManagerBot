import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { sshCommandArgs } from "../src/agent/acp/launch.js"
import { parseScannedHostKey, runSshCommand, scanSshHost, sshAddressKey, sshConnectionArgs, sshIdentityPaths, sshKnownHostsOption, trustedSshHost, trustSshHost } from "../src/agent/acp/ssh-identity.js"

const dirs: string[] = []
const host = { id: "workstation", ownerId: 2, target: "member@127.0.0.1", port: 22316 }
const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)])
/** 另一把格式合法的 Ed25519 公钥：保留 19 字节的类型与长度头，只换 32 字节的密钥本体。 */
const otherKey = Buffer.concat([key.subarray(0, 19), Buffer.alloc(32, 9)])
const output = `127.0.0.1 ssh-ed25519 ${key.toString("base64")}\n`
const runner = async () => ({ code: 0, stdout: output, stderr: "" })
const temp = () => { const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-ssh-")); dirs.push(dir); return dir }
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe("成员 SSH 身份", () => {
  it("按成员、主机和连接地址隔离材料", () => {
    const dir = temp()
    const first = sshIdentityPaths(dir, host)
    expect(first.identityFile).not.toBe(sshIdentityPaths(dir, { ...host, ownerId: 3 }).identityFile)
    expect(first.identityFile).not.toBe(sshIdentityPaths(dir, { ...host, port: 2222 }).identityFile)
    expect(first.identityFile).not.toBe(sshIdentityPaths(dir, { ...host, target: "other@127.0.0.1" }).identityFile)
    expect(() => sshIdentityPaths(dir, { ...host, ownerId: undefined })).toThrow()
    expect(() => sshIdentityPaths(dir, { ...host, id: "../escape" })).toThrow()
  })

  it("地址口径：端口显式填 22 与留空是同一份材料，其它端口或地址才是另一份", () => {
    const dir = temp()
    const files = sshIdentityPaths(dir, { ...host, port: undefined })
    expect(sshIdentityPaths(dir, { ...host, port: 22 }).identityFile).toBe(files.identityFile)
    expect(sshAddressKey({ ...host, port: 22 })).toBe(sshAddressKey({ ...host, port: undefined }))
    expect(sshAddressKey({ ...host, port: 22 })).not.toBe(sshAddressKey({ ...host, port: 2222 }))
    expect(sshAddressKey({ ...host, target: "other@127.0.0.1", port: 22 })).not.toBe(sshAddressKey({ ...host, port: 22 }))
  })

  it("生成标准 Ed25519 SHA256 指纹并固定端口目标", () => {
    const result = parseScannedHostKey(output, "127.0.0.1", 22316)
    expect(result.fingerprint).toBe(`ssh-ed25519 SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`)
    expect(result.line).toBe(`[127.0.0.1]:22316 ssh-ed25519 ${key.toString("base64")}`)
    expect(() => parseScannedHostKey("127.0.0.1 ssh-ed25519 AAAA", "127.0.0.1")).toThrow()
    expect(() => parseScannedHostKey(output + output.replace(key.toString("base64"), Buffer.alloc(51, 1).toString("base64")), "127.0.0.1")).toThrow()
  })

  it("只保存用户确认过的指纹，变化时拒绝且保留原记录", async () => {
    const dir = temp()
    const scanned = await scanSshHost(host, runner)
    expect(trustedSshHost(dir, host, scanned)).toBe(false)
    await trustSshHost(dir, host, scanned.fingerprint, runner)
    expect(trustedSshHost(dir, host, scanned)).toBe(true)
    const before = readFileSync(sshIdentityPaths(dir, host).knownHostsFile, "utf8")
    await expect(trustSshHost(dir, host, "ssh-ed25519 SHA256:wrong", runner)).rejects.toThrow("指纹已变化")
    expect(readFileSync(sshIdentityPaths(dir, host).knownHostsFile, "utf8")).toBe(before)
  })

  /** 每个用例独占一个临时目录：统计一次性目录时不受并行用例影响。 */
  const scratch = () => {
    const dir = temp()
    vi.stubEnv("TEMP", dir)
    vi.stubEnv("TMP", dir)
    return dir
  }
  const hostkeyDirs = () => readdirSync(os.tmpdir()).filter(name => name.startsWith("smbot-hostkey-"))
  /** 选项值在引号内且 % 写成 %%，还原出客户端实际读写的文件路径。 */
  const optionFile = (args: readonly string[]) => args.find(arg => arg.startsWith("UserKnownHostsFile="))!
    .slice("UserKnownHostsFile=".length).replace(/^"|"$/g, "").replace(/%%/g, "%")
  interface Probe { args: string[]; file: string; existed: boolean; content: string }
  /** 模拟 ssh-keyscan 失败：客户端握手被拒绝认证，但主机公钥已写入一次性信任文件。
   *  观察值先记下、调用返回后再断言：runner 里的断言会被回退的 catch 吞掉，失败时只剩一句无关的“无法取得主机指纹”。 */
  const fallback = (probes: Probe[], writeKey = true, keyLine = `[127.0.0.1]:22316 ssh-ed25519 ${key.toString("base64")}\n`) =>
    async (command: string, args: string[]) => {
      if (/ssh-keyscan/.test(command)) return { code: 1, stdout: "", stderr: "choose_kex: unsupported KEX method" }
      const file = optionFile(args)
      const existed = existsSync(file)
      probes.push({ args, file, existed, content: existed ? readFileSync(file, "utf8") : "" })
      if (writeKey) writeFileSync(file, keyLine)
      return { code: 255, stdout: "", stderr: "Permission denied (publickey)" }
    }
  const expectedKey = parseScannedHostKey(output, "127.0.0.1", host.port)

  it("ssh-keyscan 失败时改用客户端握手取得同一把主机公钥，一次性信任文件用后即删", async () => {
    const dir = scratch()
    const probes: Probe[] = []
    const scanned = await scanSshHost(host, fallback(probes))
    expect(scanned).toEqual(expectedKey)
    expect(probes).toHaveLength(1)
    const { args, file, existed, content } = probes[0]!
    expect([existed, content]).toEqual([true, ""])
    expect(args.map(arg => arg.startsWith("UserKnownHostsFile=") ? "UserKnownHostsFile=<一次性文件>" : arg)).toEqual([
      "-F", process.platform === "win32" ? "NUL" : "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
      "-o", "UserKnownHostsFile=<一次性文件>", "-o", "GlobalKnownHostsFile=none", "-o", "VerifyHostKeyDNS=no", "-o", "UpdateHostKeys=no",
      "-o", "PermitLocalCommand=no", "-o", "ClearAllForwardings=yes", "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes",
      "-o", "PubkeyAuthentication=no", "-o", "PasswordAuthentication=no", "-o", "ChallengeResponseAuthentication=no",
      "-o", "HostbasedAuthentication=no", "-o", "GSSAPIAuthentication=no", "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "ConnectTimeout=8",
      "-p", "22316", "--", host.target, "exit",
    ])
    expect(args.join(" ")).not.toMatch(/(^|\s)-i(\s|$)|KbdInteractiveAuthentication/)
    expect(path.resolve(file).startsWith(path.join(dir, "smbot-hostkey-"))).toBe(true)
    expect(existsSync(file)).toBe(false)
    expect(hostkeyDirs()).toHaveLength(0)
    expect(existsSync(sshIdentityPaths(dir, host).knownHostsFile)).toBe(false)
  })

  it("ssh-keyscan 缺失、启动不了或超时同样回退", async () => {
    scratch()
    const probes: Probe[] = []
    for (const failure of ["OpenSSH 工具不可用", "SSH 操作超时"]) {
      const broken = async (command: string, args: string[]) => {
        if (/ssh-keyscan/.test(command)) throw new Error(failure)
        return fallback(probes)(command, args)
      }
      expect(await scanSshHost(host, broken)).toEqual(expectedKey)
    }
    expect(probes).toHaveLength(2)
    expect(hostkeyDirs()).toHaveLength(0)
  })

  it("ssh-keyscan 没有返回唯一主机密钥时同样回退，确认指纹时沿用回退结果", async () => {
    const dir = scratch()
    const probes: Probe[] = []
    await expect(scanSshHost(host, fallback(probes, false))).rejects.toThrow("无法取得主机指纹，请检查地址、端口和 SSH 服务")
    expect(probes).toHaveLength(1)
    expect(hostkeyDirs()).toHaveLength(0)
    const partial = async (command: string, args: string[]) => /ssh-keyscan/.test(command)
      ? { code: 0, stdout: "# 127.0.0.1:22316 SSH-2.0-OpenSSH\r\n", stderr: "" } : fallback(probes)(command, args)
    const scanned = await scanSshHost(host, partial)
    await expect(trustSshHost(dir, host, "ssh-ed25519 SHA256:wrong", partial)).rejects.toThrow("指纹已变化")
    expect(existsSync(sshIdentityPaths(dir, host).knownHostsFile)).toBe(false)
    await trustSshHost(dir, host, scanned.fingerprint, partial)
    expect(trustedSshHost(dir, host, scanned)).toBe(true)
    expect(hostkeyDirs()).toHaveLength(0)
  })

  it("带注释的主机公钥与 host,IP 形式的记录都能解析，回退得到与 keyscan 相同的结果", async () => {
    scratch()
    const base64 = key.toString("base64")
    // Linux 的 ssh-keygen -A 生成的主机密钥带注释；客户端写入时保留第四段。
    const commented = `[127.0.0.1]:22316 ssh-ed25519 ${base64} root@server-host\n`
    expect(parseScannedHostKey(commented, "127.0.0.1", host.port)).toEqual(expectedKey)
    // 老客户端 CheckHostIP 打开时会另写一条 IP 记录，密钥相同。
    const withIp = `10.0.0.8,127.0.0.1 ssh-ed25519 ${base64}\n127.0.0.1 ssh-ed25519 ${base64}\n`
    expect(parseScannedHostKey(withIp, "127.0.0.1", host.port)).toEqual(expectedKey)
    expect(await scanSshHost(host, fallback([], true, commented))).toEqual(expectedKey)
    // 注释不同但密钥相同仍是唯一；密钥不同才是“未取得唯一”。
    expect(() => parseScannedHostKey(commented + `[127.0.0.1]:22316 ssh-ed25519 ${otherKey.toString("base64")}\n`, "127.0.0.1", host.port)).toThrow("未取得唯一")
  })

  it("首次检测与确认指纹可以走不同路径；两次之间密钥变化则拒绝且不写信任记录", async () => {
    const dir = scratch()
    const probes: Probe[] = []
    // 第一次 keyscan 成功，之后 keyscan 失败：检测走 keyscan，确认走客户端握手，同一把密钥照常确认。
    let keyscanOk = true
    const flaky = async (command: string, args: string[]) => {
      if (!/ssh-keyscan/.test(command)) return fallback(probes)(command, args)
      if (!keyscanOk) return { code: 1, stdout: "", stderr: "" }
      keyscanOk = false
      return { code: 0, stdout: output, stderr: "" }
    }
    const scanned = await scanSshHost(host, flaky)
    await trustSshHost(dir, host, scanned.fingerprint, flaky)
    expect(trustedSshHost(dir, host, scanned)).toBe(true)
    const before = readFileSync(sshIdentityPaths(dir, host).knownHostsFile, "utf8")

    // 两次握手之间服务端换了主机密钥：指纹对不上，拒绝且保留原记录。
    const replaced = otherKey.toString("base64")
    let round = 0
    const rotating = async (command: string, args: string[]) => {
      if (/ssh-keyscan/.test(command)) return { code: 1, stdout: "", stderr: "" }
      round += 1
      return fallback(probes, true, `[127.0.0.1]:22316 ssh-ed25519 ${round === 1 ? key.toString("base64") : replaced}\n`)(command, args)
    }
    const first = await scanSshHost(host, rotating)
    await expect(trustSshHost(dir, host, first.fingerprint, rotating)).rejects.toThrow("指纹已变化")
    expect(readFileSync(sshIdentityPaths(dir, host).knownHostsFile, "utf8")).toBe(before)
    expect(hostkeyDirs()).toHaveLength(0)
  })

  it("执行 SSH 工具不继承服务环境中的凭据、Node 注入参数或 SSH agent", async () => {
    for (const name of ["SMBOT_ACP_MASTER_KEY", "WELINK_AK", "WELINK_SK", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSH_AUTH_SOCK", "SSH_AGENT_PID"]) {
      vi.stubEnv(name, name === "NODE_OPTIONS" ? "--no-warnings" : "synthetic-never-forward")
    }
    const result = await runSshCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"])
    expect(result.code).toBe(0)
    const names = JSON.parse(result.stdout) as string[]
    for (const name of ["SMBOT_ACP_MASTER_KEY", "WELINK_AK", "WELINK_SK", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSH_AUTH_SOCK", "SSH_AGENT_PID"]) expect(names).not.toContain(name)
    expect(names.map(name => name.toUpperCase())).toContain("PATH")
  })

  it("信任文件路径独立引用，保留中文与空格并拒绝选项分隔符；路径里的 % 写成 %% 以免被当作记号展开", () => {
    expect(sshKnownHostsOption("D:\\团队 项目\\成员甲\\known_hosts", "win32")).toBe('UserKnownHostsFile="D:/团队 项目/成员甲/known_hosts"')
    expect(sshKnownHostsOption("D:\\100%\\known_hosts", "win32")).toBe('UserKnownHostsFile="D:/100%%/known_hosts"')
    // 反斜杠只在 Windows 路径里是分隔符，POSIX 路径原样保留。
    expect(sshKnownHostsOption("/srv/100%/a\\b", "linux")).toBe('UserKnownHostsFile="/srv/100%%/a\\b"')
    for (const file of ['D:/bad"path/known_hosts', "D:/bad\npath/known_hosts", "D:/bad\rpath/known_hosts", "D:/bad\0path/known_hosts"]) {
      expect(() => sshKnownHostsOption(file)).toThrow("SSH 信任文件路径无效")
    }
  })

  it("非交互连接隔绝服务账号默认密钥与 agent", () => {
    const identity = sshIdentityPaths(temp(), host)
    const args = sshConnectionArgs(host, identity, "printf ready")
    expect(args).toContain("BatchMode=yes")
    expect(args).toContain("IdentityAgent=none")
    expect(args).toContain("IdentitiesOnly=yes")
    expect(args).toContain("GlobalKnownHostsFile=none")
    expect(args).toContain(sshKnownHostsOption(identity.knownHostsFile))
    expect(args.slice(-3)).toEqual(["--", host.target, "printf ready"])
    expect(args).toContain(identity.identityFile)
  })

  it("助手启动、环境检测与连接检查引用的是同一个信任文件选项，三条路径没有各拼一份", () => {
    const identity = sshIdentityPaths(temp(), host)
    const launch = sshCommandArgs(host.target, host.port, "printf ready", identity, "win32")
    expect(launch.filter(arg => arg.startsWith("UserKnownHostsFile="))).toEqual([sshKnownHostsOption(identity.knownHostsFile, "win32")])
    expect(sshConnectionArgs(host, identity, "printf ready").filter(arg => arg.startsWith("UserKnownHostsFile="))).toEqual([sshKnownHostsOption(identity.knownHostsFile)])
    expect(launch.slice(-3)).toEqual(["--", host.target, "printf ready"])
  })
})
