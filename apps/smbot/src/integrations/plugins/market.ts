import { z } from "zod"
import { AccountStorage } from "../../config/account-storage.js"
import { manifest, PluginError } from "./archive.js"
import { customPackage, octopPackage, unavailable } from "./download.js"
import { common } from "./http-contract.js"
import { marketId, releases } from "./octop.js"

// Only the executable declaration travels between versions. Configuration,
// credentials, checks and grants always belong to one active installation.
export const snapshot = z.strictObject({
  manifest,
  archive: z.string().min(1).max(349528).optional(),
  instructions: z.string().min(1).max(4096).optional(),
  digest: z.string().length(64).optional(), // legacy v1 installations have no digest
})
export type Snapshot = z.infer<typeof snapshot>
const published = snapshot.extend({ digest: z.string().length(64) })
const catalog = z.strictObject({
  revision: z.int().nonnegative(),
  hidden: z.array(common.id),
  packages: z.array(published),
})
type Catalog = z.infer<typeof catalog>

export function compareVersions(a: string, b: string) {
  const parts = b.split(".")
  for (const [i, part] of a.split(".").entries()) {
    const delta = BigInt(part) - BigInt(parts[i]!)
    if (delta) return delta > 0 ? 1 : -1
  }
  return 0
}

function versions(doc: Catalog, id: string) {
  return doc.packages
    .filter((p) => p.manifest.id === id)
    .sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))
}

function entries(doc: Catalog) {
  const defaults = releases.map(({ manifest, digest }) => ({ ...manifest, digest, versions: [manifest.version] }))
  const groups = new Map<string, Catalog["packages"]>()
  for (const pkg of doc.packages) {
    const group = groups.get(pkg.manifest.id) ?? []
    group.push(pkg)
    groups.set(pkg.manifest.id, group)
  }
  const uploaded = Array.from(groups, ([id, history]) => {
    history.sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))
    const { manifest: m, digest } = history[0]!
    return {
      id,
      name: m.name,
      description: m.description,
      kind: m.kind,
      version: m.version,
      digest,
      group: m.group ?? (m.kind === "skill" ? ("skill" as const) : ("business" as const)),
      versions: history.map((p) => p.manifest.version),
      tools: m.kind === "skill" ? [] : m.tools.map((t) => (typeof t === "string" ? t : t.name)),
    }
  })
  return [...uploaded, ...defaults]
}

export class PluginMarketStore {
  // One shared document in its own key directory. Slot 1 is constant and is
  // never derived from an account, even when administrators change.
  private readonly storage: AccountStorage
  constructor(directory: string) {
    this.storage = new AccountStorage(directory + "-market", "plugin-market")
  }
  private read() {
    const data = this.storage.read(1)
    if (data === undefined) return { revision: 0, hidden: [], packages: [] } as Catalog
    const parsed = catalog.safeParse(data)
    if (!parsed.success) throw new PluginError("市场目录不可用，请检查备份", 503)
    return parsed.data
  }
  private save(doc: Catalog, revision: number) {
    if (doc.revision !== revision) throw new PluginError("市场已更新，请刷新后重试", 409)
    doc.revision++
    if (Buffer.byteLength(JSON.stringify(doc)) > 2 * 1024 * 1024) throw new PluginError("市场存储空间不足", 413)
    this.storage.write(1, catalog.parse(doc))
  }
  list() {
    const doc = this.read()
    return entries(doc).filter((e) => !doc.hidden.includes(e.id))
  }
  management() {
    const doc = this.read()
    return { revision: doc.revision, entries: entries(doc).map((e) => ({ ...e, listed: !doc.hidden.includes(e.id) })) }
  }
  publish(revision: number, release: z.infer<typeof published>) {
    const doc = this.read()
    const { id, version } = release.manifest
    if (marketId.safeParse(id).success) throw new PluginError("该标识由 Octop 适配工具使用")
    const current = versions(doc, id)[0]
    if (current && compareVersions(version, current.manifest.version) <= 0)
      throw new PluginError("请使用高于 " + current.manifest.version + " 的新版本号", 409)
    doc.packages.push(published.parse(release))
    doc.hidden = doc.hidden.filter((key) => key !== id)
    this.save(doc, revision)
  }
  setListed(revision: number, id: string, listed: boolean) {
    const doc = this.read()
    if (!entries(doc).some((e) => e.id === id)) throw new PluginError("未找到市场插件", 404)
    doc.hidden = doc.hidden.filter((key) => key !== id)
    if (!listed) doc.hidden.push(id)
    this.save(doc, revision)
  }
  download(id: string, version: string, audience: "member" | "admin") {
    const doc = this.read()
    if (audience === "member" && doc.hidden.includes(id)) return unavailable()
    if (marketId.safeParse(id).success) return octopPackage(id, version)
    const pkg = doc.packages.find((p) => p.manifest.id === id && p.manifest.version === version)
    if (!pkg) return unavailable()
    return customPackage(pkg)
  }
  history(id: string) {
    const doc = this.read()
    return doc.hidden.includes(id) ? [] : versions(doc, id)
  }
  current(id: string) {
    const doc = this.read()
    if (doc.hidden.includes(id)) return
    return releases.find((r) => r.manifest.id === id) ?? versions(doc, id)[0]
  }
}
