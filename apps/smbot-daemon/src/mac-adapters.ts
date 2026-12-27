import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"

declare const SMBOT_MAC_ADAPTERS: string

export interface MacDesktop {
  applications: string[]
  shim: () => string
  adapters?: () => string
}

let modules: string | undefined

// Only extract the bundled code on first use. Never reuse files left by
// another process or install dependencies into the user's project.
function unpack() {
  if (modules) return modules
  const files: Record<string, string> = JSON.parse(gunzipSync(Buffer.from(SMBOT_MAC_ADAPTERS, "base64")).toString())
  const dir = mkdtempSync(path.join(os.tmpdir(), "smbot-mac-acp-"))
  const cleanup = () => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort at shutdown */ }
  }
  try {
    for (const [name, data] of Object.entries(files)) {
      if (!name.startsWith("node_modules/") || name.split("/").includes("..")) throw Error("Invalid adapter path")
      const file = path.join(dir, name)
      mkdirSync(path.dirname(file), { mode: 0o700, recursive: true })
      writeFileSync(file, data, { encoding: "base64", mode: 0o600, flag: "wx" })
    }
    process.once("exit", cleanup)
    modules = path.join(dir, "node_modules")
    return modules
  } catch (error) {
    cleanup()
    throw error
  }
}

export function macDesktop(shim: () => string): MacDesktop {
  return {
    applications: ["/Applications", path.join(os.homedir(), "Applications")],
    shim,
    adapters: typeof SMBOT_MAC_ADAPTERS === "string" ? unpack : undefined,
  }
}
