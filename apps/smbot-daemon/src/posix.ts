import { randomUUID } from "node:crypto"
import { readFileSync, accessSync, mkdirSync, renameSync, rmSync, writeFileSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { employeeDesktopMode } from "./background.js"
import type { AgentRuntime } from "../../smbot/src/agent/acp/daemon-protocol.js"
import { bundledCli } from "./codex-bridge.js"
import { macDesktop, type MacDesktop } from "./mac-adapters.js"
import { daemonHome } from "./paths.js"
import { ACP_PRESETS, ACP_PRESET_IDS, type AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import type { StreamLaunch } from "./streams.js"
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

// This legacy PATH shim hides the actual runtime and package tree from the
// Mac sandbox. Use the bundled bridge instead of granting wider filesystem access.
function legacyZcodeShim(file: string): boolean {
  try {
    if (statSync(file).size > 2048) return false
    const lines = readFileSync(file, "utf8").trim().split("\n")
    if (lines.length !== 2 || lines[0] !== "#!/bin/sh") return false
    const bin = /^exec "(\/[^"]+\/node_modules\/\.bin)\/node" /.exec(lines[1]!)?.[1]
    return !!bin && lines[1] === `exec "${bin}/node" "${bin}/zcode-acp-server" "$@"`
  } catch { return false }
}

// Inspection and launch select the same entry. Creating files and starting
// Electron are deferred until a stream actually opens.
function resolveAgent(id: AcpPresetId, env: NodeJS.ProcessEnv, desktop?: MacDesktop):
  { source: AgentRuntime["source"]; launch: () => StreamLaunch } | undefined {
  const override = env["SMBOT_ACP_" + id.toUpperCase()]
  const candidates = override ? [override] : (env.PATH ?? "").split(":")
    .filter(dir => path.posix.isAbsolute(dir)).map(dir => path.join(dir, ACP_PRESETS[id].posix))
  const file = candidates.find(candidate => usable(candidate, constants.X_OK))
  if (!file && override) return
  if (!file && id === "codex" && bundledAdapter(env)) return { source: "desktop", launch: () => adapterLaunch(env) }
  const adapters = desktop?.adapters
  if (desktop && adapters && id === "zcode" && !env.ZCODE_BIN && (!file || (!override && legacyZcodeShim(file)))) {
    for (const root of desktop.applications) {
      const contents = path.join(root, "ZCode.app/Contents")
      const electron = path.join(contents, "MacOS/ZCode")
      const zcodeBin = path.join(contents, "Resources/glm/zcode.cjs")
      if (usable(electron, constants.X_OK) && usable(zcodeBin, constants.R_OK)) {
        return { source: "desktop", launch: () => {
          // The bundled adapter requires Node 24. When the daemon already
          // runs on it, avoid booting Electron for a stdio-only bridge.
          const native = Number(process.versions.node.split(".")[0]) >= 24
          const launch = buildLaunch({
            file: native ? process.execPath : electron, args: [path.join(adapters(), "zcode-acp-server/dist/cli.js"), "server"],
            zcodeBin, electron: !native,
          }, native ? "" : desktop.shim())
          launch.env.ZCODE_NODE = env.ZCODE_NODE || process.execPath
          return { ...launch, zcodePackages: path.join(contents, "Resources/glm/packages") }
        } }
      }
    }
  }
  if (desktop && id === "deepseek" && (file ? path.basename(file) === "dsh-acp" : adapters) && !env.DSH_PATH && !env.DSH_ACP_HOST) {
    for (const root of desktop.applications) {
      const contents = path.join(root, "DeepSeek Harness.app/Contents")
      const electron = path.join(contents, "MacOS/DeepSeek Harness")
      const archive = path.join(contents, "Resources/app.asar")
      if (usable(electron, constants.X_OK) && usable(archive, constants.R_OK)) {
        const source = file ? "mixed" : "desktop"
        return { source, launch: () => {
          const entry = file ? realpathSync(file) : path.join(adapters!(), "@openma/deepseek-harness-acp/dist/bin.js")
          const cli = path.join(contents, "Resources/runtime/cli/bin/dsh")
          return {
            ...buildLaunch({ file: electron, args: [entry, "--dsh-path", path.join(archive, "dsh")], electron: true }, desktop.shim()),
            ...(!override && usable(cli, constants.X_OK) ? { dshDesktopCli: cli } : {}),
          }
        } }
      }
    }
  }
  if (file) return { source: override ? "custom" : "adapter", launch: () => externalLaunch(id, env, file, desktop) }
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
  if (id === "zcode" && desktop && !env.SMBOT_ACP_ZCODE) {
    for (const root of desktop.applications) {
      const glm = path.join(root, "ZCode.app/Contents/Resources/glm")
      const cli = path.join(glm, "zcode.cjs")
      if ((!env.ZCODE_BIN || env.ZCODE_BIN === cli) && usable(cli, constants.R_OK))
        return { file, args, env: {}, zcodePackages: path.join(glm, "packages") }
    }
  }
  return { file, args, env: {} }
}

export function posixLaunch(id: AcpPresetId, env = process.env, desktop?: MacDesktop) {
  const runtime = resolveAgent(id, env, desktop)
  if (!runtime) throw new RpcError("daemon_spawn_failed", "未找到可执行的 ACP 程序")
  return runtime.launch()
}

export function inspectPosix(env = process.env, desktop = process.platform === "darwin" ? macDesktop(() => "") : undefined) {
  const runtimes: Record<string, AgentRuntime> = {}
  const installed = ACP_PRESET_IDS.filter(id => {
    const entry = resolveAgent(id, env, desktop)
    if (entry && id !== "codeagent") {
      const mode = employeeDesktopMode(id, env)
      // Reuse the existing sync capability so older consoles can also show
      // the connection probe without advertising general desktop delivery.
      runtimes[id] = { source: entry.source, desktop: mode === "auto" ? "sync" : mode }
    }
    return !!entry
  })
  return {
    home: os.homedir(),
    installed, runtimes,
    missing: ACP_PRESET_IDS.filter(id => !installed.includes(id)).map(id => ({ id, code: null })),
  }
}
