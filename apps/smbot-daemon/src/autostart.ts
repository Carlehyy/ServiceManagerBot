/**
 * 「登录后自启动」：写 HKCU\Software\Microsoft\Windows\CurrentVersion\Run。
 *
 * 只支持用户级自启：Daemon 是用户级进程，不承诺注销后或无人登录时运行，
 * 因此不碰计划任务与服务；写 HKCU 也不需要管理员权限。
 * 命令固定指向 GUI 副本，路径带引号（用户名或目录可能含空格）。
 */
import { spawnSync } from "node:child_process"

export const AUTOSTART_VALUE_NAME = "ServiceManagerBotDaemon"
export const AUTOSTART_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"

export class AutostartError extends Error {
  readonly code = "autostart_failed"
  constructor(message: string) {
    super(message)
    this.name = "AutostartError"
  }
}

/** 命令串用双引号包住 exe 路径，再跟 `run` 子命令。 */
export function autostartCommand(exePath: string): string {
  if (exePath.trim() === "") throw new AutostartError("自启动命令缺少程序路径")
  return `"${exePath}" run`
}

interface RegResult {
  status: number | null
  stdout: string
  stderr: string
}

function runReg(args: readonly string[]): RegResult {
  const result = spawnSync("reg.exe", [...args], { encoding: "utf8", windowsHide: true, shell: false, timeout: 15_000 })
  if (result.error) throw new AutostartError(`无法执行 reg.exe：${result.error.message}`)
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

export interface AutostartOptions {
  platform?: NodeJS.Platform
  /** 注入执行器，测试不真的改注册表。 */
  run?: (args: readonly string[]) => RegResult
}

export function setAutostart(enabled: boolean, exePath: string, options: AutostartOptions = {}): void {
  if ((options.platform ?? process.platform) !== "win32") {
    throw new AutostartError("当前平台不支持「登录后自启动」（第一版只支持 Windows 10/11）")
  }
  const run = options.run ?? runReg
  if (enabled) {
    const command = autostartCommand(exePath)
    const result = run(["add", AUTOSTART_KEY, "/v", AUTOSTART_VALUE_NAME, "/t", "REG_SZ", "/d", command, "/f"])
    if (result.status !== 0) {
      throw new AutostartError(`写入自启动项失败（reg.exe 退出码 ${result.status ?? "-"}）${result.stderr.trim() === "" ? "" : `：${result.stderr.trim()}`}`)
    }
    return
  }
  const result = run(["delete", AUTOSTART_KEY, "/v", AUTOSTART_VALUE_NAME, "/f"])
  // 值不存在时 reg 返回 1：关闭自启本来就是幂等操作，不当成错误。
  if (result.status !== 0 && !/unable to find|找不到/i.test(result.stderr)) {
    throw new AutostartError(`删除自启动项失败（reg.exe 退出码 ${result.status ?? "-"}）`)
  }
}

/** 读回当前值；不存在返回 null。 */
export function readAutostart(options: AutostartOptions = {}): string | null {
  if ((options.platform ?? process.platform) !== "win32") return null
  const run = options.run ?? runReg
  const result = run(["query", AUTOSTART_KEY, "/v", AUTOSTART_VALUE_NAME])
  if (result.status !== 0) return null
  // 输出形如：`    ServiceManagerBotDaemon    REG_SZ    "C:\...\smbot-daemon-run.exe" run`
  const match = new RegExp(`${AUTOSTART_VALUE_NAME}\\s+REG_SZ\\s+(.*)$`, "m").exec(result.stdout)
  return match?.[1]?.trim() ?? null
}

export function isAutostartEnabled(options: AutostartOptions = {}): boolean {
  return readAutostart(options) !== null
}
