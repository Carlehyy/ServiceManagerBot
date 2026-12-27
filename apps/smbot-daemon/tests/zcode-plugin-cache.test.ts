import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { acquireHome, sessionRoot } from "../src/background.js"
import { silentLogger } from "../src/log.js"
import { ZcodePluginCache } from "../src/zcode-plugin-cache.js"

const roots: string[] = []
const marketplace = "zcode-plugins-official"
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "zcode-plugins-")))
  roots.push(home)
  const cache = new ZcodePluginCache(home, silentLogger)
  const root = (id: string) => sessionRoot(home, "zcode", id.repeat(64))
  return { home, root, cache }
}
afterEach(() => {
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

function seed(plugins: string, source = "filesystem", plugin = "pdf") {
  const version = join(plugins, "cache", marketplace, plugin, "1.2.0")
  mkdirSync(version, { recursive: true })
  writeFileSync(join(version, ".zcode-plugin-seed.json"), JSON.stringify({
    source, version: 1, marketplace, plugin, pluginVersion: "1.2.0",
  }))
  writeFileSync(join(version, "index.js"), "bundled")
  return version
}
const plugins = (root: string) => join(root, ".zcode", "cli", "plugins")
const writer = (root: string) => acquireHome(root, AbortSignal.timeout(2000))

it("只回收已确认的内置版本，保留会话数据、插件状态及无法识别的来源", async () => {
  const { root, cache } = fixture()
  const a = root("a"), b = root("b")
  const lease = await writer(a)
  const dir = plugins(a)
  const first = seed(dir), second = seed(dir, "sea", "documents")
  const other = seed(dir, "cdn", "download")
  const malformed = seed(dir, "sea", "bad")
  writeFileSync(join(malformed, ".zcode-plugin-seed.json"), "{")
  const stale = seed(dir, "sea", "wrong")
  writeFileSync(join(stale, ".zcode-plugin-seed.json"), readFileSync(join(first, ".zcode-plugin-seed.json")))
  const saved = [join(dir, "data", "pdf"), join(dir, "cache", "other"), join(a, ".zcode", "cli", "db"),
    join(a, ".zcode", "cli", "rollout"), join(a, ".zcode", "v2")]
  for (const path of saved) {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, "state"), "private")
  }
  lease.release()
  await cache.released(a)
  await cache.released(a)
  expect(existsSync(first)).toBe(true)
  await cache.released(b)
  expect([first, second].some(existsSync)).toBe(false)
  for (const path of [other, malformed, stale]) expect(existsSync(join(path, "index.js"))).toBe(true)
  for (const path of saved) expect(readFileSync(join(path, "state"), "utf8")).toBe("private")
})

it("重启与回收不打断已重新打开的写入者，随后能清除过期与中断的缓存", async () => {
  const { root, cache, home } = fixture()
  const a = root("1"), b = root("2")
  const first = seed(plugins(a)), second = seed(plugins(b))
  const abandoned = join(home, "agents", "zcode", ".smbot-evicted-" + randomUUID())
  mkdirSync(abandoned)
  writeFileSync(join(abandoned, "partial"), "")
  ;(await writer(b)).release()
  await cache.released(a)
  const active = await writer(a)
  try {
    await cache.released(b)
    expect(existsSync(first)).toBe(true)
    await new ZcodePluginCache(home, silentLogger).recover()
    expect(existsSync(first)).toBe(true)
    expect(existsSync(second)).toBe(false)
    expect(existsSync(abandoned)).toBe(false)
  } finally { active.release() }
  await cache.released(a)
  await cache.released(b)
  expect(existsSync(first)).toBe(false)
})

it("目录链接、外部路径、未知会话和个人插件均不在清理范围", async () => {
  const { root, cache, home } = fixture()
  const outside = fixture().home
  const personal = seed(plugins(outside))
  const scope = root("a")
  ;(await writer(scope)).release()
  const link = (target: string, name: string) => symlinkSync(target, name, process.platform === "win32" ? "junction" : "dir")
  link(join(outside, ".zcode"), join(scope, ".zcode"))
  const unknown = seed(plugins(root("b")))
  const base = join(home, "agents", "zcode")
  link(outside, join(base, "c".repeat(64)))
  link(outside, join(base, ".smbot-evicted-" + randomUUID()))
  const safe = root("d")
  ;(await writer(safe)).release()
  const version = seed(plugins(safe))
  link(outside, join(version, "external"))
  await cache.released(outside)
  await cache.recover()
  expect(existsSync(version)).toBe(false)
  expect(existsSync(unknown)).toBe(true)
  expect(readFileSync(join(personal, "index.js"), "utf8")).toBe("bundled")
})
