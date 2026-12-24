import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { zipSync } from "fflate"
import { z } from "zod"
import { inspectArchive, PluginError } from "../apps/smbot/src/integrations/plugins/archive.js"
import { httpManifest, valuesFor, type Field } from "../apps/smbot/src/integrations/plugins/http-contract.js"
import { buildRequest } from "../apps/smbot/src/integrations/plugins/http-client.js"
import { policySchema } from "../apps/smbot/src/integrations/plugins/http-targets.js"

function sample(f: Field) {
  if (f.default !== undefined) return f.default
  switch (f.type) {
    case "integer":
    case "number":
      return Math.max(f.min ?? -Infinity, Math.min(1, f.max ?? Infinity))
    case "boolean":
      return false
    case "select":
      return f.options![0]
    case "multiSelect":
      return f.options!.slice(0, 1)
    default:
      return f.format === "email"
        ? "demo@example.invalid"
        : f.format === "date"
          ? "2026-01-01"
          : "demo".padEnd(f.minLength ?? 1, "x").slice(0, f.maxLength)
  }
}
function main() {
  const [, , action, src, dest] = process.argv
  if (action === "schema") {
    for (const [name, schema] of [
      ["plugin", httpManifest],
      ["targets", policySchema],
    ] as const)
      writeFileSync(
        "examples/personal-plugins/" + name + ".schema.json",
        JSON.stringify(z.toJSONSchema(schema, { io: "input", reused: "ref" }), null, 2) + "\n",
      )
    return
  }
  if (!src || !["validate", "pack", "preview"].includes(action ?? ""))
    throw new PluginError("请指定插件目录或 ZIP 文件")
  const zip = () => {
    const stat = lstatSync(src)
    if (stat.isFile() && stat.size <= 262144) return readFileSync(src)
    if (!stat.isDirectory()) throw new PluginError("目录或文件无效")
    const files: Record<string, Buffer> = {}
    for (const n of readdirSync(src).sort()) {
      const file = join(src, n),
        entry = lstatSync(file)
      if (!["plugin.json", "SKILL.md"].includes(n) || !entry.isFile() || entry.size > 65536)
        throw new PluginError("源目录仅允许清单和可选技能文件")
      files[n] = readFileSync(file)
    }
    return Buffer.from(zipSync(files, { mtime: new Date(2000, 0, 1), level: 6 }))
  }
  const bytes = zip(),
    { manifest: m, digest } = inspectArchive(bytes.toString("base64"))
  if (action === "pack") {
    if (!dest?.endsWith(".zip")) throw new PluginError("请指定输出 ZIP")
    writeFileSync(dest, bytes)
  }
  if (action === "preview" && "target" in m) {
    const synthetic = (fields: Field[]) =>
      Object.fromEntries(fields.filter((f) => f.type !== "secret").map((f) => [f.key, sample(f)]))
    const values = valuesFor(m.fields, synthetic(m.fields), true)
    for (const tool of m.tools)
      console.log(tool.name, JSON.stringify(buildRequest(tool, values, synthetic(tool.inputs))))
  }
  console.log(m.id, m.version, digest)
}
try {
  main()
} catch (e) {
  console.error(e instanceof PluginError ? e.code + " " + e.message : "校验失败，请检查路径或文件格式")
  process.exitCode = 1
}
