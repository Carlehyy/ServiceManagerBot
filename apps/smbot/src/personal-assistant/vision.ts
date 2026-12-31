import { fork } from "node:child_process"
import { resolve } from "node:path"
import sharp from "sharp"
import { previewFormat } from "../admin/employee-preview.js"
import { isImage, type AttachmentStore, type Media } from "./attachments.js"
import { TurnError } from "./registry.js"
import { MAX_VISUALS, type VisualSource } from "./context.js"

export type Visual = { label: string; data: string }
export type Selected = Media & { visual?: boolean; pages?: { page: number; text: string; visual?: boolean }[] }

export function visualSources(items: Selected[]): VisualSource[] {
  const sources: VisualSource[] = []
  for (const item of items) {
    if (item.visual) {
      if (!isImage(item.name)) throw new TurnError("请为文档选择有效页码")
      sources.push({ id: item.id })
    }
    for (const p of item.pages ?? []) if (p.visual) sources.push({ id: item.id, page: p.page })
  }
  if (sources.length > MAX_VISUALS) throw new TurnError("每轮最多读取 8 张图片或扫描页，请减少页数")
  return sources
}

// Bounds apply to the renderer, separately from the assistant worker's text-only IPC.
function render(data: Buffer, pages: number[], signal: AbortSignal, accept: (page: number, data: Buffer) => void) {
  signal.throwIfAborted()
  const source = import.meta.url.endsWith(".ts")
  const { SystemRoot, WINDIR, TEMP, TMP, TMPDIR } = process.env
  const child = fork(new URL(source ? "./vision-pdf.ts" : "./vision-pdf.js", import.meta.url), [], {
    env: { SystemRoot, WINDIR, TEMP, TMP, TMPDIR },
    stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
    execArgv: ["--max-old-space-size=256", ...(source ? ["--import", "tsx"] : [
      "--permission", "--allow-addons", "--allow-fs-read=" + resolve("node_modules"),
      "--allow-fs-read=" + resolve("package.json"),
    ])],
  })
  return new Promise<void>((done, fail) => {
    let count = 0, settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", cancel)
      clearTimeout(timer)
      if (child.exitCode === null) child.kill("SIGKILL")
      if (error) fail(error)
      else done()
    }
    const cancel = () => finish(Error("cancelled"))
    const timer = setTimeout(cancel, 25000)
    signal.addEventListener("abort", cancel, { once: true })
    child.once("error", finish)
    child.once("close", code => finish(code === 0 && count === pages.length ? undefined : Error("render")))
    child.on("message", ({ page, bytes }: { page: number; bytes: Buffer }) => {
      if (settled) return
      try {
        if (page !== pages[count++] || !Buffer.isBuffer(bytes)) throw Error()
        accept(page, bytes)
      } catch (error) { finish(error) }
    })
    child.send({ data, pages })
  })
}

export async function prepareVisuals(items: Selected[], storage: AttachmentStore,
  convertAttachment: (item: Media, data: Buffer, ext: string) => Promise<Buffer>,
  signal: AbortSignal, progress: (label: string) => void) {
  const visuals: Visual[] = []
  const total = visualSources(items).length
  let size = 0
  for (const item of items) {
    const pages = item.pages?.filter(p => p.visual).map(p => p.page) ?? []
    if (!pages.length && !item.visual) continue
    const update = () => progress("正在处理图像 " + (visuals.length + 1) + "/" + total)
    const add = (page: number | undefined, bytes: Buffer) => {
      size += bytes.length
      if (size > 8 * 1024 * 1024) throw new TurnError("图像总量超过 8 MiB，请分批发送。")
      visuals.push({ label: item.name + (page ? " 第 " + page + " 页" : ""), data: bytes.toString("base64") })
      if (page !== undefined && page !== pages.at(-1)) update()
    }
    try {
      signal.throwIfAborted()
      update()
      const data = storage.get({ id: item.id, name: item.name, size: item.size })
      if (item.visual) {
        add(undefined, await sharp(data, { limitInputPixels: 32_000_000, failOn: "error" }).rotate()
          .resize({ width: 1920, height: 1920, fit: "inside", withoutEnlargement: true })
          .flatten({ background: "white" }).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer())
      } else {
        const { convert } = previewFormat(item.name)
        const pdf = convert ? await convertAttachment(item, data, convert) : data
        await render(pdf, pages, signal, add)
      }
    } catch (error) {
      if (error instanceof TurnError) throw error
      throw new TurnError("无法读取所选图像，请核对页码或重新导出文件后重试。")
    }
  }
  return visuals
}

// Pi serializes opaque slots for each protocol. Resolve only typed image parts,
// never user text, history, tool results, or a separate summarization request.
export function fillImages(body: { messages?: unknown; input?: unknown }, visuals: Visual[]) {
  const messages = body.messages ?? body.input
  let count = 0
  if (!Array.isArray(messages)) throw new TurnError("当前接口无法发送图片。")
  for (const message of messages) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!["image_url", "input_image", "image"].includes(part.type)) continue
      const data = visuals[count]?.data
      const slot = "visual-" + count++
      const prefix = "data:image/jpeg;base64,"
      if (!data) break
      if (part.type === "image" && part.source?.data === slot) part.source.data = data
      else if (part.type === "input_image" && part.image_url === prefix + slot) part.image_url = prefix + data
      else if (part.type === "image_url" && part.image_url?.url === prefix + slot) part.image_url.url = prefix + data
      else throw new TurnError("图像输入格式不匹配，请检查模型接口。")
    }
  }
  if (count !== visuals.length) throw new TurnError("未能发送全部图像，请检查模型是否支持图片输入。")
}
