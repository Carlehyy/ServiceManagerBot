import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { daemonHome } from "../paths.js"
declare const SMBOT_DSH_PLUGIN: string
declare const SMBOT_ZCODE_WINDOW: string

export const pluginName = "smbot-live-settings"

function privateFolder(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const stat = lstatSync(folder)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error("同步目录必须为本人私有目录")
}

export function liveDirectory(home: string) {
  const dir = join(home, "live")
  const socket = join(dir, "settings.sock")
  if (Buffer.byteLength(socket) >= 104) throw Error("Daemon 目录过长")
  privateFolder(dir)
  return { dir, preamble: "const SMBOT_LIVE_SOCKET=" + JSON.stringify(socket) + ";\n" }
}

function save(file: string, data: string, mode = 0o600) {
  const existing = lstatSync(file, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isFile() || existing.uid !== process.getuid?.() || existing.size > 1024 * 1024)
      throw Error("同步组件文件异常")
    if (readFileSync(file, "utf8") === data) return
  }
  const temp = file + "." + randomUUID()
  try {
    writeFileSync(temp, data, { flag: "wx", mode })
    renameSync(temp, file)
  } finally { rmSync(temp, { force: true }) }
}

export function preparePlugin(home: string, source = SMBOT_DSH_PLUGIN) {
  const { dir, preamble } = liveDirectory(home)
  const plugin = join(dir, "plugin")
  privateFolder(plugin)
  const manifest = join(plugin, "package.json")
  if (lstatSync(manifest, { throwIfNoEntry: false }) &&
      JSON.parse(readFileSync(manifest, "utf8")).name !== pluginName) throw Error("保留已有插件")
  save(join(plugin, "index.js"), preamble + source)
  save(manifest, JSON.stringify({
    name: pluginName,
    version: "1.0.0",
    type: "module",
    main: "index.js",
    exports: { ".": "./index.js" },
    dsh: { bundle: { patch: "cordis.patch.yml" } },
  }))
  save(join(plugin, "cordis.patch.yml"), "- insert:\n    - id: smbot-live-settings\n      name: smbot-live-settings\n")
  return plugin
}

export function prepareLive() {
  const home = daemonHome()
  const { dir, preamble } = liveDirectory(home)
  preparePlugin(home)
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  save(join(dir, "zcode.cjs"), preamble + SMBOT_ZCODE_WINDOW)
  save(
    join(dir, "start-zcode"),
    "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(join(dir, "zcode.cjs")) + "\n",
    0o700,
  )
  console.log("已生成桌面同步组件。请按使用指南启用并重启 Daemon。")
}
