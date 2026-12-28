/**
 * 平台推送的 Daemon 升级。
 *
 * 信任链只有一条：`welcome.updateKey` 给的 Ed25519 公钥 + `daemonUpdatePayload` 规定的签名对象。
 * 长度、SHA-256、签名任何一项不符都回 `update.failed`，现有文件一个字节都不动。
 *
 * 替换与回滚都建立在「运行中的 exe 可以改名」这个 Windows 事实上：旧文件改成 `.old`，
 * 新文件改成正式名，新进程连上平台后旧进程收到 `REPLACED`，再留观 `healthConfirmDelayMs`：
 * 新进程仍存活就清理备份、旧进程退休；新进程退出就回滚，旧进程回到重连循环继续用旧版本服务，
 * 并在重连的 hello 里带上 `rolledBack`，让平台把已经记成的「升级成功」改为失败。
 * 从启动新版本算起，`rollbackTimeoutMs` 内没有收到 `REPLACED` 同样回滚。
 * 退休时删不掉 `smbot-daemon-run.exe.old`：那是旧进程自己正在执行的映像，Windows 不允许删除。
 * 这份残留由接手的新进程在健康窗口之后清理（`cleanupResidue`），下次升级 `apply()` 开头与卸载也会清。
 * 控制管道兼作单实例锁，所以拉起新进程前旧进程必须先关闭监听（`beforeSpawn`），
 * 回滚后再重新监听（`afterRollback`）；否则新进程只会看到「已在运行」然后退出。
 */
import { createHash, createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto"
import type { ChildProcess } from "node:child_process"
import { linkSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { newerRelease, daemonUpdatePayload, type DaemonFrame } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { createGuiCopy } from "./gui.js"
import type { Logger } from "./log.js"
import { DAEMON_EXE_NAME, DAEMON_RUN_EXE_NAME } from "./paths.js"

/** 收到 REPLACED 后再等这么久，确认新进程没有立刻崩掉。 */
export const HEALTH_CONFIRM_DELAY_MS = 30_000
/** 从启动新版本算起，这么久没有任何健康信号就回滚。 */
export const ROLLBACK_TIMEOUT_MS = 120_000
/**
 * 接手的新进程等这么久再清理上次升级的残留，必须明显大于 `HEALTH_CONFIRM_DELAY_MS`：
 * 旧进程收到 `REPLACED` 后 30 秒内一定做出「退休」或「回滚」的决定；新进程的定时器从它自己的
 * 第一条 welcome 起算，而 `REPLACED` 一定早于这条 welcome，所以 60 秒时旧进程的决定已是最终状态
 * （退休 = 已退出，运行映像不再被占用；回滚 = 文件已通过改名还原，不存在 `.old`）。
 */
export const RESIDUE_CLEANUP_DELAY_MS = 60_000
/**
 * 接管标记：升级拉起的新进程带上它，遇到控制管道仍被旧进程占用时重试而不是直接退出。
 * 旧版本（包括没有先让出管道的构建）还占着管道时，靠这个标记也能完成交接。
 */
export const DAEMON_TAKEOVER_ENV = "SMBOT_DAEMON_TAKEOVER"
/** 进度帧按字节约 1 MiB 一发，避免把通道塞满。 */
const PROGRESS_INTERVAL_BYTES = 1024 * 1024
const SHA256_RE = /^[0-9a-f]{64}$/i
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024

export interface UpdateOfferFrame {
  version: string
  size: number
  sha256: string
  signature: string
  chunkSize: number
}

interface Transfer {
  version: string
  size: number
  sha256: string
  signature: string
  chunkSize: number
  transferId: string | null
  chunks: Map<number, Buffer>
  received: number
  reported: number
}

export type Replacement = Pick<ChildProcess, "exitCode" | "signalCode" | "kill">

interface Backup {
  version: string
  exe: string
  exeBackup: string
  gui: string
  guiBackup: string | null
  child: Replacement | null
}

export type UpdateDecision = { t: "accept" } | { t: "decline"; reason: string }

export interface UpdateManagerOptions {
  /** 放 `smbot-daemon.exe` / `smbot-daemon-run.exe` 的目录；测试可注入临时目录。 */
  exeDir: string
  posix?: boolean
  currentVersion: string
  log: Logger
  send: (frame: DaemonFrame) => void
  /** 有活跃 Agent 流时不能升级：换文件会打断正在进行的会话。 */
  hasActiveStreams: () => boolean
  /** 启动新版本；失败返回 null（调用方回滚）。测试注入 `node <脚本>`。 */
  spawnReplacement: (version: string, exeDir: string) => Replacement | null
  /**
   * 拉起新进程之前必须完成的交接：控制管道兼作单实例锁，旧进程不先关掉监听，
   * 新进程永远拿不到管道、连不上平台，升级必然回滚。调用方要等关闭完成再返回。
   */
  beforeSpawn?: () => Promise<void>
  /** 回滚后把控制管道拿回来（新进程已结束）。失败由实现方记日志，不能影响回滚结果。 */
  afterRollback?: (reason: string) => Promise<void> | void
  /** 新版本连上平台、本连接被替代后退休本进程。 */
  onRetire: (version: string) => void
  healthConfirmDelayMs?: number
  rollbackTimeoutMs?: number
  /** 接手新进程清理上次升级残留的延迟，默认 `RESIDUE_CLEANUP_DELAY_MS`；测试注小值。 */
  residueCleanupDelayMs?: number
  progressIntervalBytes?: number
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex")
}

export class UpdateManager {
  private updateKey: KeyObject | null = null
  private updateKeyText: string | null = null
  private transfer: Transfer | null = null
  private backup: Backup | null = null
  /** 控制管道是否已经让给新进程：只有让出过才需要在回滚时重新监听。 */
  private handedOff = false
  private healthTimer: NodeJS.Timeout | null = null
  private healthResolve: ((retired: boolean) => void) | null = null
  private rollbackTimer: NodeJS.Timeout | null = null
  private residueTimer: NodeJS.Timeout | null = null
  /** 残留清理只在一个进程里做一次：`setUpdateKey` 每条 welcome 都会被调用。 */
  private residueScheduled = false
  /** 新进程连上平台后又退出、已经回滚：要随下一次 hello 告知平台（见 pendingRollback）。 */
  private rollbackReport: { version: string; reason: string } | null = null
  private disposed = false

  constructor(private readonly options: UpdateManagerOptions) {}

  /**
   * 公钥来自 welcome；解不出 SPKI DER 就是平台侧配置错误，直接忽略后续 offer。
   * 每条 welcome 都会走到这里，顺手在第一条上安排一次残留清理（见 `scheduleResidueCleanup`）。
   */
  setUpdateKey(base64: string): void {
    this.scheduleResidueCleanup()
    if (this.updateKeyText === base64) return
    this.updateKeyText = base64
    try {
      this.updateKey = createPublicKey({ key: Buffer.from(base64, "base64"), format: "der", type: "spki" })
    } catch {
      this.updateKey = null
      this.options.log.error("update", "welcome.updateKey 不是有效的 Ed25519 公钥，本次连接不处理升级")
    }
  }

  /** 有流时先拒绝：升级会重启进程，正在跑的会话无法续接。 */
  handleOffer(offer: UpdateOfferFrame): UpdateDecision {
    const decline = (reason: string): UpdateDecision => {
      this.options.log.info("update", `拒绝升级 version=${String(offer.version)} reason=${reason}`)
      return { t: "decline", reason }
    }
    if (this.backup || this.options.hasActiveStreams()) return decline("busy")
    if (this.updateKey === null) return decline("no_update_key")
    if (typeof offer.version !== "string" || offer.version === "") return decline("invalid_offer")
    if (offer.version === this.options.currentVersion) return decline("same_version")
    if (!Number.isSafeInteger(offer.size) || offer.size <= 0 || offer.size > MAX_PACKAGE_BYTES) return decline("invalid_offer")
    if (typeof offer.sha256 !== "string" || !SHA256_RE.test(offer.sha256)) return decline("invalid_offer")
    if (typeof offer.signature !== "string" || !/^[0-9a-f]+$/i.test(offer.signature)) return decline("invalid_offer")
    if (!Number.isSafeInteger(offer.chunkSize) || offer.chunkSize <= 0) return decline("invalid_offer")
    this.transfer = {
      version: offer.version,
      size: offer.size,
      sha256: offer.sha256.toLowerCase(),
      signature: offer.signature.toLowerCase(),
      chunkSize: offer.chunkSize,
      transferId: null,
      chunks: new Map(),
      received: 0,
      reported: 0,
    }
    this.options.log.info("update", `接受升级 version=${offer.version} size=${offer.size}`)
    return { t: "accept" }
  }

  /** 返回 false 表示帧不属于当前传输（乱序、重复或编号不符），由调用方忽略。 */
  handleChunk(transferId: string, seq: number, data: string): boolean {
    const transfer = this.transfer
    if (transfer === null || typeof transferId !== "string") return false
    if (transfer.transferId === null) transfer.transferId = transferId
    if (transfer.transferId !== transferId) return false
    if (!Number.isSafeInteger(seq) || seq < 0) return false
    if (transfer.chunks.has(seq)) return false
    const chunk = Buffer.from(data, "base64")
    if (chunk.length === 0 || chunk.length > transfer.chunkSize) return false
    transfer.received += chunk.length
    if (transfer.received > transfer.size) {
      // 超过声明长度说明对端有问题；继续收只会撑爆内存。
      this.options.send({ t: "update.failed", version: transfer.version, reason: "size_mismatch" })
      this.transfer = null
      return false
    }
    transfer.chunks.set(seq, chunk)
    const interval = this.options.progressIntervalBytes ?? PROGRESS_INTERVAL_BYTES
    if (transfer.received - transfer.reported >= interval) {
      transfer.reported = transfer.received
      this.options.send({ t: "update.progress", transferId, received: transfer.received })
    }
    return true
  }

  // Bind HTTP bytes to this exact signed offer. A transport failure must leave
  // the accepted WebSocket prefix intact so the server can resume from it.
  downloadSize(id: string): number | undefined {
    const t = this.transfer
    if (!t || this.disposed || !id || (t.transferId !== null && t.transferId !== id) ||
        !newerRelease(t.version, this.options.currentVersion) || !this.signed(t)) return
    t.transferId = id
    return t.size
  }

  supplyDownload(id: string, bytes: Buffer): boolean {
    const t = this.transfer
    if (!t || t.transferId !== id || this.downloadSize(id) !== bytes.length || sha256Hex(bytes) !== t.sha256) return false
    t.chunks = new Map([[0, bytes]])
    t.received = bytes.length
    return true
  }

  get replacing() { return this.backup?.version }

  private signed(t: Transfer): boolean {
    if (this.updateKey?.asymmetricKeyType !== "ed25519") return false
    try {
      return verifySignature(null, daemonUpdatePayload(t.version, t.sha256, t.size), this.updateKey, Buffer.from(t.signature, "hex"))
    } catch { return false }
  }

  /** 收齐后校验并替换；返回 `update.applied` 表示已经切换到新版本并进入健康监督。 */
  async handleDone(transferId: string): Promise<void> {
    const transfer = this.transfer
    if (transfer === null || transfer.transferId !== transferId) return
    this.transfer = null
    const payload = assemble(transfer)
    if (payload === null) {
      this.options.send({ t: "update.failed", version: transfer.version, reason: "incomplete" })
      return
    }
    if (payload.length !== transfer.size) {
      this.options.send({ t: "update.failed", version: transfer.version, reason: "size_mismatch" })
      return
    }
    if (sha256Hex(payload) !== transfer.sha256) {
      this.options.send({ t: "update.failed", version: transfer.version, reason: "sha256_mismatch" })
      this.options.log.error("update", `升级包 SHA-256 不符 version=${transfer.version}`)
      return
    }
    const key = this.updateKey
    if (key === null) {
      this.options.send({ t: "update.failed", version: transfer.version, reason: "no_update_key" })
      return
    }
    if (!this.signed(transfer)) {
      this.options.send({ t: "update.failed", version: transfer.version, reason: "signature_mismatch" })
      this.options.log.error("update", `升级包签名校验失败 version=${transfer.version}`)
      return
    }
    // 传输可能要几分钟：期间新开的会话同样会被重启打断，替换前必须再查一次。
    if (this.options.hasActiveStreams()) {
      this.options.send({ t: "update.failed", version: transfer.version, reason: "busy" })
      this.options.log.info("update", `升级传输期间新开了会话，本次不替换 version=${transfer.version}`)
      return
    }
    try {
      await this.apply(transfer, payload)
    } catch (error) {
      this.options.log.error("update", `替换文件失败：${error instanceof Error ? error.message : String(error)}`)
      await this.rollback("apply_failed")
      this.options.send({ t: "update.failed", version: transfer.version, reason: "apply_failed" })
      return
    }
    this.options.send({ t: "update.applied", version: transfer.version })
    this.options.log.info("update", `已切换到新版本 version=${transfer.version}，等待健康信号`)
    this.startRollbackTimer()
  }

  handleAbort(transferId: string): void {
    if (this.transfer !== null && (this.transfer.transferId === transferId || this.transfer.transferId === null)) {
      this.options.log.info("update", `平台中止升级 transferId=${transferId}`)
      this.transfer = null
    }
  }

  /**
   * 本连接收到 `REPLACED`：说明新进程已经连上平台。再等 `healthConfirmDelayMs`：
   * 新进程仍存活就清理备份并退休，完成后 resolve(true)；新进程退出就回滚，回滚做完后 resolve(false)，
   * 调用方回到重连循环。返回 null 表示这次替代不是本进程发起的升级（没有待确认的备份）。
   *
   * 退休时只保证删掉控制台 exe 的备份：`smbot-daemon-run.exe.old` 是本进程正在执行的映像，
   * Windows 不允许删除，由接手的新进程在健康窗口之后清理（见 `cleanupResidue`）。
   *
   * 等待期间这个定时器必须保持引用：此刻连接已断、控制管道已让出，进程里没有别的句柄，
   * 一旦 unref，进程会在确认之前就退出——备份没人清理，新版本崩了也没人回滚。
   */
  handleReplaced(): Promise<boolean> | null {
    if (this.backup === null) return null
    const backup = this.backup
    this.clearRollbackTimer()
    const delay = this.options.healthConfirmDelayMs ?? HEALTH_CONFIRM_DELAY_MS
    this.options.log.info("update", `新版本已接管连接，${Math.round(delay / 1000)}s 后确认健康`)
    return new Promise<boolean>((resolve) => {
      this.healthResolve = resolve
      this.healthTimer = setTimeout(() => {
        this.healthTimer = null
        this.healthResolve = null
        if (this.disposed) return
        if (backup.child !== null && childExited(backup.child)) {
          // 新进程连上平台后又退出了：按失败回滚，本进程回到重连循环。
          this.options.log.error("update", "新版本进程已退出，开始回滚")
          void this.rollback("replacement_exited").then(() => resolve(false))
          return
        }
        this.cleanupBackup()
        this.options.log.info("update", `升级完成 version=${backup.version}`)
        resolve(true)
        this.options.onRetire(backup.version)
      }, delay)
    })
  }

  /** 替换后回滚的告知：要随下一次 hello 发给平台，平台回 welcome 后由 `acknowledgeRollback` 清掉。 */
  pendingRollback(): { version: string; reason: string } | null {
    return this.rollbackReport
  }

  acknowledgeRollback(): void {
    this.rollbackReport = null
  }

  /**
   * 清理上次升级留下的 `.old` / `.new`。由接手的新进程在健康窗口之后调用：
   * `smbot-daemon-run.exe.old` 是旧进程正在执行的映像，Windows 不允许删除，只能等它退出后再清。
   * 本进程自己在升级途中（正在接收升级包、或还有待回滚的备份）时不碰这些文件：
   * 此刻 `.new` 可能正写到一半，`.old` 还可能要用来回滚。返回目标是否全部不存在。
   */
  cleanupResidue(): boolean {
    if (this.transfer !== null || this.backup !== null) {
      this.options.log.info("update", "本进程升级进行中，不清理上次升级的残留文件")
      return false
    }
    const files = exeFiles(this.options.exeDir)
    const targets = this.options.posix ? [path.join(this.options.exeDir, "smbot-daemon.cjs.new")] : [files.exeBackup, files.staging, files.guiBackup, files.guiStaging]
    const removed: string[] = []
    for (const file of targets) {
      if (!existsSyncSafe(file)) continue
      try {
        rmSync(file, { force: true })
        removed.push(path.basename(file))
      } catch (error) {
        // 典型是 EBUSY / EPERM：还有进程在执行这个映像。下次升级 apply() 开头与卸载也会再清。
        this.options.log.warn("update", `残留文件暂时删不掉 ${path.basename(file)}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (removed.length > 0) this.options.log.info("update", `已清理上次升级的残留文件 ${removed.join("、")}`)
    return targets.every((file) => !existsSyncSafe(file))
  }

  /** 连接断开等场景下清理计时器；已经替换的文件保持现状（新版本会自己接管）。 */
  dispose(): void {
    this.disposed = true
    this.clearHealthTimer()
    this.clearRollbackTimer()
    this.clearResidueTimer()
    this.transfer = null
  }

  private startRollbackTimer(): void {
    this.clearRollbackTimer()
    const timeout = this.options.rollbackTimeoutMs ?? ROLLBACK_TIMEOUT_MS
    this.rollbackTimer = setTimeout(() => {
      this.rollbackTimer = null
      if (this.disposed || this.backup === null) return
      this.options.log.error("update", `${Math.round(timeout / 1000)}s 内没有收到新版本的健康信号，开始回滚`)
      void this.rollback("health_timeout")
    }, timeout)
    this.rollbackTimer.unref()
  }

  /**
   * 在首次收到 welcome 或通过 HTTPS 确认连接后安排清理。两种通道可能重复连接，
   * 而残留只需要清一次。`unref()` 与 `rollbackTimer` 一致——这个定时器不该替进程撑住事件循环。
   */
  scheduleResidueCleanup(): void {
    if (this.residueScheduled) return
    this.residueScheduled = true
    this.residueTimer = setTimeout(() => {
      this.residueTimer = null
      if (this.disposed) return
      this.cleanupResidue()
    }, this.options.residueCleanupDelayMs ?? RESIDUE_CLEANUP_DELAY_MS)
    this.residueTimer.unref()
  }

  /** 写入新文件、改名切换、生成 GUI 副本、启动新进程。任何一步抛错都由调用方回滚。 */
  private async apply(transfer: Transfer, payload: Buffer): Promise<void> {
    if (this.options.posix) {
      // Hard-link the old inode, then rename on the same filesystem. The
      // launcher's path remains valid even during the swap.
      const exe = path.join(this.options.exeDir, "smbot-daemon.cjs")
      const staging = exe + ".new", exeBackup = exe + ".old"
      rmSync(staging, { force: true })
      writeFileSync(staging, payload, { mode: 0o600, flag: "wx", flush: true })
      if (sha256Hex(readFileSync(staging)) !== transfer.sha256) throw Error("升级文件校验失败")
      rmSync(exeBackup, { force: true })
      linkSync(exe, exeBackup)
      renameSync(staging, exe)
      this.backup = { version: transfer.version, exe, exeBackup, gui: "", guiBackup: null, child: null }
    } else this.installWindows(transfer, payload)
    if (this.options.beforeSpawn) {
      this.handedOff = true
      await this.options.beforeSpawn()
    }
    const child = this.options.spawnReplacement(transfer.version, this.options.exeDir)
    if (!child) throw new Error("新版本无法启动")
    this.backup!.child = child
  }

  private installWindows(transfer: Transfer, payload: Buffer) {
    const { exe, staging, exeBackup, gui, guiBackup, guiStaging } = exeFiles(this.options.exeDir)
    writeFileSync(staging, payload, { mode: 0o755 })
    if (sha256Hex(readFileSync(staging)) !== transfer.sha256) {
      rmSync(staging, { force: true })
      throw new Error("写入后的文件 SHA-256 与升级包不符")
    }
    rmSync(exeBackup, { force: true })
    renameSync(exe, exeBackup)
    this.backup = { version: transfer.version, exe, exeBackup, gui, guiBackup: null, child: null }
    try {
      renameSync(staging, exe)
    } catch (error) {
      rmSync(staging, { force: true })
      throw error
    }
    // GUI 副本：旧的存在就备份，新的从刚切换的正式文件生成。
    if (existsSyncSafe(gui)) {
      rmSync(guiBackup, { force: true })
      renameSync(gui, guiBackup)
      this.backup.guiBackup = guiBackup
    }
    rmSync(guiStaging, { force: true })
    createGuiCopy(exe, guiStaging)
    renameSync(guiStaging, gui)
  }

  /**
   * 回滚：结束新进程，把两个 `.old` 用改名还原成正式名。改名不受运行映像锁影响，
   * 所以本进程执行的 `smbot-daemon-run.exe` 也能原地还原，回滚不留下需要再清理的残留。
   * 失败只记日志——文件已被替换时强行恢复更危险。
   */
  private async rollback(reason: string): Promise<void> {
    const backup = this.backup
    this.clearHealthTimer()
    this.clearRollbackTimer()
    if (backup === null) return
    this.backup = null
    if (reason === "replacement_exited") {
      // 平台已经按新进程连上把这次升级记成成功：下次 hello 带上这条记录纠正它。
      this.rollbackReport = { version: backup.version, reason }
    }
    if (backup.child !== null) {
      try {
        backup.child.kill("SIGKILL")
      } catch {
        // 进程可能已经退出。
      }
    }
    try {
      if (!this.options.posix) rmSync(backup.gui, { force: true })
    } catch {
      // 尽力而为。
    }
    try {
      if (backup.guiBackup !== null) renameSync(backup.guiBackup, backup.gui)
    } catch {
      // 尽力而为。
    }
    try {
      if (!this.options.posix) rmSync(backup.exe, { force: true })
      renameSync(backup.exeBackup, backup.exe)
      this.options.log.warn("update", `已回滚到旧版本 reason=${reason}`)
    } catch (error) {
      this.options.log.error("update", `回滚失败，需要人工处理：${error instanceof Error ? error.message : String(error)}`)
    }
    // 只有之前真的让出过管道才需要重新监听：没让出时管道还在本进程手里，重听只会报占用。
    if (this.handedOff) {
      this.handedOff = false
      await this.restoreControl(reason)
    }
  }

  /** 回滚后把控制管道拿回来；拿不回只记日志，本进程仍连着平台，不影响升级结果判定。 */
  private async restoreControl(reason: string): Promise<void> {
    if (this.options.afterRollback === undefined) return
    try {
      await this.options.afterRollback(reason)
    } catch (error) {
      this.options.log.error("update", `回滚后重新监听控制管道失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 退休前清理备份：`smbot-daemon.exe.old` 不在使用中，能删；`smbot-daemon-run.exe.old`
   * 是本进程正在执行的映像，Windows 不允许删除，这里只保证尽力而为。
   * 运行 exe 的备份由接手的新进程在健康窗口之后清理（见 `cleanupResidue`），
   * 下次升级 `apply()` 开头与卸载也会清理。
   */
  private cleanupBackup(): void {
    const backup = this.backup
    this.backup = null
    if (backup === null) return
    try {
      rmSync(backup.exeBackup, { force: true })
    } catch {
      // 下次升级前还会再删。
    }
    if (backup.guiBackup !== null) {
      try {
        rmSync(backup.guiBackup, { force: true })
      } catch {
        // 正在执行的映像删不掉：留给接手的新进程。
      }
    }
  }

  private clearHealthTimer(): void {
    if (this.healthTimer !== null) clearTimeout(this.healthTimer)
    this.healthTimer = null
    // 窗口被清掉时连接已由 stop() 结束，等待方不需要结论。
    this.healthResolve = null
  }

  private clearRollbackTimer(): void {
    if (this.rollbackTimer !== null) clearTimeout(this.rollbackTimer)
    this.rollbackTimer = null
  }

  private clearResidueTimer(): void {
    if (this.residueTimer !== null) clearTimeout(this.residueTimer)
    this.residueTimer = null
  }
}

/** 正式文件与升级暂存 / 备份文件：`apply()`、回滚与残留清理都从这一处推导命名。 */
interface ExeFiles {
  exe: string
  staging: string
  exeBackup: string
  gui: string
  guiStaging: string
  guiBackup: string
}

function exeFiles(exeDir: string): ExeFiles {
  const exe = path.join(exeDir, DAEMON_EXE_NAME)
  const gui = path.join(exeDir, DAEMON_RUN_EXE_NAME)
  return { exe, staging: `${exe}.new`, exeBackup: `${exe}.old`, gui, guiStaging: `${gui}.new`, guiBackup: `${gui}.old` }
}

function existsSyncSafe(file: string): boolean {
  try {
    return existsSync(file)
  } catch {
    return false
  }
}

/** 被信号结束时 `exitCode` 仍是 null，必须同时看 `signalCode`，否则会误判成「还活着」。 */
function childExited(child: Replacement): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/** 序号必须从 0 连续到 n-1；有缺口就当没收到。 */
function assemble(transfer: Transfer): Buffer | null {
  const count = transfer.chunks.size
  if (count === 0) return null
  const parts: Buffer[] = []
  for (let seq = 0; seq < count; seq += 1) {
    const chunk = transfer.chunks.get(seq)
    if (chunk === undefined) return null
    parts.push(chunk)
  }
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
}
