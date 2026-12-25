import { build } from "esbuild"
import { readFileSync } from "node:fs"
import { gzipSync } from "node:zlib"

// Ship the upstream standalone ESM and its license. On Mac it runs against
// Desktop's own CLI, so installing the Daemon needs no global npm packages.
const adapter = "node_modules/@agentclientprotocol/codex-acp/"
const license = readFileSync(adapter + "LICENSE", "utf8").split("\n").map(line => "// " + line).join("\n")
const source = readFileSync(adapter + "dist/index.js", "utf8")
const data = gzipSync(source + "\n// @agentclientprotocol/codex-acp\n" + license).toString("base64")
await build({
  entryPoints: ["apps/smbot-daemon/src/main.ts"],
  bundle: true, platform: "node", target: "node22", format: "cjs",
  external: ["bufferutil", "utf-8-validate"],
  define: { SMBOT_PACKAGED_CODEX_ACP: JSON.stringify(data) },
  outfile: "apps/smbot-daemon/release/smbot-daemon.cjs",
})
