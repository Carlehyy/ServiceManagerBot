/**
 * 数据目录与文件布局。
 *
 * 数据目录默认 `%LOCALAPPDATA%\ServiceManagerBot\daemon\`（用户级、随登录用户私有），
 * `SMBOT_DAEMON_HOME` 可覆盖：测试必须用它把落盘重定向到临时目录，避免碰真实用户配置。
 */
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"

export const DAEMON_EXE_NAME = "smbot-daemon.exe"
/** GUI 子系统副本：后台启动与「登录后自启动」都指向它，避免弹控制台窗口。 */
export const DAEMON_RUN_EXE_NAME = "smbot-daemon-run.exe"
export const DAEMON_CONFIG_NAME = "config.json"
export const DAEMON_LOG_DIR = "logs"
export const DAEMON_LOG_NAME = "daemon.log"

/** 单文件 2 MiB、保留 3 个历史文件：日志只做排障，不能无限增长。 */
export const DAEMON_LOG_MAX_BYTES = 2 * 1024 * 1024
export const DAEMON_LOG_KEEP = 3

/**
 * 数据目录。没有 LOCALAPPDATA（服务账户、精简环境）时退到 `os.homedir()` 下的同名目录，
 * 保证「用户级进程」语义不变，不会写到系统目录。
 */
export function daemonHome(env: NodeJS.Dict<string> = process.env, homedir: string = os.homedir()): string {
  const override = env.SMBOT_DAEMON_HOME
  if (typeof override === "string" && override.trim() !== "") return path.resolve(override)
  const localAppData = env.LOCALAPPDATA
  const base = typeof localAppData === "string" && localAppData.trim() !== "" ? localAppData : homedir
  return path.join(base, "ServiceManagerBot", "daemon")
}

export function configPath(home: string): string {
  return path.join(home, DAEMON_CONFIG_NAME)
}

export function logPath(home: string): string {
  return path.join(home, DAEMON_LOG_DIR, DAEMON_LOG_NAME)
}

export function consoleExePath(home: string): string {
  return path.join(home, DAEMON_EXE_NAME)
}

export function guiExePath(home: string): string {
  return path.join(home, DAEMON_RUN_EXE_NAME)
}

/** DeepSeek Harness 走 Electron 时，console.* 默认写 stdout 会把 ACP 帧冲散；这里放 shim 脚本。 */
export function electronShimPath(home: string): string {
  return path.join(home, "run", "electron-console-shim.cjs")
}

/**
 * 单实例锁与控制管道的名字。Windows 按用户名散列，POSIX 使用私有数据目录，避免同机多账号互相干扰；
 * 用户名本身不上线、不落日志。
 */
export function controlPipeName(env: NodeJS.Dict<string> = process.env, platform: NodeJS.Platform = process.platform): string {
  const userName = env.USERNAME ?? env.USER ?? "user"
  const digest = createHash("sha256").update(userName.toLowerCase()).digest("hex").slice(0, 16)
  return platform === "win32" ? `\\\\.\\pipe\\smbot-daemon-${digest}` : path.join(daemonHome(env), "control.sock")
}
