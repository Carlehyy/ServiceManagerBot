import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { reconcileHarness } from "../src/live/install.js"

describe.skipIf(process.platform === "win32")("DeepSeek desktop profile", () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "smbot-harness-")) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  function fixture() {
    const home = join(root, "daemon")
    const profile = join(root, "profiles/desktop")
    const file = join(profile, "package.json")
    const plugin = join(home, "live/plugin")
    const name = "smbot-live-settings"
    const current = { dependencies: { other: "1" } as Record<string,string>, dsh: { profile: { bundles: ["other"] } } }
    const save = () => writeFileSync(file, JSON.stringify(current))
    mkdirSync(join(profile, "node_modules"), {recursive: true})
    mkdirSync(home, { mode: 0o700 })
    save()
    const run = vi.fn(async (args: string[]) => {
      const link = join(profile, "node_modules", name)
      if (args.includes("add")) {
        current.dependencies[name] = "link:" + args.at(-1)
        current.dsh.profile.bundles.push(name)
        symlinkSync(plugin, link)
      } else {
        delete current.dependencies[name]
        current.dsh.profile.bundles.pop()
        rmSync(link)
      }
      save()
    })
    const opts = { home, profile, run, running: () => false, source: "export function apply() {}" }
    return { opts, run, current, plugin, name, save, file }
  }
  it("waits for full quit, links once, refreshes code in place and preserves other bundles on removal", async () => {
    const { opts, run, current, plugin, name } = fixture()
    expect(await reconcileHarness({ ...opts, running: () => true })).toBe("waiting")
    expect(run).not.toHaveBeenCalled()
    expect(await reconcileHarness(opts)).toBe("installed")
    expect(run.mock.calls[0]?.[0]).toEqual(["plugin","--profile","desktop","add","--offline","--ignore-scripts",plugin])
    expect(current.dsh.profile.bundles).toEqual(["other",name])
    expect(await reconcileHarness({ ...opts, source: "updated", running: () => true })).toBe("ready")
    expect(readFileSync(join(plugin,"index.js"),"utf8")).toContain("updated")
    expect(run).toHaveBeenCalledTimes(1)
    expect(await reconcileHarness(opts, "remove")).toBe("removed")
    expect(current.dsh.profile.bundles).toEqual(["other"])
    expect(current.dependencies).toEqual({ other: "1" })
    expect(await reconcileHarness(opts)).toBe("disabled")
  })
  it("does not claim a different installation, a disabled bundle or a corrupt profile", async () => {
    const { opts, run, current, name, save, file, plugin } = fixture()
    current.dependencies[name] = "link:/another/plugin"
    save()
    expect(await reconcileHarness(opts)).toBe("conflict")
    expect(await reconcileHarness(opts,"remove")).toBe("conflict")
    expect(existsSync(plugin)).toBe(false)
    writeFileSync(file,"{")
    await expect(reconcileHarness(opts)).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
  it("does not claim successful installation without a verified link", async () => {
    const { opts, run } = fixture()
    run.mockResolvedValueOnce(undefined)
    await expect(reconcileHarness(opts)).rejects.toThrow()
    expect(await reconcileHarness(opts)).toBe("installed")
  })
})
