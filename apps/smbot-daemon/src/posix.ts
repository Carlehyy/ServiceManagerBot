import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WINDOWS_RUNTIME_IDS, type WindowsRuntimeId } from "./agent-scripts.js"
import { buildLaunch, RpcError } from "./rpc.js"

// Only the local account can choose the executable. Never search the project's cwd.
const commands = {
  zcode: "zcode-acp-server",
  codeagent: "codeagent",
  deepseek: "dsh-acp",
}

function executable(id: WindowsRuntimeId, env: NodeJS.ProcessEnv) {
  const override = env["SMBOT_ACP_" + id.toUpperCase()]
  const candidates = override ? [override] : (env.PATH ?? "").split(":")
    .filter(dir => path.posix.isAbsolute(dir)).map(dir => path.join(dir, commands[id]))
  return candidates.find(file => {
    if (!path.posix.isAbsolute(file)) return false
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  })
}

export function posixLaunch(id: WindowsRuntimeId, env = process.env, desktop?: { shim: () => string; applications: string[] }) {
  const file = executable(id, env)
  if (!file) throw new RpcError("daemon_spawn_failed", "未找到可执行的 ACP 程序")
  if (desktop && id === "deepseek" && path.basename(file) === "dsh-acp" && !env.DSH_PATH && !env.DSH_ACP_HOST) {
    for (const root of desktop.applications) {
      const contents = path.join(root, "DeepSeek Harness.app/Contents")
      const electron = path.join(contents, "MacOS/DeepSeek Harness")
      const archive = path.join(contents, "Resources/app.asar")
      if (existsSync(electron) && existsSync(archive)) {
        return buildLaunch({ file: electron, args: [realpathSync(file), "--dsh-path", path.join(archive, "dsh")], electron: true }, desktop.shim())
      }
    }
  }
  if (id === "deepseek" && !desktop && env.DSH_ACP_MODELS) {
    // 来源仅限目标机本地配置，网页不可传入启动参数。
    const models = [...new Set(env.DSH_ACP_MODELS.split(",").map(value => value.trim()))]
    if (models.length > 64 || models.some(value => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value))) {
      throw new RpcError("daemon_spawn_failed", "目标电脑模型列表配置无效")
    }
    return { file, args: ["--models", models.join(",")], env: {} }
  }
  const args = id === "codeagent" ? ["--acp"] : id === "zcode" && path.basename(file) === "zcode-acp" ? ["server"] : []
  return { file, args, env: {} }
}

export function inspectPosix(env = process.env) {
  const installed = WINDOWS_RUNTIME_IDS.filter(id => executable(id, env))
  return {
    home: os.homedir(),
    installed,
    missing: WINDOWS_RUNTIME_IDS.filter(id => !installed.includes(id)).map(id => ({ id, code: null })),
  }
}
