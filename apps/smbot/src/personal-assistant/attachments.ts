import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import sharp from "sharp"
import { unzipSync } from "fflate"
import { z } from "zod"
import { AccountCipher } from "../config/account-storage.js"
import { TurnError } from "./registry.js"

const MiB = 1024 * 1024
export const mediaName = z.string().trim().max(120).regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_ .()（）-]*\.(png|jpe?g|webp|pdf|docx|xlsx|pptx)$/iu)
export const mediaEntry = z.strictObject({
  id: z.uuid(), name: mediaName, size: z.int().positive().max(8 * MiB),
})
export type Media = z.infer<typeof mediaEntry>
const part = z.strictObject({ id: z.uuid(), index: z.int().nonnegative(), data: z.string() })
const office = new Map([["docx", "word/document.xml"], ["xlsx", "xl/workbook.xml"], ["pptx", "ppt/presentation.xml"]])
export const isImage = (name: string) => /\.(png|jpe?g|webp)$/i.test(name)

export async function decodeMedia(name: string, encoded: string) {
  const data = Buffer.from(encoded, "base64")
  if (!mediaName.safeParse(name).success || !data.length || data.length > 8 * MiB || data.toString("base64") !== encoded)
    throw new TurnError("附件为空、超出 8 MiB 或格式不支持")
  const ext = name.split(".").at(-1)!.toLowerCase()
  try {
    if (isImage(name)) {
      const image = sharp(data, { limitInputPixels: 32_000_000, failOn: "error" })
      const info = await image.metadata()
      if (info.format !== (ext === "jpg" ? "jpeg" : ext) || (info.pages ?? 1) !== 1) throw Error()
      await image.resize(1, 1).toBuffer()
    } else if (ext === "pdf") {
      if (data.subarray(0, 5).toString() !== "%PDF-" || !data.subarray(-2048).includes("%%EOF")) throw Error()
    } else {
      // Inspect the OOXML directory without inflating untrusted contents.
      const paths = new Set<string>()
      let expanded = 0
      unzipSync(data, { filter: entry => {
        expanded += entry.originalSize
        if (expanded > 64 * MiB || paths.size >= 4096 || paths.has(entry.name) ||
          /(?:^|\/)\.\.(?:\/|$)|^\/|\\|vbaProject\.bin$|(?:^|\/)externalLinks\//i.test(entry.name)) throw Error()
        paths.add(entry.name)
        return false
      } })
      if (!paths.has("[Content_Types].xml") || !paths.has(office.get(ext)!)) throw Error()
    }
  } catch { throw new TurnError("文件不可读、格式与扩展名不符或内容超限，请重新导出后上传") }
  return data
}

// One random immutable directory per file. Every encrypted chunk authenticates its owner,
// file and position. Only workspace references can resolve a file.
export class AttachmentStore {
  private readonly root: string
  private readonly cipher: AccountCipher
  constructor(directory: string, private readonly member: number) {
    this.root = join(directory, "attachments")
    this.cipher = new AccountCipher(this.root, "assistant-attachment")
  }

  put(name: string, data: Buffer): Media {
    const item = mediaEntry.parse({ id: randomUUID(), name, size: data.length })
    const dir = join(this.root, item.id)
    try {
      for (let index = 0; index * MiB < data.length; index++) {
        const chunk = data.subarray(index * MiB, (index + 1) * MiB)
        const sealed = this.cipher.seal(this.member, { id: item.id, index, data: chunk.toString("base64") }, true)
        if (!index) mkdirSync(dir, { mode: 0o700 })
        writeFileSync(join(dir, index + ".enc"), sealed, { flag: "wx", mode: 0o600, flush: true })
      }
      return item
    } catch (error) { this.remove(item); throw error }
  }

  get(item: Media) {
    const { id, size } = mediaEntry.parse(item)
    const chunks: Buffer[] = []
    for (let index = 0; index * MiB < size; index++) {
      const bytes = readFileSync(join(this.root, id, index + ".enc"), "utf8")
      const chunk = part.parse(this.cipher.open(this.member, bytes))
      if (chunk.id !== id || chunk.index !== index) throw Error("invalid_attachment")
      chunks.push(Buffer.from(chunk.data, "base64"))
    }
    const data = Buffer.concat(chunks)
    if (data.length !== size) throw Error("invalid_attachment")
    return data
  }

  remove(item: Media) {
    rmSync(join(this.root, z.uuid().parse(item.id)), { recursive: true, force: true })
  }
}

export function thumbnail(data: Buffer) {
  return sharp(data, { limitInputPixels: 32_000_000 }).rotate().resize({ width: 440, height: 300, fit: "inside", withoutEnlargement: true }).webp().toBuffer()
}
