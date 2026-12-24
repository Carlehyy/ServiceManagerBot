import { createHash } from "node:crypto"
import { crc32, inflateRawSync } from "node:zlib"
import { z } from "zod"

import { common, skill, names, httpManifest, PluginError, strictJson } from "./http-contract.js"
export { PluginError }
const tools = { service: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), tools: names.min(1) }
const legacy = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...common, kind: z.literal("skill"), skill }),
    z.strictObject({ ...common, kind: z.literal("mcp"), ...tools }),
    z.strictObject({ ...common, kind: z.literal("mcp-skill"), ...tools, skill }),
  ])
  .refine(
    (m) =>
      m.kind === "mcp" ||
      (m.kind === "skill"
        ? !m.skill.requires.length
        : m.skill.requires.length > 0 && m.skill.requires.every((key) => m.tools.includes(key))),
  )
export const manifest = z.union([legacy, httpManifest])
export type Manifest = z.infer<typeof manifest>
export const builtin = {
  id: "xiaoluban",
  name: "小鲁班",
  description: "使用本人的小鲁班连接发送 WeLink 消息",
  version: "1.0.0",
  kind: "builtin",
  tools: ["send_welink_message"],
} as const

function invalid(): never {
  throw new PluginError("请上传符合 v1 或 v2 规范的 ZIP，仅包含 plugin.json 和按需提供的 SKILL.md")
}

// A flat, bounded ZIP subset. Inspect both headers before inflating any entry.
// Directory shortcuts and duplicate names must not be silently normalized away.
function files(zip: Buffer) {
  const end = zip.length - 22
  if (
    end < 0 ||
    zip.length > 262144 ||
    zip.readUInt32LE(end) !== 0x06054b50 ||
    zip.readUInt32LE(end + 4) ||
    zip.readUInt16LE(end + 20)
  )
    invalid()
  const count = zip.readUInt16LE(end + 10)
  const start = zip.readUInt32LE(end + 16)
  if (!count || count > 2 || zip.readUInt16LE(end + 8) !== count || start + zip.readUInt32LE(end + 12) !== end)
    invalid()
  let cursor = start,
    remaining = 65536
  const rows = new Map<string, string>()
  const spans: [number, number][] = []
  const decode = new TextDecoder("utf-8", { fatal: true })
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(cursor) !== 0x02014b50) invalid()
    const flags = zip.readUInt16LE(cursor + 8)
    const method = zip.readUInt16LE(cursor + 10)
    const crc = zip.readUInt32LE(cursor + 16)
    const packed = zip.readUInt32LE(cursor + 20),
      size = zip.readUInt32LE(cursor + 24)
    const len = zip.readUInt16LE(cursor + 28)
    const type = zip.readUInt16LE(cursor + 40) & 0xf000
    const offset = zip.readUInt32LE(cursor + 42)
    const raw = zip.subarray(cursor + 46, cursor + 46 + len)
    const name = raw.toString("latin1")
    if (
      !["plugin.json", "SKILL.md"].includes(name) ||
      rows.has(name) ||
      flags & ~0x080e ||
      ![0, 8].includes(method) ||
      (type && type !== 0x8000) ||
      zip.readUInt16LE(cursor + 34) ||
      size > remaining ||
      !size ||
      zip.readUInt32LE(offset) !== 0x04034b50 ||
      zip.readUInt16LE(offset + 6) !== flags ||
      zip.readUInt16LE(offset + 8) !== method ||
      zip.readUInt16LE(offset + 26) !== len ||
      !zip.subarray(offset + 30, offset + 30 + len).equals(raw)
    )
      invalid()
    const data = offset + 30 + len + zip.readUInt16LE(offset + 28)
    let last = data + packed
    let info = offset + 14
    if (flags & 8) {
      info = last + (zip.readUInt32LE(last) === 0x08074b50 ? 4 : 0)
      last = info + 12
    }
    if (last > start || !zip.subarray(info, info + 12).equals(zip.subarray(cursor + 16, cursor + 28))) invalid()
    spans.push([offset, last])
    const bytes = zip.subarray(data, data + packed)
    const plain = method === 8 ? inflateRawSync(bytes, { maxOutputLength: size }) : bytes
    if (plain.length !== size || crc32(plain) !== crc) invalid()
    rows.set(name, decode.decode(plain))
    remaining -= size
    cursor += 46 + len + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32)
  }
  let next = 0
  for (const [begin, last] of spans.sort((a, b) => a[0] - b[0])) {
    if (begin !== next) invalid()
    next = last
  }
  if (next !== start || cursor !== end) invalid()
  return rows
}

export function inspectArchive(base64: string) {
  try {
    const bytes = Buffer.from(base64, "base64")
    if (bytes.toString("base64") !== base64) invalid()
    if (bytes.length > 262144) throw new PluginError("插件包过大", 413)
    const entries = files(bytes)
    const raw = strictJson(entries.get("plugin.json") ?? "null")
    const result = (raw?.schemaVersion === 2 ? httpManifest : legacy).safeParse(raw)
    if (!result.success) {
      const path = result.error.issues[0]?.path.join(".") || "plugin.json"
      throw new PluginError("插件清单无效，请核对 " + path, 400, path, "manifest_invalid")
    }
    const instructions = entries.get("SKILL.md")?.trim()
    if (
      !("skill" in result.data)
        ? entries.has("SKILL.md")
        : !instructions || instructions.length > 4096 || instructions.includes("\0")
    )
      throw new PluginError("请检查 SKILL.md，技能正文应为 1 到 4096 个字符，纯工具包无需此文件")
    return { manifest: result.data, instructions, digest: createHash("sha256").update(bytes).digest("hex") }
  } catch (error) {
    if (error instanceof PluginError) throw error
    invalid()
  }
}
