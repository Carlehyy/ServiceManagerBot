import { randomUUID } from "node:crypto"
import { lstat, readdir, readFile, rename, rm, rmdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { acquireHome, directory } from "./background.js"
import type { Logger } from "./log.js"

const marketplace = "zcode-plugins-official"
const scope = /^[a-f0-9]{64}$/
const retired = /^\.smbot-evicted-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const components = [".zcode", "cli", "plugins", "cache", marketplace]

async function bundled(path: string, plugin: string, version: string) {
  const marker = join(path, ".zcode-plugin-seed.json")
  try {
    const stat = await lstat(marker)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return false
    const seed = JSON.parse(await readFile(marker, "utf8"))
    return seed?.version === 1 && seed.marketplace === marketplace &&
      seed.plugin === plugin && seed.pluginVersion === version &&
      (seed.source === "filesystem" || seed.source === "sea")
  } catch { return false }
}

// Keep the last closed session warm. Never lend its writable files to another
// session. Cold starts can reseed the bundled plugins from the installed CLI.
export class ZcodePluginCache {
  private recent?: string
  private pending = Promise.resolve()

  constructor(private readonly home: string, private readonly log: Logger) {}

  recover() {
    return this.enqueue(async () => {
      const base = await directory(this.home, "agents", "zcode")
      if (!base) return
      for (const entry of await readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        try {
          if (retired.test(entry.name)) await this.discard(join(base, entry.name))
          else if (scope.test(entry.name)) await this.evict(entry.name)
        } catch (error) { this.report(error) }
      }
    })
  }

  released(root: string) {
    const name = basename(root)
    if (!scope.test(name) || root !== join(this.home, "agents", "zcode", name)) return this.pending
    const previous = this.recent
    this.recent = name
    if (!previous || previous === name) return this.pending
    return this.enqueue(() => this.evict(previous))
  }

  private enqueue(work: () => Promise<void>) {
    // Bound filesystem work even when many children exit at once.
    this.pending = this.pending.then(work).catch(error => this.report(error))
    return this.pending
  }

  private report(error: unknown) {
    const err = error as { code?: string; errcode?: number }
    if (err.code !== "ENOENT" && err.errcode !== 5) // Missing or held by a live writer.
      this.log.warn("zcode", "插件缓存暂未清理，下次启动时重试")
  }

  private async discard(path: string) {
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  }

  private async evict(name: string) {
    if (this.recent === name) return
    const base = await directory(this.home, "agents", "zcode")
    const root = base && await directory(base, name)
    // Already cold sessions need no SQLite connection or plugin enumeration.
    if (!base || !root || !await directory(root, ...components)) return
    const trash: string[] = []
    // Never wait for or terminate an active process. Recheck recency under
    // the same cross-process lock used by the launcher.
    const lease = await acquireHome(root, "if-idle")
    try {
      if (this.recent === name) return
      const cache = await directory(root, ...components)
      if (!cache) return
      for (const plugin of await readdir(cache, { withFileTypes: true })) {
        if (!plugin.isDirectory()) continue
        const parent = join(cache, plugin.name)
        const before = trash.length
        for (const version of await readdir(parent, { withFileTypes: true })) {
          if (!version.isDirectory()) continue
          const path = join(parent, version.name)
          if (!await bundled(path, plugin.name, version.name)) continue
          // Rename complete versions out of the session before releasing
          // the writer. A restart cannot see a half-removed executable.
          const target = join(base, ".smbot-evicted-" + randomUUID())
          await rename(path, target)
          trash.push(target)
        }
        // Non-recursive. Leave third-party or unrecognized entries intact.
        if (trash.length > before) await rmdir(parent).catch(() => {})
      }
      if (trash.length) await rmdir(cache).catch(() => {})
    } finally {
      lease.release()
      for (const path of trash) await this.discard(path).catch(error => this.report(error))
    }
  }
}
