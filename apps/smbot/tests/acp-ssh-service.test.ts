import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AcpSshService } from "../src/admin/acp-ssh.js"
import { parseScannedHostKey, trustSshHost, type SshCommandRunner } from "../src/agent/acp/ssh-identity.js"

const dirs: string[] = []
const host = { id: "desktop", ownerId: 2, target: "member@127.0.0.1", port: 22316, os: "windows" as const }
const key = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)])
const output = `127.0.0.1 ssh-ed25519 ${key.toString("base64")}\n`
const temp = () => { const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-ssh-service-")); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe("SSH 管理服务", () => {
  it("首次检测只返回待确认指纹，不试密码或执行远端命令", async () => {
    const calls: string[] = []
    const service = new AcpSshService(temp(), async command => { calls.push(command); return { code: 0, stdout: output, stderr: "" } })
    expect(await service.check(host)).toEqual({ ok: false, requiresTrust: true, fingerprint: parseScannedHostKey(output, "127.0.0.1", host.port).fingerprint })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatch(/ssh-keyscan/)
  })

  it("信任后验证原账号的非交互通道", async () => {
    const calls: string[][] = []
    const runner: SshCommandRunner = async (command, args) => {
      calls.push(args)
      return /ssh-keyscan/.test(command) ? { code: 0, stdout: output, stderr: "" } : { code: 0, stdout: "SMBOT_SSH_READY", stderr: "" }
    }
    const dir = temp()
    await trustSshHost(dir, host, parseScannedHostKey(output, "127.0.0.1", host.port).fingerprint, runner)
    const service = new AcpSshService(dir, runner)
    expect(await service.check(host)).toEqual({ ok: true })
    expect(calls.at(-1)).toContain("BatchMode=yes")
    expect(calls.at(-1)?.at(-1)).toMatch(/powershell.exe.*EncodedCommand/)
  })

  it("认证被拒绝只返回固定建议，不带子进程秘密", async () => {
    const dir = temp()
    const runner: SshCommandRunner = async command => /ssh-keyscan/.test(command)
      ? { code: 0, stdout: output, stderr: "" } : { code: 255, stdout: "", stderr: "Permission denied token=never-expose" }
    await trustSshHost(dir, host, parseScannedHostKey(output, "127.0.0.1", host.port).fingerprint, runner)
    await expect(new AcpSshService(dir, runner).check(host)).rejects.toThrow("密钥登录被拒绝")
    try { await new AcpSshService(dir, runner).check(host) } catch (error) { expect(String(error)).not.toContain("never-expose") }
  })

  it.each([
    ["ssh: connect to host 127.0.0.1 port 22316: Connection refused", "连接被目标电脑拒绝"],
    ["ssh: connect to host 127.0.0.1 port 22316: Connection timed out", "连接超时"],
    ["ssh: Could not resolve hostname workstation.invalid: No such host is known.", "无法解析 SSH 主机地址"],
  ])("把常见网络失败翻译成固定建议，不把 ssh 原始输出返回给用户：%s", async (stderr, expected) => {
    const dir = temp()
    let checking = false
    const runner: SshCommandRunner = async command => {
      if (/ssh-keyscan/.test(command)) return { code: 0, stdout: output, stderr: "" }
      if (!checking) return { code: 0, stdout: output, stderr: "" }
      return { code: 255, stdout: "", stderr: `${stderr} token=never-expose` }
    }
    await trustSshHost(dir, host, parseScannedHostKey(output, "127.0.0.1", host.port).fingerprint, runner)
    checking = true
    try {
      await new AcpSshService(dir, runner).check(host)
      expect.unreachable("连接失败时应抛出固定建议")
    } catch (error) {
      expect(String(error)).toContain(expected)
      expect(String(error)).not.toContain("never-expose")
    }
  })

  it("连接检查超时也转换成可操作的固定建议", async () => {
    const dir = temp()
    let checking = false
    const runner: SshCommandRunner = async command => {
      if (/ssh-keyscan/.test(command)) return { code: 0, stdout: output, stderr: "" }
      if (!checking) return { code: 0, stdout: output, stderr: "" }
      throw new Error("SSH 操作超时")
    }
    await trustSshHost(dir, host, parseScannedHostKey(output, "127.0.0.1", host.port).fingerprint, runner)
    checking = true
    await expect(new AcpSshService(dir, runner).check(host)).rejects.toThrow("连接超时")
  })
})
