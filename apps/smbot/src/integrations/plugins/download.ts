import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { strToU8, zipSync } from "fflate"
import { inspectArchive, PluginError } from "./archive.js"
import type { Snapshot } from "./market.js"
import { releases } from "./octop.js"

export function unavailable(): never {
  throw new PluginError("该版本不可下载，请刷新后重试", 404)
}

function verified(bytes: Buffer, digest: string | undefined) {
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new PluginError("插件包校验失败，请联系管理员", 503)
  return bytes
}

// Paths come exclusively from the pinned catalog, never from request parameters.
export function octopPackage(id: string, version: string) {
  const release = releases.find((r) => r.manifest.id === id && r.manifest.version === version)
  if (!release) return unavailable()
  const m = release.manifest
  const file = new URL(`./octop-packages/${m.id}-${m.version}.zip`, import.meta.url)
  return verified(readFileSync(file), release.digest)
}

export function customPackage({ manifest, instructions, archive, digest }: Snapshot) {
  if (archive !== undefined) return verified(Buffer.from(archive, "base64"), digest)
  // Older installations only kept the validated declaration. Never serialize
  // the installation itself: it can also hold credentials, grants and history.
  const files: Record<string, Uint8Array> = { "plugin.json": strToU8(JSON.stringify(manifest)) }
  if (instructions !== undefined) files["SKILL.md"] = strToU8(instructions)
  const bytes = Buffer.from(zipSync(files, { mtime: new Date(2000, 0, 1) }))
  inspectArchive(bytes.toString("base64"))
  return bytes
}
