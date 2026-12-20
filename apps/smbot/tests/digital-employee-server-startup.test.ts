/**
 * 服务装配：数字员工存储初始化失败时，本次启动要先关闭已经起来的 Daemon 接入监听再抛出，
 * 否则监听端口与已接入的连接会留在半启动的进程里。接入监听用替身，不占用任何端口，也不连任何电脑。
 * 对照用例在空闲的回环端口上真实监听，结束后关闭。
 * 另覆盖同一个数字员工库的独占锁在服务层面的表现：正常关闭与启动中途失败都会放锁，重启后接手收敛，
 * 另一个服务正在使用同一个库时不改写它里面的运行态。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createNetServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const daemon = vi.hoisted(() => ({ start: vi.fn(), close: vi.fn(async () => {}) }))
vi.mock("../src/agent/acp/daemon-listener.js", () => ({ startDaemonListener: daemon.start }))

import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { AuthService } from "../src/admin/auth.js"
import { createDigitalEmployeeRuntime } from "../src/admin/digital-employee.js"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import type { DaemonListen } from "../src/config/daemon.js"
import { ConfigLoader } from "../src/config/loader.js"
import { resolveDigitalEmployeeRuntimeOptions, startServers } from "../src/http/server.js"
import type { XiaolubanUpstream } from "../src/integrations/upstream.js"
import { CONFIG_DIR_NAME, runtimeDataPath } from "../src/paths.js"

const dirs: string[] = []
const databases: DatabaseSync[] = []
afterEach(() => {
  vi.restoreAllMocks()
  daemon.start.mockReset()
  daemon.close.mockReset()
  daemon.close.mockImplementation(async () => {})
  // 裸连接先关再删目录：Windows 上还开着的句柄会让删除失败。
  for (const db of databases.splice(0)) { try { db.close() } catch { /* 用例里已经关掉 */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 临时仓库根：只有最小配置，账号服务用空目录（这些用例走不到登录）。 */
function makeBase(): string {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-de-startup-"))
  dirs.push(base)
  const configDir = path.join(base, CONFIG_DIR_NAME)
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
    bot_display_name: "测试机器人", admin_acct: "t00900001", access_policy: emptyAccessPolicy(),
    dm_whitelist: [], dm_blacklist: [], sender_whitelist: [], sender_blacklist: [],
  }), "utf8")
  writeFileSync(path.join(configDir, "config.schema.json"), JSON.stringify({ properties: {} }))
  return base
}

/** 拿一个空闲回环端口后立即释放（只用于 startServers 的临时监听，绝不碰现网端口）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

async function startupOptions(base: string) {
  const loader = new ConfigLoader(base)
  loader.load()
  const ports = { host: "127.0.0.1", callback: await freePort(), admin: await freePort(), ui: await freePort(), connectGateway: false, wsUrl: "ws://127.0.0.1:4180" }
  const listen: DaemonListen = { host: "127.0.0.1", port: 4184, publicUrl: "ws://127.0.0.1:4184", secure: false, releaseDir: base }
  return {
    ports,
    admin: {
      baseDir: base, loader, token: "synthetic-shared-admin-bearer", ports, hostDiagnostics: false as const,
      auth: new AuthService({ dir: path.join(base, CONFIG_DIR_NAME), env: {} }), env: {}, dataMode: "isolated" as const,
    },
    callback: { disabled: true },
    daemon: listen,
    // 上游用替身：不读取环境里的上游地址，也不发往任何真实账号。
    xiaolubanUpstream: (async () => "accepted") satisfies XiaolubanUpstream,
  }
}

/** 在数据库文件位置放一个不是 SQLite 的文件：存储打开后第一条语句就会失败。 */
function plantBrokenDatabase(base: string): void {
  const file = runtimeDataPath(base, "digital_employee", "isolated")
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, "this is not a sqlite database")
}

describe("服务装配：数字员工存储初始化失败时的接入监听清理", () => {
  it("接入监听已经启动：先关闭它，再把原始错误抛给调用方", async () => {
    const base = makeBase()
    plantBrokenDatabase(base)
    daemon.start.mockResolvedValue({ service: {}, close: daemon.close })

    await expect(startServers(await startupOptions(base))).rejects.toThrow()

    expect(daemon.start).toHaveBeenCalledTimes(1)
    expect(daemon.close).toHaveBeenCalledTimes(1)
  })

  it("接入监听本身没起来（已降级为不可用）：存储失败只抛错，没有监听需要关闭", async () => {
    const base = makeBase()
    plantBrokenDatabase(base)
    daemon.start.mockRejectedValue(new Error("synthetic port in use"))

    await expect(startServers(await startupOptions(base))).rejects.toThrow()

    expect(daemon.start).toHaveBeenCalledTimes(1)
    expect(daemon.close).not.toHaveBeenCalled()
  })

  it("对照：存储正常时启动不会关闭接入监听，监听直到服务关闭才关", async () => {
    const base = makeBase()
    daemon.start.mockResolvedValue({ service: {}, close: daemon.close })

    const servers = await startServers(await startupOptions(base))

    expect(daemon.start).toHaveBeenCalledTimes(1)
    expect(daemon.close).not.toHaveBeenCalled()
    await servers.close()
    expect(daemon.close).toHaveBeenCalledTimes(1)
  })

  it("存储建立之后启动失败（端口被占用）：接入监听、数字员工运行态与数据库句柄一并关闭", async () => {
    const base = makeBase()
    const store = new DigitalEmployeeStore(null)
    const runtime = createDigitalEmployeeRuntime(store)
    const closeRuntime = vi.spyOn(runtime, "close")
    const closeStore = vi.spyOn(store, "close")
    const options = await startupOptions(base)
    // 占住回调端口，让后面的真实监听失败；结束后解除占用。
    const blocker = createNetServer()
    await new Promise<void>((resolve, reject) => {
      blocker.on("error", reject)
      blocker.listen(options.ports.callback, "127.0.0.1", resolve)
    })
    daemon.start.mockResolvedValue({ service: {}, close: daemon.close })
    try {
      await expect(startServers({ ...options, admin: { ...options.admin, digitalEmployee: runtime } })).rejects.toThrow()
    } finally {
      await new Promise<void>(resolve => blocker.close(() => resolve()))
    }

    expect(daemon.close).toHaveBeenCalledTimes(1)
    expect(closeRuntime).toHaveBeenCalledTimes(1)
    expect(closeStore).toHaveBeenCalledTimes(1)
  })
})

const INSERT_CONVERSATION = "INSERT INTO digital_employee_conversations(id,owner_id,agent_id,title,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)"

/** 第二个裸 SQLite 连接：不经过存储类直接读写同一个库文件，用来注入「运行中」的会话并核对结果。 */
function bareDatabase(base: string): DatabaseSync {
  const db = new DatabaseSync(runtimeDataPath(base, "digital_employee", "isolated"))
  db.exec("PRAGMA busy_timeout=5000")
  databases.push(db)
  return db
}

function conversationStatus(db: DatabaseSync, id: string): unknown {
  return (db.prepare("SELECT status FROM digital_employee_conversations WHERE id=?").get(id) as { status?: unknown } | undefined)?.status
}

describe("服务装配：同一个数字员工库的独占锁", () => {
  beforeEach(() => { daemon.start.mockResolvedValue({ service: {}, close: daemon.close }) })

  it("服务关闭后重新启动：接手同一个库，把上一进程留下的运行态收敛为中断", async () => {
    const base = makeBase()
    await (await startServers(await startupOptions(base))).close()

    // 上一个进程退出时留在库里的「运行中」会话：用裸连接直接写进同一个库。
    const bare = bareDatabase(base)
    bare.prepare(INSERT_CONVERSATION).run("leftover-conversation", 1, "agent-a", "遗留的运行", "running", 1, 1)

    await (await startServers(await startupOptions(base))).close()

    expect(conversationStatus(bare, "leftover-conversation")).toBe("interrupted")
    bare.close()
  })

  it("另一个服务正在使用同一个库时启动：不改写它里面的运行态", async () => {
    const base = makeBase()
    const running = await startServers(await startupOptions(base))
    const bare = bareDatabase(base)
    try {
      // 正在运行的服务里有会话在跑（这里用裸连接写入它的运行态）：后来启动的服务不能把它标成中断。
      bare.prepare(INSERT_CONVERSATION).run("live-conversation", 1, "agent-a", "正在运行的会话", "running", 1, 1)

      await (await startServers(await startupOptions(base))).close()

      expect(conversationStatus(bare, "live-conversation")).toBe("running")
    } finally {
      bare.close()
      await running.close()
    }
  })

  it("启动中途失败（端口被占用）后锁已释放：之后的启动能接手同一个库并收敛", async () => {
    const base = makeBase()
    const running = await startServers(await startupOptions(base))
    const bare = bareDatabase(base)
    bare.prepare(INSERT_CONVERSATION).run("leftover-conversation", 1, "agent-a", "遗留的运行", "running", 1, 1)
    const options = await startupOptions(base)
    // 占住回调端口，让后面的真实监听失败；结束后解除占用。
    const blocker = createNetServer()
    await new Promise<void>((resolve, reject) => {
      blocker.on("error", reject)
      blocker.listen(options.ports.callback, "127.0.0.1", resolve)
    })
    try {
      await expect(startServers(options)).rejects.toThrow()
    } finally {
      await new Promise<void>(resolve => blocker.close(() => resolve()))
      await running.close()
    }

    await (await startServers(await startupOptions(base))).close()

    expect(conversationStatus(bare, "leftover-conversation")).toBe("interrupted")
    bare.close()
  })
})

describe("服务装配：数字员工运行时的在线状态与空闲时长", () => {
  const host = { id: "host-1", name: "合成电脑", kind: "daemon" as const, os: "windows" as const, ownerId: 1 }
  const views = { "host-1": { state: "online" as const, lastSeenAt: null, daemonVersion: null, computerName: null, os: null, update: null, upgrade: null } }

  it("没有接入服务时所有电脑按离线处理；有接入服务时名册读它的节点视图", () => {
    const offline = resolveDigitalEmployeeRuntimeOptions({}, {}, undefined)
    expect(offline.leaseIdleMs).toBeUndefined()
    expect(offline.presence?.([host])).toEqual({})

    const nodeViews = vi.fn(() => views)
    const wired = resolveDigitalEmployeeRuntimeOptions({}, {}, { nodeViews })
    expect(wired.presence?.([host])).toEqual(views)
    expect(nodeViews).toHaveBeenCalledWith([host])
  })

  it("空闲时长取环境变量（秒），缺省或非法时用运行时默认值", () => {
    expect(resolveDigitalEmployeeRuntimeOptions({}, { SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC: "90" }, undefined).leaseIdleMs).toBe(90_000)
    expect(resolveDigitalEmployeeRuntimeOptions({}, { SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC: "  " }, undefined).leaseIdleMs).toBeUndefined()
    expect(resolveDigitalEmployeeRuntimeOptions({}, { SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC: "0" }, undefined).leaseIdleMs).toBeUndefined()
    expect(resolveDigitalEmployeeRuntimeOptions({}, { SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC: "90000" }, undefined).leaseIdleMs).toBeUndefined()
    expect(resolveDigitalEmployeeRuntimeOptions({}, { SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC: "soon" }, undefined).leaseIdleMs).toBeUndefined()
  })

  it("隔离预览传入的选项覆盖生产的在线状态与空闲时长", () => {
    const nodeViews = vi.fn(() => views)
    const presence = vi.fn(() => ({ "host-1": { state: "offline" as const } }))
    const options = resolveDigitalEmployeeRuntimeOptions({ digitalEmployeeOptions: { presence, leaseIdleMs: 15_000 } }, { SMBOT_DIGITAL_EMPLOYEE_LEASE_IDLE_SEC: "90" }, { nodeViews })
    expect(options.leaseIdleMs).toBe(15_000)
    expect(options.presence).toBe(presence)
    expect(options.presence?.([host])).toEqual({ "host-1": { state: "offline" } })
    expect(nodeViews).not.toHaveBeenCalled()
  })
})
