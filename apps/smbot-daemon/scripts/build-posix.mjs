import { zcodeWindow } from "./zcode-window.mjs"
import { packMacAdapters } from "./mac-adapters.mjs"
import { build } from "esbuild"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"

// Ship the upstream standalone ESM and its license. On Mac it runs against
// Desktop's own CLI, so installing the Daemon needs no global npm packages.
const adapter = "node_modules/@agentclientprotocol/codex-acp/"
const license = readFileSync(adapter + "LICENSE", "utf8")
  .split("\n")
  .map((line) => "// " + line)
  .join("\n")
const source = readFileSync(adapter + "dist/index.js", "utf8")
const data = gzipSync(source + "\n// @agentclientprotocol/codex-acp\n" + license).toString("base64")
async function helper(name, format) {
  const result = await build({
    entryPoints: ["apps/smbot-daemon/src/live/" + name + ".ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format,
    define: { SMBOT_WINDOW: JSON.stringify(zcodeWindow.toString()) },
    write: false,
  })
  return JSON.stringify(result.outputFiles[0].text)
}
await build({
  entryPoints: ["apps/smbot-daemon/src/main.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  external: ["bufferutil", "utf-8-validate"],
  define: {
    SMBOT_ZCODE_WINDOW: await helper("zcode", "cjs"),
    SMBOT_DSH_PLUGIN: await helper("deepseek", "esm"),
    SMBOT_PACKAGED_CODEX_ACP: JSON.stringify(data),
    SMBOT_MAC_ADAPTERS: JSON.stringify(packMacAdapters()),
  },
  outfile: "apps/smbot-daemon/release/smbot-daemon.cjs",
})

const dir = "apps/smbot-daemon/release/"
const version = /DAEMON_VERSION\s*=\s*"([^"]+)"/.exec(readFileSync("apps/smbot-daemon/src/version.ts", "utf8"))?.[1]
if (!version) throw Error("Missing Daemon version")
const bytes = readFileSync(dir + "smbot-daemon.cjs")
writeFileSync(dir + "release-posix.json", JSON.stringify({
  version, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
}))
