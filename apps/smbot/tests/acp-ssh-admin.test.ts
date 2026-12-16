import Fastify, { type FastifyInstance } from "fastify"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AcpSshService, type SshCheckResult } from "../src/admin/acp-ssh.js"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { sshIdentityPaths, type SshIdentityHost } from "../src/agent/acp/ssh-identity.js"
import { atomicWriteJson, ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const fixtures: Array<{ baseDir: string; app: FastifyInstance }> = []
const fingerprint = `ssh-ed25519 SHA256:${"a".repeat(43)}`
const bearer = "synthetic-ssh-admin-token"
interface HostRow { id: string; ownerId: number; name: string; kind: "ssh"; os: "windows"; target: string; port?: number }
const host = (id: string, ownerId: number, port?: number): HostRow =>
  ({ id, ownerId, name: id, kind: "ssh", os: "windows", target: "member@127.0.0.1", ...(port === undefined ? {} : { port }) })

class FakeSsh extends AcpSshService {
  keyCall = vi.fn(async (_host: SshIdentityHost) => ({ publicKey: "ssh-ed25519 synthetic-public-key" }))
  checkCall = vi.fn(async (_host: SshIdentityHost): Promise<SshCheckResult> => ({ ok: true }))
  trustCall = vi.fn(async (_host: SshIdentityHost, _fingerprint: string): Promise<void> => {})
  override publicKey(host: SshIdentityHost) { return this.keyCall(host) }
  override check(host: SshIdentityHost) { return this.checkCall(host) }
  override trust(host: SshIdentityHost, value: string) { return this.trustCall(host, value) }
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.app.close()
    rmSync(fixture.baseDir, { recursive: true, force: true })
  }
})

async function setup() {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-ssh-admin-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-initial-password", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  auth.changePassword(1, env.SMBOT_ADMIN_PASSWORD, "synthetic-admin-password")
  const member = auth.createPlatformUser({ username: "h00100001", name: "成员甲", email: "member-a@example.com" })
  const other = auth.createPlatformUser({ username: "h00100002", name: "成员乙", email: "member-b@example.com" })
  if (!member.ok || !other.ok) throw new Error("合成账号创建失败")
  auth.changePassword(member.user.id, member.initialPassword, "synthetic-member-password")
  auth.changePassword(other.user.id, other.initialPassword, "synthetic-other-password")
  const headers = (id: number) => ({ cookie: `${SESSION_COOKIE}=${auth.createSession(id).token}` })
  const registry = new AcpRegistry(configDir, () => null)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  atomicWriteJson(loader.configPath(), { bot_display_name: "合成机器人" })
  loader.load()
  const data = { version: 2, hosts: [host("member-host", member.user.id), host("other-host", other.user.id)], profiles: [] }
  atomicWriteJson(registry.workspace.file, data)
  const service = new FakeSsh(configDir)
  const app = Fastify()
  fixtures.push({ baseDir, app })
  await registerAdminRoutes(app, { baseDir, loader, auth, env, token: bearer, ports: resolvePorts(env), hostDiagnostics: false, acpSsh: service, failDelayMs: 0, accessPolicy: () => loader.accessPolicy() })
  const send = (action: "key" | "check" | "trust", id = "member-host", sendHeaders: Record<string, string> = headers(member.user.id), body: Record<string, unknown> = {}) => app.inject({
    method: "POST", url: `/api/admin/acp/hosts/${id}/ssh/${action}`, headers: sendHeaders,
    payload: { revision: registry.workspace.read().revision, ...(action === "trust" ? { fingerprint } : {}), ...body },
  })
  return { app, auth, registry, service, data, send, headers, member: member.user, other: other.user }
}

describe("SSH 管理接口归属与认证", () => {
  it("成员只能操作本人主机的公钥、检查与信任，使用磁盘中的完整主机", async () => {
    const f = await setup()
    for (const action of ["key", "check", "trust"] as const) {
      const response = await f.send(action)
      expect(response.statusCode).toBe(200)
      expect(response.headers["cache-control"]).toBe("no-store")
      expect(response.json().revision).toBe(f.registry.workspace.read().revision)
    }
    expect(f.service.keyCall).toHaveBeenCalledWith(f.data.hosts[0])
    expect(f.service.checkCall).toHaveBeenCalledWith(f.data.hosts[0])
    expect(f.service.trustCall).toHaveBeenCalledWith(f.data.hosts[0], fingerprint)
  })

  it("他人主机与不存在主机返回相同结果，拒绝前不调用 SSH 服务", async () => {
    const f = await setup()
    for (const action of ["key", "check", "trust"] as const) {
      const foreign = await f.send(action, "other-host")
      const absent = await f.send(action, "missing-host")
      expect(foreign.statusCode).toBe(404)
      expect(foreign.json()).toEqual(absent.json())
    }
    expect(f.service.keyCall).not.toHaveBeenCalled()
    expect(f.service.checkCall).not.toHaveBeenCalled()
    expect(f.service.trustCall).not.toHaveBeenCalled()
  })

  it("管理员与独立 Bearer 可管理其他成员主机", async () => {
    const f = await setup()
    for (const headers of [f.headers(1), { authorization: `Bearer ${bearer}` }]) {
      const response = await f.send("check", "other-host", headers)
      expect(response.statusCode).toBe(200)
    }
    expect(f.service.checkCall).toHaveBeenCalledTimes(2)
  })

  it("成员 Cookie 与有效全局 Bearer 同时出现时保留 Bearer 管理能力", async () => {
    const f = await setup()
    const response = await f.send("check", "other-host", { ...f.headers(f.member.id), authorization: `Bearer ${bearer}` })
    expect(response.statusCode).toBe(200)
  })

  it("匿名、首次改密、已停用账号与跨站写入都在 SSH 操作前拒绝", async () => {
    const f = await setup()
    expect((await f.send("key", "member-host", {})).statusCode).toBe(401)
    const pending = f.auth.createPlatformUser({ username: "h00100003", name: "待改密成员", email: "pending@example.com" })
    if (!pending.ok) throw new Error("合成账号创建失败")
    expect((await f.send("key", "member-host", f.headers(pending.user.id))).statusCode).toBe(403)
    expect((await f.send("key", "member-host", { ...f.headers(f.member.id), origin: "https://other.example.com" })).statusCode).toBe(403)
    const cookie = f.headers(f.member.id)
    f.auth.setPlatformUserEnabled(f.member.id, false, 1)
    expect((await f.send("key", "member-host", cookie)).statusCode).toBe(401)
    expect(f.service.keyCall).not.toHaveBeenCalled()
  })

  it("过期版本、非法指纹及请求中的地址覆盖均不调用 SSH 服务", async () => {
    const f = await setup()
    expect((await f.send("check", "member-host", undefined, { revision: "stale" })).statusCode).toBe(409)
    expect((await f.send("trust", "member-host", undefined, { fingerprint: "bad" })).statusCode).toBe(400)
    expect((await f.send("check", "member-host", undefined, { target: "other@host" })).statusCode).toBe(400)
    expect(f.service.checkCall).not.toHaveBeenCalled()
    expect(f.service.trustCall).not.toHaveBeenCalled()
  })

  it("执行期间配置变化时拒绝将旧结果作为当前主机的成功状态", async () => {
    const f = await setup()
    f.service.checkCall.mockImplementationOnce(async () => {
      atomicWriteJson(f.registry.workspace.file, { ...f.data, hosts: f.data.hosts.map(h => ({ ...h, name: `${h.name}-changed` })) })
      return { ok: true }
    })
    expect((await f.send("check")).statusCode).toBe(409)
  })

  it("操作期间主机被删除或改了地址时清理刚生成的材料；工作区读不出来、或只是端口的写法变了时不动文件", async () => {
    type Fixture = Awaited<ReturnType<typeof setup>>
    const material = (f: Fixture, id: string, ownerId: number, port?: number) => {
      const files = sshIdentityPaths(f.service.configDir, host(id, ownerId, port))
      mkdirSync(path.dirname(files.identityFile), { recursive: true })
      writeFileSync(files.identityFile, "synthetic", "utf8")
      return files.identityFile
    }
    const generated = async () => ({ publicKey: "ssh-ed25519 synthetic-public-key" })
    const withHost = (f: Fixture, change: (item: HostRow) => HostRow) => ({ ...f.data, hosts: f.data.hosts.map(h => h.id === "member-host" ? change(h) : h) })

    const removed = await setup()
    let stale = ""
    material(removed, "other-host", removed.other.id)
    removed.service.keyCall.mockImplementationOnce(async () => {
      stale = material(removed, "member-host", removed.member.id)
      atomicWriteJson(removed.registry.workspace.file, { ...removed.data, hosts: removed.data.hosts.filter(h => h.id !== "member-host") })
      return generated()
    })
    expect((await removed.send("key")).statusCode).toBe(409)
    expect(existsSync(stale)).toBe(false)

    // 确认指纹期间主机被删除：刚写入的信任记录同样是孤儿材料。
    const trusted = await setup()
    material(trusted, "other-host", trusted.other.id)
    trusted.service.trustCall.mockImplementationOnce(async () => {
      stale = material(trusted, "member-host", trusted.member.id)
      atomicWriteJson(trusted.registry.workspace.file, { ...trusted.data, hosts: trusted.data.hosts.filter(h => h.id !== "member-host") })
    })
    expect((await trusted.send("trust")).statusCode).toBe(409)
    expect(existsSync(stale)).toBe(false)

    const moved = await setup()
    material(moved, "other-host", moved.other.id)
    moved.service.keyCall.mockImplementationOnce(async () => {
      stale = material(moved, "member-host", moved.member.id)
      atomicWriteJson(moved.registry.workspace.file, withHost(moved, h => ({ ...h, target: "member@10.0.0.8" })))
      return generated()
    })
    expect((await moved.send("key")).statusCode).toBe(409)
    expect(existsSync(stale)).toBe(false)

    const unreadable = await setup()
    material(unreadable, "other-host", unreadable.other.id)
    unreadable.service.keyCall.mockImplementationOnce(async () => {
      stale = material(unreadable, "member-host", unreadable.member.id)
      writeFileSync(unreadable.registry.workspace.file, "{ not json", "utf8")
      return generated()
    })
    expect((await unreadable.send("key")).statusCode).toBe(409)
    expect(existsSync(stale)).toBe(true)

    // 工作区文件被移走（读不到现行配置）时同样无法判断主机是否还在。
    const missing = await setup()
    material(missing, "other-host", missing.other.id)
    missing.service.keyCall.mockImplementationOnce(async () => {
      stale = material(missing, "member-host", missing.member.id)
      rmSync(missing.registry.workspace.file)
      return generated()
    })
    expect((await missing.send("key")).statusCode).toBe(409)
    expect(existsSync(stale)).toBe(true)

    // 端口从留空改成显式 22：配置版本确实变了，但材料目录没变，不能当成地址变更删掉。
    const sameAddress = await setup()
    material(sameAddress, "other-host", sameAddress.other.id)
    atomicWriteJson(sameAddress.registry.workspace.file, withHost(sameAddress, h => ({ ...h, port: undefined })))
    sameAddress.service.keyCall.mockImplementationOnce(async () => {
      stale = material(sameAddress, "member-host", sameAddress.member.id, undefined)
      atomicWriteJson(sameAddress.registry.workspace.file, withHost(sameAddress, h => ({ ...h, port: 22 })))
      return generated()
    })
    expect((await sameAddress.send("key")).statusCode).toBe(409)
    expect(existsSync(stale)).toBe(true)

    // 以上每种情形都不碰他人主机的材料。
    for (const f of [removed, trusted, moved, unreadable, missing, sameAddress]) {
      expect(existsSync(sshIdentityPaths(f.service.configDir, host("other-host", f.other.id)).identityFile)).toBe(true)
    }
  })

  it("未知底层错误只返回固定建议，不泄露进程内容", async () => {
    const f = await setup()
    f.service.checkCall.mockRejectedValueOnce(new Error("synthetic-secret-token-never-expose"))
    const response = await f.send("check")
    expect(response.statusCode).toBe(502)
    expect(response.body).not.toContain("synthetic-secret-token-never-expose")
    expect(response.json().error).toContain("SSH 操作失败")
  })
})
