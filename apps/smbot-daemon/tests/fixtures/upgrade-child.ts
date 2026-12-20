/**
 * 子进程夹具：一个「除了升级留观窗口之外没有任何句柄」的 Daemon 进程。
 *
 * vitest 的进程自己一直活着，窗口里的定时器哪怕 unref 也会触发，测不出「旧进程在确认健康之前就退出」。
 * 这里在独立进程里只跑一个 DaemonClient（与生产接线一致），由父进程的假平台发起升级并发 REPLACED。
 * 环境变量：
 *   SMBOT_TEST_URL         假平台地址
 *   SMBOT_TEST_EXE_DIR     放 exe 的临时目录
 *   SMBOT_TEST_HEALTH_MS   健康窗口长度（毫秒）
 *   SMBOT_TEST_CHILD_MS    「新版本」存活多久后自行退出（毫秒）
 *   SMBOT_TEST_RESIDUE_MS  残留清理延迟（毫秒）；不给就按生产默认 60s
 *   SMBOT_TEST_STOP_AFTER  第几条连接收到 welcome 后主动 stop（0 表示从不）；收尾用
 */
import { spawn } from "node:child_process"
import { DaemonClient } from "../../src/client.js"
import type { Logger } from "../../src/log.js"
import { parseServerAddress } from "../../src/transport.js"
import { UpdateManager } from "../../src/update.js"

const env: NodeJS.Dict<string> = process.env
const exeDir = env.SMBOT_TEST_EXE_DIR ?? ""
const url = env.SMBOT_TEST_URL ?? ""
const healthMs = Number(env.SMBOT_TEST_HEALTH_MS ?? "500")
const childMs = Number(env.SMBOT_TEST_CHILD_MS ?? "1500")
const residueMs = env.SMBOT_TEST_RESIDUE_MS === undefined ? undefined : Number(env.SMBOT_TEST_RESIDUE_MS)
const stopAfter = Number(env.SMBOT_TEST_STOP_AFTER ?? "0")
if (exeDir === "" || url === "") throw new Error("缺少 SMBOT_TEST_EXE_DIR / SMBOT_TEST_URL")

const write = (level: string, tag: string, message: string): void => {
  const stream = level === "error" ? process.stderr : process.stdout
  stream.write(`[${level}] [${tag}] ${message}\n`)
}
const log: Logger = {
  log: write,
  info: (tag, message) => write("info", tag, message),
  warn: (tag, message) => write("warn", tag, message),
  error: (tag, message) => write("error", tag, message),
}

process.stdout.write(`pid:${process.pid}\n`)
let connections = 0
const client = new DaemonClient({
  platform: "win32",
  endpoint: parseServerAddress(url),
  authorization: "Bearer test-token",
  pin: "0".repeat(64),
  version: "0.1.0",
  computerName: "TEST-PC",
  log,
  runner: async () => ({ code: 0, stdout: "", stderrBytes: 0, timedOut: false, overflowed: false }),
  launch: async () => ({ file: process.execPath, args: [process.execPath], env: {} }),
  reconnect: { initialDelayMs: 5, maxDelayMs: 20, jitter: 0 },
  createUpdateManager: (send, hasActiveStreams, onRetire) => new UpdateManager({
    exeDir,
    currentVersion: "0.1.0",
    log,
    send,
    hasActiveStreams,
    onRetire,
    healthConfirmDelayMs: healthMs,
    rollbackTimeoutMs: healthMs * 4,
    // 残留清理延迟也调进健康窗口：旧进程的定时器会在自己留观时到点，正好验证守卫不删回滚要用的备份。
    ...(residueMs === undefined ? {} : { residueCleanupDelayMs: residueMs }),
    // 与真实拉起（`defaultSpawnReplacement`）一致：脱离父进程、不占句柄。
    // 不 unref 的话这个子进程会替留观窗口撑住旧进程，测不出窗口定时器本身留不留得住进程。
    spawnReplacement: () => {
      const script = `setTimeout(() => process.exit(0), ${childMs})`
      const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore", windowsHide: true })
      child.unref()
      return child
    },
  }),
  onWelcome: () => {
    connections += 1
    process.stdout.write(`welcome#${connections}\n`)
    if (stopAfter > 0 && connections >= stopAfter) client.stop("stopped")
  },
})

const reason = await client.run()
process.stdout.write(`exit:${reason}\n`)
