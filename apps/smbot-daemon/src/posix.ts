import { randomUUID } from "node:crypto"
import { accessSync, mkdirSync, renameSync, rmSync, writeFileSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { bundledCli } from "./codex-bridge.js"
import { macDesktop, type MacDesktop } from "./mac-adapters.js"
import { daemonHome } from "./paths.js"
import { ACP_PRESETS, ACP_PRESET_IDS, type AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import { buildLaunch, RpcError } from "./rpc.js"

declare const SMBOT_PACKAGED_CODEX_ACP: string

function bundledAdapter(env: NodeJS.ProcessEnv) {
  return process.platform === "darwin" && typeof SMBOT_PACKAGED_CODEX_ACP === "string" &&
    !env.SMBOT_ACP_CODEX && existsSync(bundledCli)
}

function adapterLaunch(env: NodeJS.ProcessEnv) {
  const dir = path.join(daemonHome(env), "run")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, "smbot-codex-acp.mjs")
  const tmp = file + "." + randomUUID()
  try {
    writeFileSync(tmp, gunzipSync(Buffer.from(SMBOT_PACKAGED_CODEX_ACP, "base64")), { mode: 0o600, flag: "wx" })
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
  return { file: process.execPath, args: [file], env: { CODEX_PATH: bundledCli } }
}

function usable(file: string, mode: number) {
  if (!path.posix.isAbsolute(file)) return false
  try {
    accessSync(file, mode)
    return statSync(file).isFile()
  } catch { return false }
}

// Inspection and launch select the same entry. Creating files and starting
// Electron are deferred until a stream actually opens.
function resolveAgent(id: AcpPresetId, env: NodeJS.ProcessEnv, desktop?: MacDesktop) {
  const override = env["SMBOT_ACP_" + id.toUpperCase()]
  const candidates = override ? [override] : (env.PATH ?? "").split(":")
    .filter(dir => path.posix.isAbsolute(dir)).map(dir => path.join(dir, ACP_PRESETS[id].posix))
  const file = candidates.find(candidate => usable(candidate, constants.X_OK))
  if (!file && override) return
  if (!file && id === "codex" && bundledAdapter(env)) return () => adapterLaunch(env)
  const adapters = desktop?.adapters
  if (desktop && adapters && !file && id === "zcode" && !env.ZCODE_BIN) {
    for (const root of desktop.applications) {
      const contents = path.join(root, "ZCode.app/Contents")
      const electron = path.join(contents, "MacOS/ZCode")
      const zcodeBin = path.join(contents, "Resources/glm/zcode.cjs")
      if (usable(electron, constants.X_OK) && usable(zcodeBin, constants.R_OK)) {
        return () => {
          const launch = buildLaunch({
            file: electron, args: [path.join(adapters(), "zcode-acp-server/dist/cli.js"), "server"], zcodeBin, electron: true,
          }, desktop.shim())
          launch.env.ZCODE_NODE = env.ZCODE_NODE || process.execPath
          return launch
        }
      }
    }
  }
  if (desktop && id === "deepseek" && (file ? path.basename(file) === "dsh-acp" : adapters) && !env.DSH_PATH && !env.DSH_ACP_HOST) {
    for (const root of desktop.applications) {
      const contents = path.join(root, "DeepSeek Harness.app/Contents")
      const electron = path.join(contents, "MacOS/DeepSeek Harness")
      const archive = path.join(contents, "Resources/app.asar")
      if (usable(electron, constants.X_OK) && usable(archive, constants.R_OK)) {
        return () => {
          const entry = file ? realpathSync(file) : path.join(adapters!(), "@openma/deepseek-harness-acp/dist/bin.js")
          const cli = path.join(contents, "Resources/runtime/cli/bin/dsh")
          return {
            ...buildLaunch({ file: electron, args: [entry, "--dsh-path", path.join(archive, "dsh")], electron: true }, desktop.shim()),
            ...(!override && usable(cli, constants.X_OK) ? { dshDesktopCli: cli } : {}),
          }
        }
      }
    }
  }
  if (file) return () => externalLaunch(id, env, file, desktop)
}

function externalLaunch(id: AcpPresetId, env: NodeJS.ProcessEnv, file: string, desktop?: MacDesktop) {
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

export function posixLaunch(id: AcpPresetId, env = process.env, desktop?: MacDesktop) {
  const launch = resolveAgent(id, env, desktop)
  if (!launch) throw new RpcError("daemon_spawn_failed", "未找到可执行的 ACP 程序")
  return launch()
}

export function inspectPosix(env = process.env, desktop = process.platform === "darwin" ? macDesktop(() => "") : undefined) {
  const installed = ACP_PRESET_IDS.filter(id => resolveAgent(id, env, desktop))
  return {
    home: os.homedir(),
    installed,
    missing: ACP_PRESET_IDS.filter(id => !installed.includes(id)).map(id => ({ id, code: null })),
  }
}
