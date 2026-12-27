import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { serialize } from "node:v8"
import { gzipSync } from "node:zlib"

// Keep each adapter's own SDK and relative imports. Build both native keyring
// variants even when the release is built on Linux. Never run postinstall.
export function packMacAdapters() {
  const source = fileURLToPath(new URL("../mac-adapters/", import.meta.url))
  const cwd = mkdtempSync(join(tmpdir(), "smbot-adapters-"))
  const files = {}
  function collect(dir) {
    for (const entry of readdirSync(join(cwd, dir), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || /\.(map|[cm]?ts)$/.test(entry.name)) continue
      const name = dir + "/" + entry.name
      if (entry.isDirectory()) collect(name)
      else if (entry.isFile()) files[name] = readFileSync(join(cwd, name))
    }
  }
  try {
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(source, name), join(cwd, name))
    for (const cpu of ["arm64", "x64"]) {
      const args = ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--os=darwin", "--cpu=" + cpu]
      const npm = process.env.npm_execpath
      execFileSync(npm ? process.execPath : "npm", npm ? [npm, ...args] : args, { cwd, stdio: "inherit" })
      const native = "node_modules/@napi-rs/keyring-darwin-" + cpu
      collect(cpu === "arm64" ? "node_modules" : native)
      if (!files[native + "/keyring.darwin-" + cpu + ".node"]) throw Error("Missing " + native)
    }
    for (const entry of ["zcode-acp-server/dist/cli.js", "@openma/deepseek-harness-acp/dist/bin.js"])
      if (!files["node_modules/" + entry]) throw Error("Missing " + entry)
    // Keep binary modules as bytes. Only the outer build constant needs
    // base64, so launch never materializes a second copy as JSON strings.
    return gzipSync(serialize(files)).toString("base64")
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
