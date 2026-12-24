/**
 * 数字员工会话存储的独占锁：启动收敛（把遗留的运行态改写为中断/取消）只由持有锁的那一个执行。
 * 同一个磁盘库被多个服务同时打开时，后来者不把持有者正在跑的会话误标为中断；
 * 持有者关闭或进程崩溃后锁自动释放，下一个打开的库接手，把遗留的运行态收敛掉。
 * 用例只在系统临时目录里落真实库文件，结束后删除；跨进程用例由子进程加载真实的存储类来持锁。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"

const OWNER = 11
const STORE_URL = new URL("../src/admin/digital-employee-store.ts", import.meta.url).href
/** tsx 的加载入口：子进程靠它直接运行 TypeScript 源码，不依赖构建产物。 */
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href

const dirs: string[] = []
const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 临时目录里的真实库文件（不落在仓库内），由 afterEach 清理。 */
function tempDbFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-de-lock-"))
  dirs.push(dir)
  return path.join(dir, "digital-employee.db")
}

type LiveRuns = ReturnType<typeof seedLiveRuns>

/** 造出「正在运行」的现场：运行中的会话与助手回复，加上等待输入的会话与待答 ASK。 */
function seedLiveRuns(store: DigitalEmployeeStore) {
  const running = store.create(OWNER, "agent-running", "运行中的会话")
  const runningReply = store.addMessage(running.id, "assistant", "", "running")
  const waiting = store.create(OWNER, "agent-waiting", "等待输入的会话")
  const waitingReply = store.addMessage(waiting.id, "assistant", "", "running")
  const ask = store.addAsk(waiting.id, waitingReply.id, 7, { fields: [] })
  return { running, runningReply, waiting, waitingReply, ask }
}

/** 运行现场原样保留：没有被启动收敛改写。 */
function expectStillRunning(store: DigitalEmployeeStore, live: LiveRuns): void {
  expect(store.get(live.running.id, OWNER)?.status).toBe("running")
  expect(store.messages(live.running.id).map(message => message.status)).toEqual(["running"])
  expect(store.get(live.waiting.id, OWNER)?.status).toBe("waiting_input")
  expect(store.messages(live.waiting.id).map(message => message.status)).toEqual(["running"])
  expect(store.getAsk(live.ask.id, live.waiting.id)?.status).toBe("pending")
}

/** 运行现场已被启动收敛：运行态改写为中断，待答 ASK 取消。 */
function expectConverged(store: DigitalEmployeeStore, live: LiveRuns): void {
  expect(store.get(live.running.id, OWNER)?.status).toBe("interrupted")
  expect(store.messages(live.running.id).map(message => message.status)).toEqual(["interrupted"])
  expect(store.get(live.waiting.id, OWNER)?.status).toBe("interrupted")
  expect(store.messages(live.waiting.id).map(message => message.status)).toEqual(["interrupted"])
  expect(store.getAsk(live.ask.id, live.waiting.id)?.status).toBe("cancelled")
  expect(store.pendingAsks(live.waiting.id)).toEqual([])
}

const INSERT_CONVERSATION = "INSERT INTO digital_employee_conversations(id,owner_id,agent_id,title,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)"
function conversationStatus(db: DatabaseSync, id: string): unknown {
  return (db.prepare("SELECT status FROM digital_employee_conversations WHERE id=?").get(id) as { status?: unknown } | undefined)?.status
}

/** 在子进程里打开同一个库并一直持锁，直到被结束；stdout 输出 ready 表示锁已取得、运行态已写好。 */
function startHolder(file: string, conversationId: string, replyId: string): ChildProcess {
  const script = `
    const { DigitalEmployeeStore } = await import(process.argv[1])
    const [file, conversationId, replyId] = process.argv.slice(2)
    const store = new DigitalEmployeeStore(file)
    store.addMessage(conversationId, "assistant", "", "running")
    store.addAsk(conversationId, replyId, 7, { fields: [] })
    process.stdout.write("ready" + String.fromCharCode(10))
    // Keep a strong reference for the lifetime of the child. Otherwise GC can
    // close SQLite while the empty timer still keeps the process alive.
    globalThis.holder = store
    setInterval(() => {}, 1000)
  `
  const child = spawn(process.execPath, ["--import", TSX_LOADER, "--input-type=module", "--eval", script, STORE_URL, file, conversationId, replyId], { stdio: ["ignore", "pipe", "pipe"] })
  children.push(child)
  return child
}

/** 等子进程输出指定标记；它提前退出时把 stderr 带进错误，方便定位加载失败。 */
function waitForOutput(child: ChildProcess, marker: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderr = ""
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { if (chunk.includes(marker)) resolve() })
    child.on("error", reject)
    child.on("exit", (code, signal) => reject(new Error(`持锁进程提前退出（code=${code} signal=${signal}）: ${stderr.trim()}`)))
  })
}

function waitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise(resolve => child.once("exit", () => resolve()))
}

describe("DigitalEmployeeStore 同一个磁盘库的独占锁", () => {
  it("持有者还开着同一个库时，新开的库不收敛运行态：持有者正在跑的会话不会被误标为中断", () => {
    const file = tempDbFile()
    const owner = new DigitalEmployeeStore(file)
    const live = seedLiveRuns(owner)

    const started = Date.now()
    const bystander = new DigitalEmployeeStore(file)
    const waited = Date.now() - started

    expectStillRunning(bystander, live)
    expectStillRunning(owner, live)
    // 等锁是有上限的：最多等约 1 秒（留给正在收尾的旧进程），不会一直卡住启动。
    expect(waited).toBeGreaterThanOrEqual(900)
    expect(waited).toBeLessThan(5_000)

    // 锁只用于判定归属：没取得锁的库与第二个裸 SQLite 连接（测试里用来注入故障）照常读写同一个库。
    const created = bystander.create(OWNER, "agent-a", "第二个服务建的会话")
    expect(owner.get(created.id, OWNER)?.title).toBe("第二个服务建的会话")
    const bare = new DatabaseSync(file)
    try {
      bare.exec("PRAGMA busy_timeout=5000")
      bare.prepare(INSERT_CONVERSATION).run("bare-conversation", OWNER, "agent-a", "裸连接建的会话", "idle", 1, 1)
      expect(bystander.get("bare-conversation", OWNER)?.title).toBe("裸连接建的会话")
      expect(conversationStatus(bare, live.running.id)).toBe("running")
    } finally {
      bare.close()
    }

    // 锁库是相邻的 <库文件>.lock，持锁期间不产生回滚日志。
    const names = readdirSync(path.dirname(file))
    expect(names).toContain("digital-employee.db.lock")
    expect(names.some(name => name.startsWith("digital-employee.db.lock-"))).toBe(false)

    owner.close()
    bystander.close()
  })

  it("持有者关闭后，下一个打开的库取得锁，把遗留的运行态收敛为中断/取消", () => {
    const file = tempDbFile()
    const owner = new DigitalEmployeeStore(file)
    const live = seedLiveRuns(owner)
    const bystander = new DigitalEmployeeStore(file)
    expectStillRunning(bystander, live)

    // 持有者没有收敛就关掉了（相当于进程在运行中途崩溃）：运行态留在库里，等下一个持有者处理。
    owner.close()
    const successor = new DigitalEmployeeStore(file)

    expectConverged(successor, live)
    // 之前没取得锁的库读的是同一个库，同样看到收敛后的结果。
    expectConverged(bystander, live)
    bystander.close()
    successor.close()
  })

  it("持锁的进程崩溃后锁自动释放：下一个打开的库取得锁，收敛它留下的运行态", async () => {
    const file = tempDbFile()
    const seed = new DigitalEmployeeStore(file)
    const conversation = seed.create(OWNER, "agent-crash", "崩溃进程的会话")
    const reply = seed.addMessage(conversation.id, "assistant", "上一轮回答", "complete")
    seed.close()

    const holder = startHolder(file, conversation.id, reply.id)
    await waitForOutput(holder, "ready")

    // 持锁的进程还活着：本进程等不到锁，不把它正在跑的会话当成遗留运行态。
    const bystander = new DigitalEmployeeStore(file)
    expect(bystander.get(conversation.id, OWNER)?.status).toBe("waiting_input")
    expect(bystander.pendingAsks(conversation.id)).toHaveLength(1)
    bystander.close()

    // 强制结束持锁进程（不给它任何收尾机会）：锁随进程句柄被操作系统收回。
    holder.kill()
    await waitExit(holder)

    const successor = new DigitalEmployeeStore(file)
    expect(successor.get(conversation.id, OWNER)?.status).toBe("interrupted")
    expect(successor.messages(conversation.id).map(message => message.status)).toEqual(["complete", "interrupted"])
    expect(successor.asks(conversation.id).map(ask => ask.status)).toEqual(["cancelled"])
    successor.close()
  })

  it("取得锁之后初始化失败：锁随这次失败的打开一起放掉，修好后重新打开仍能接手收敛", () => {
    const file = tempDbFile()
    // 同名的坏表让建表语句失败，失败发生在取得锁之后。
    const bare = new DatabaseSync(file)
    bare.exec("CREATE TABLE digital_employee_conversations(id TEXT PRIMARY KEY)")
    bare.close()

    expect(() => new DigitalEmployeeStore(file)).toThrow()

    const fix = new DatabaseSync(file)
    fix.exec("DROP TABLE digital_employee_conversations")
    fix.close()
    const owner = new DigitalEmployeeStore(file)
    const live = seedLiveRuns(owner)
    owner.close()

    // 上一次失败的打开没有把锁留在本进程里：这一个才能取得锁并收敛。
    const successor = new DigitalEmployeeStore(file)
    expectConverged(successor, live)
    successor.close()
  })

  it("锁库本身不是 SQLite 库时初始化失败并指明锁库路径，不会被当成「别的进程在用」", () => {
    const file = tempDbFile()
    const owner = new DigitalEmployeeStore(file)
    const live = seedLiveRuns(owner)
    owner.close()
    writeFileSync(`${file}.lock`, "this is not a sqlite database")

    expect(() => new DigitalEmployeeStore(file)).toThrow(`数字员工锁库不可用（${file}.lock）`)

    // 失败的打开没有动库里的运行态；移走坏锁库后，下一次打开恢复接手收敛。
    const bare = new DatabaseSync(file)
    try {
      expect(conversationStatus(bare, live.running.id)).toBe("running")
    } finally {
      bare.close()
    }
    rmSync(`${file}.lock`)
    const successor = new DigitalEmployeeStore(file)
    expectConverged(successor, live)
    successor.close()
  })
})
