import { lstatSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { zcodeSource } from "./background.js"

// Observe metadata only. Neither file names, file contents nor stamps cross the wire.
export function observeModelChanges(env = process.env) {
  const dsh = env.DSH_HOME || join(homedir(), ".dsh")
  const files = {
    codex: [join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml")],
    zcode: ["config.json", "provider_config.json", "setting.json"].map(name => join(zcodeSource(env), "v2", name)),
    deepseek: [join(dsh, "cordis.patch.yml"), join(dsh, "profiles", "desktop", "cordis.patch.yml")],
  }
  const keys = Object.keys(files) as (keyof typeof files)[]
  const stamp = (path: string) => {
    try {
      const stat = lstatSync(path)
      return stat.isFile() ? [stat.ino, stat.size, stat.mtimeMs] : null
    } catch { return null }
  }
  const read = () => keys.map(key => JSON.stringify(files[key].map(stamp)))
  let last = read()
  return () => {
    const current = read()
    const changed = keys.filter((_, i) => current[i] !== last[i])
    last = current
    return changed
  }
}
