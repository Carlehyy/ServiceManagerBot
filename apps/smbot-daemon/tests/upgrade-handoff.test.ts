/**
 * 升级交接的真实进程级回归：旧进程收到 REPLACED 后必须留观健康窗口（见 `update.ts` 的 `handleReplaced`）。
 *
 * 用例在独立进程里跑 `tests/fixtures/upgrade-child.ts`，平台是 `tests/helpers/fake-platform.ts` 的回环服务，
 * 升级包是带合法 PE 头的合成文件；不连任何真实平台，不碰真实安装目录。
 *
 * 合成文件不受 Windows 映像锁约束，旧进程在 Node 里删得掉自己的备份，所以这里只能验证「留观期间
 * 残留清理的守卫生效」与「退休后没有留下 .old / .new」；真实映像被锁、只能由接手的新进程清理这段
 * 由 `scripts/acp-upgrade-smoke.mjs` 在真实 EXE 上验收。
 */
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { daemonUpdatePayload, DAEMON_CLOSE, DAEMON_PROTOCOL_VERSION } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { startFakePlatform, type FakePeer, type FakePlatform } from "./helpers/fake-platform.js"
import { syntheticPe } from "./helpers/synthetic-pe.js"

const CHILD = fileURLToPath(new URL("./fixtures/upgrade-child.ts", import.meta.url))
/** `tsx` 从仓库根的依赖里解析，子进程的工作目录必须是根。 */
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const CURRENT = "0.1.0"
const NEXT = "0.2.0"
/** 健康窗口；取整值，不与真实的 30s / 120s 混淆。 */
const HEALTH_MS = 500
/** 「新版本」的寿命：比窗口长，窗口结束时它还活着。 */
const CHILD_ALIVE_MS = 1500
/** 残留清理延迟：明显短于健康窗口，留观期间一定到点，用来验证守卫。 */
const RESIDUE_MS = 250

interface ChildExit { code: number | null; stdout: string; stderr: string }

const platforms: FakePlatform[] = []
const dirs: string[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL")
    } catch {
      // 已退出。
    }
  }
  for (const platform of platforms.splice(0)) await platform.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function startChild(platform: FakePlatform, exeDir: string, childMs: number, stopAfter: number): Promise<ChildExit> {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      SMBOT_TEST_URL: platform.url,
      SMBOT_TEST_EXE_DIR: exeDir,
      SMBOT_TEST_HEALTH_MS: String(HEALTH_MS),
      SMBOT_TEST_CHILD_MS: String(childMs),
      SMBOT_TEST_RESIDUE_MS: String(RESIDUE_MS),
      SMBOT_TEST_STOP_AFTER: String(stopAfter),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  children.push(child)
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk })
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
  return new Promise<ChildExit>((resolve) => {
    child.once("error", (error) => resolve({ code: null, stdout, stderr: `${stderr}\n${String(error)}` }))
    child.once("close", (code) => resolve({ code, stdout, stderr }))
  })
}

function prepareDir(): { exeDir: string; exe: string; backup: string; guiBackup: string } {
  const exeDir = mkdtempSync(path.join(os.tmpdir(), "smbot-daemon-handoff-"))
  dirs.push(exeDir)
  writeFileSync(path.join(exeDir, "smbot-daemon.exe"), syntheticPe(0x11))
  // 真实安装目录里 GUI 副本本来就在：放一份，第一次升级才会产生它的备份。
  writeFileSync(path.join(exeDir, "smbot-daemon-run.exe"), syntheticPe(0x12))
  return {
    exeDir,
    exe: path.join(exeDir, "smbot-daemon.exe"),
    backup: path.join(exeDir, "smbot-daemon.exe.old"),
    guiBackup: path.join(exeDir, "smbot-daemon-run.exe.old"),
  }
}

const { privateKey } = generateKeyPairSync("ed25519")
const UPDATE_KEY = createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64")

function welcome(peer: FakePeer): void {
  peer.send({
    t: "welcome", protocol: DAEMON_PROTOCOL_VERSION, nodeId: "node-1", generation: 1, serverTime: Date.now(),
    updateKey: UPDATE_KEY, release: null,
  })
}

/** 平台侧发起一次签名有效的升级，等到 Daemon 回 `update.applied`（文件已替换、新进程已拉起）。 */
async function upgradeTo(peer: FakePeer, payload: Buffer): Promise<void> {
  const sha256 = createHash("sha256").update(payload).digest("hex")
  const signature = sign(null, daemonUpdatePayload(NEXT, sha256, payload.length), privateKey).toString("hex")
  peer.send({ t: "update.offer", version: NEXT, size: payload.length, sha256, signature, chunkSize: 128 })
  expect(await peer.waitFor("update.accept")).toMatchObject({ version: NEXT })
  const transferId = "t1"
  for (let offset = 0, seq = 0; offset < payload.length; offset += 128, seq += 1) {
    peer.send({ t: "update.chunk", transferId, seq, data: payload.subarray(offset, offset + 128).toString("base64") })
  }
  peer.send({ t: "update.done", transferId })
  expect(await peer.waitFor("update.applied")).toMatchObject({ version: NEXT })
}

/** 等子进程连上来并走完握手。 */
async function connect(platform: FakePlatform): Promise<FakePeer> {
  const peer = await platform.nextPeer(20_000)
  expect(await peer.waitFor("hello")).toMatchObject({ t: "hello", daemonVersion: CURRENT })
  welcome(peer)
  return peer
}

describe("升级交接（真实进程）", () => {
  it("新版本健康时旧进程留观满健康窗口、清理备份后才退休", { timeout: 30_000 }, async () => {
    const platform = await startFakePlatform()
    platforms.push(platform)
    const { exeDir, exe, backup, guiBackup } = prepareDir()
    const exited = startChild(platform, exeDir, CHILD_ALIVE_MS, 0)
    const peer = await connect(platform)
    const payload = syntheticPe(0x22)
    await upgradeTo(peer, payload)
    expect(existsSync(backup)).toBe(true)
    expect(existsSync(guiBackup)).toBe(true)

    const replacedAt = Date.now()
    peer.closeWith(DAEMON_CLOSE.REPLACED, "replaced")
    const result = await exited
    expect(result.stderr).toBe("")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("exit:replaced")
    // 留观期间进程不能退出： REPLACED 之后至少活满健康窗口。
    expect(Date.now() - replacedAt).toBeGreaterThanOrEqual(HEALTH_MS - 50)
    expect(result.stdout).toContain("升级完成")
    // 旧进程自己的残留清理定时器在留观期间就到点（SMBOT_TEST_RESIDUE_MS）：此刻升级正在接收或
    // 还有待回滚的备份，守卫必须让它什么都不删，日志里留下这次跳过。
    expect(result.stdout).toContain("不清理上次升级的残留文件")
    // 合成文件不受映像锁约束，旧进程自己就能删掉两份备份；真实 exe 上运行映像的备份只能由
    // 接手的新进程在健康窗口之后清理，那段由 scripts/acp-upgrade-smoke.mjs 在真实 EXE 上验证。
    expect(existsSync(backup)).toBe(false)
    expect(existsSync(guiBackup)).toBe(false)
    expect(readFileSync(exe).equals(payload)).toBe(true)
    // 「新版本」会自行退出；等它退出后再收尾，不留残余进程。
    await sleep(Math.max(0, replacedAt + CHILD_ALIVE_MS + 300 - Date.now()))
  })

  it("新版本连上后又退出：旧进程回滚、重新连接并在 hello 里告知回滚", { timeout: 30_000 }, async () => {
    const platform = await startFakePlatform()
    platforms.push(platform)
    const { exeDir, exe, backup } = prepareDir()
    const original = readFileSync(exe)
    // 「新版本」80ms 后自行退出；窗口结束时旧进程发现它已不在。第 3 条连接握手后收尾。
    const exited = startChild(platform, exeDir, 80, 3)
    const peer = await connect(platform)
    await upgradeTo(peer, syntheticPe(0x33))
    peer.closeWith(DAEMON_CLOSE.REPLACED, "replaced")

    // 回滚后旧进程回到重连循环：文件恢复，hello 带上被回滚的版本。
    const second = await platform.nextPeer(20_000)
    expect(await second.waitFor("hello")).toMatchObject({
      t: "hello", daemonVersion: CURRENT, rolledBack: { version: NEXT, reason: "replacement_exited" },
    })
    expect(readFileSync(exe).equals(original)).toBe(true)
    expect(existsSync(backup)).toBe(false)
    welcome(second)

    // 告知只带一次：平台回过 welcome 之后就清掉。
    second.closeWith(DAEMON_CLOSE.SERVER_SHUTDOWN, "restart")
    const third = await platform.nextPeer(20_000)
    expect(await third.waitFor("hello")).not.toHaveProperty("rolledBack")
    welcome(third)
    const result = await exited
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("exit:stopped")
    expect(result.stderr).toContain("新版本进程已退出，开始回滚")
  })
})
