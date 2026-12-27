import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { temporaryHome } from "./background.js"
import os from "node:os"
import path from "node:path"
import { deserialize } from "node:v8"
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
function unpack(home?: string) {
  if (modules) return modules
  // Only deserialize the constant embedded by the build, never a local cache or RPC input.
  const files: Record<string, Buffer> = deserialize(gunzipSync(Buffer.from(SMBOT_MAC_ADAPTERS, "base64")))
  const dir = temporaryHome("mac-acp", home)
  const cleanup = () => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort at shutdown */ }
  }
  try {
    for (const [name, data] of Object.entries(files)) {
      if (!name.startsWith("node_modules/") || name.split("/").includes("..") || !Buffer.isBuffer(data))
        throw Error("Invalid adapter entry")
      const file = path.join(dir, name)
      mkdirSync(path.dirname(file), { mode: 0o700, recursive: true })
      writeFileSync(file, data, { mode: 0o600, flag: "wx" })
    }
    process.once("exit", cleanup)
    modules = path.join(dir, "node_modules")
    return modules
  } catch (error) {
    cleanup()
    throw error
  }
}

export function macDesktop(shim: () => string, home?: string): MacDesktop {
  return {
    applications: ["/Applications", path.join(os.homedir(), "Applications")],
    shim,
    adapters: typeof SMBOT_MAC_ADAPTERS === "string" ? () => unpack(home) : undefined,
  }
}
