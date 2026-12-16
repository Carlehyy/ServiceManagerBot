/**
 * 管理端远端 ACP 环境接口（POST /api/admin/acp/environments 与 /install）的回归测试。
 * 请求全部经进程内注入完成：不监听端口、不联网；环境服务是内存替身，不执行真实 ssh、检测或安装。
 */
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { AcpRegistry } from "../src/agent/acp/registry.js"
import { sshIdentityPaths } from "../src/agent/acp/ssh-identity.js"
import { serializeWorkspace } from "../src/agent/acp/workspace.js"
import { ConfigLoader } from "../src/config/loader.js"
import { resolvePorts } from "../src/config/ports.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const TOKEN = "synthetic-environment-token"
const NO_HOST = "主机未登记或无权访问，请先刷新主机清单"
const ENVIRONMENTS = ["zcode", "codeagent", "deepseek"].map((id) => ({ id, name: id, installed: id !== "deepseek", command: id, installPackages: id === "deepseek" ? ["@openma/deepseek-harness-acp"] : [], instructions: "" }))

const fixtures: Array<{ baseDir: string; apps: FastifyInstance[] }> = []
afterEach(async () => {
  for (const { baseDir, apps } of fixtures.splice(0)) {
    await Promise.all(apps.map((app) => app.close()))
    rmSync(baseDir, { recursive: true, force: true })
  }
})

async function setup() {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-env-"))
  const configDir = path.join(baseDir, CONFIG_DIR_NAME)
  const registry = new AcpRegistry(configDir, () => null)
  const loader = new ConfigLoader(baseDir, undefined, registry)
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-password-for-local-test", SMBOT_DATA_MODE: "isolated" }
  const auth = new AuthService({ dir: configDir, env })
  const created = auth.createPlatformUser({ username: "a00002001", name: "成员一", email: "a00002001@example.com" })
  if (!created.ok) throw new Error("无法创建测试账号")
  auth.changePassword(created.user.id, created.initialPassword, "synthetic-member-pass")
  const mine = { id: "dev-a", ownerId: created.user.id, name: "成员主机", kind: "ssh" as const, os: "linux" as const, target: "a@example", port: 2222 }
  const theirs = { id: "dev-b", ownerId: 1, name: "管理员主机", kind: "ssh" as const, os: "windows" as const, target: "b@example" }
  writeFileSync(path.join(configDir, "acp-workspace.json"), serializeWorkspace({ version: 2, hosts: [mine, theirs], profiles: [] }), "utf8")
  // 替身在 install 之后才把 deepseek 报成已安装，模拟“安装后复检到运行入口”。
  const state = { deepseekInstalled: false }
  const service = {
    inspect: vi.fn(async () => ({ environments: ENVIRONMENTS.map((entry) => entry.id === "deepseek" ? { ...entry, installed: state.deepseekInstalled } : entry) })),
    install: vi.fn(async () => { state.deepseekInstalled = true }),
  }
  const app = Fastify()
  fixtures.push({ baseDir, apps: [app] })
  await registerAdminRoutes(app, {
    baseDir, loader, auth, env, token: TOKEN, ports: resolvePorts(env), hostDiagnostics: false,
    acpEnvironments: service, accessPolicy: () => loader.accessPolicy(),
  })
  const post = (headers: Record<string, string>, url: string, payload: unknown) =>
    app.inject({ method: "POST", url, headers, payload: payload as InjectOptions["payload"] }).then((response) => ({ statusCode: response.statusCode, json: <T = any>() => response.json<T>() }))
  return {
    configDir, mine, theirs, service, post,
    member: { cookie: `${SESSION_COOKIE}=${auth.createSession(created.user.id).token}` },
    admin: { cookie: `${SESSION_COOKIE}=${auth.createSession(1).token}` },
    bearer: { authorization: `Bearer ${TOKEN}` },
    revision: () => registry.workspace.read().revision,
  }
}

describe("环境检测与安装", () => {
  it("必须指定已登记且自己名下的主机；他人主机与未登记主机不给区分", async () => {
    const w = await setup()
    const revision = w.revision()
    expect((await w.post({}, "/api/admin/acp/environments", { revision, hostId: "dev-a" })).statusCode).toBe(401)
    expect((await w.post(w.member, "/api/admin/acp/environments", { revision })).statusCode).toBe(400)
    expect((await w.post(w.member, "/api/admin/acp/environments", { revision, hostId: "dev-b" })).json()).toMatchObject({ ok: false, error: NO_HOST })
    expect((await w.post(w.member, "/api/admin/acp/environments", { revision, hostId: "nope" })).json()).toMatchObject({ ok: false, error: NO_HOST })
    expect((await w.post(w.member, "/api/admin/acp/environments", { revision, hostId: "dev-a", target: "evil@example" })).statusCode).toBe(400)
    expect(w.service.inspect).not.toHaveBeenCalled()
  })

  it("检测时把按主机解析出的 SSH 身份材料交给环境服务；响应不含默认目录", async () => {
    const w = await setup()
    const response = await w.post(w.member, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, environments: ENVIRONMENTS })
    expect(response.json()).not.toHaveProperty("defaultCwd")
    expect(w.service.inspect).toHaveBeenCalledWith(w.mine, sshIdentityPaths(w.configDir, w.mine))
  })

  it("安装走同一份身份材料：先安装再复检，只有复检到运行入口才算成功", async () => {
    const w = await setup()
    const response = await w.post(w.member, "/api/admin/acp/environments/install", { revision: w.revision(), hostId: "dev-a", preset: "deepseek" })
    expect(response.statusCode).toBe(200)
    expect(w.service.install).toHaveBeenCalledWith("deepseek", w.mine, sshIdentityPaths(w.configDir, w.mine))
    expect(w.service.inspect).toHaveBeenCalledTimes(2)
    // 需要手动安装的预设不会被自动安装。
    expect((await w.post(w.member, "/api/admin/acp/environments/install", { revision: w.revision(), hostId: "dev-a", preset: "zcode" })).statusCode).toBe(200)
    expect((await w.post(w.member, "/api/admin/acp/environments/install", { revision: w.revision(), hostId: "dev-a", preset: "claude" })).statusCode).toBe(400)
    expect(w.service.install).toHaveBeenCalledTimes(1)
  })

  it("同一主机检测未结束时拒绝并发操作，完成后释放限流", async () => {
    const w = await setup()
    let release!: () => void
    w.service.inspect.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ environments: ENVIRONMENTS })
    }))
    const first = w.post(w.member, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })
    await vi.waitFor(() => expect(w.service.inspect).toHaveBeenCalledTimes(1))
    try {
      const limited = await w.post(w.member, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })
      expect(limited.statusCode).toBe(429)
      expect(limited.json().error).toContain("稍后重新检测")
    } finally {
      release()
    }
    expect((await first).statusCode).toBe(200)
    expect((await w.post(w.member, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })).statusCode).toBe(200)
  })

  it("安装后复检仍未检测到入口时返回 502，且不启动第二次安装", async () => {
    const w = await setup()
    w.service.install.mockImplementationOnce(async () => { /* 合成安装没有改变检测结果 */ })
    const response = await w.post(w.member, "/api/admin/acp/environments/install", { revision: w.revision(), hostId: "dev-a", preset: "deepseek" })
    expect(response.statusCode).toBe(502)
    expect(response.json().error).toContain("安装后仍未检测到运行入口")
    expect(w.service.install).toHaveBeenCalledTimes(1)
    expect(w.service.inspect).toHaveBeenCalledTimes(2)
  })

  it("installingNow 覆盖安装与复检异常，响应固定且不泄露子进程文本", async () => {
    const duringInstall = await setup()
    duringInstall.service.install.mockRejectedValueOnce(new Error("sensitive-install-output"))
    const installFailure = await duringInstall.post(duringInstall.member, "/api/admin/acp/environments/install", { revision: duringInstall.revision(), hostId: "dev-a", preset: "deepseek" })
    expect(installFailure.statusCode).toBe(502)
    expect(installFailure.json().error).toContain("安装或复检失败")
    expect(installFailure.json().error).not.toContain("sensitive-install-output")

    const duringRecheck = await setup()
    // 第一次返回未安装；第二次才模拟安装后的复检失败。
    duringRecheck.service.inspect.mockImplementationOnce(async () => ({ environments: ENVIRONMENTS }))
    duringRecheck.service.inspect.mockRejectedValueOnce(new Error("sensitive-recheck-output"))
    const recheckFailure = await duringRecheck.post(duringRecheck.member, "/api/admin/acp/environments/install", { revision: duringRecheck.revision(), hostId: "dev-a", preset: "deepseek" })
    expect(recheckFailure.statusCode).toBe(502)
    expect(recheckFailure.json().error).toContain("安装或复检失败")
    expect(recheckFailure.json().error).not.toContain("sensitive-recheck-output")
    expect(duringRecheck.service.inspect).toHaveBeenCalledTimes(2)
  })

  it("版本不一致或登记仍是旧版本时拒绝；管理员与全局 Bearer 可操作任意主机", async () => {
    const w = await setup()
    expect((await w.post(w.member, "/api/admin/acp/environments", { revision: "stale", hostId: "dev-a" })).statusCode).toBe(409)
    expect((await w.post(w.admin, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })).statusCode).toBe(200)
    expect((await w.post(w.bearer, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })).statusCode).toBe(200)
    writeFileSync(path.join(w.configDir, "acp-workspace.json"), JSON.stringify({ version: 1, hosts: [], profiles: [] }), "utf8")
    expect((await w.post(w.admin, "/api/admin/acp/environments", { revision: "invalid", hostId: "dev-a" })).json().error).toContain("迁移")
  })

  it("环境服务异常时不外泄子进程输出", async () => {
    const w = await setup()
    w.service.inspect.mockRejectedValueOnce(new Error("ssh: connect to host 10.0.0.9 port 22: Connection refused"))
    const response = await w.post(w.member, "/api/admin/acp/environments", { revision: w.revision(), hostId: "dev-a" })
    expect(response.statusCode).toBe(502)
    expect(response.json().error).not.toContain("10.0.0.9")
  })
})
