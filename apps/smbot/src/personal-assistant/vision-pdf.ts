// One untrusted PDF per short-lived renderer. No credentials, file paths or network URLs.
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs"
import type { RenderParameters } from "pdfjs-dist/types/src/display/api.js"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"))
type Canvas = { width: number; height: number; toBuffer(format: "image/jpeg", quality: number): Buffer }
type Factory = { create(w: number, h: number): { canvas: Canvas; context: RenderParameters["canvasContext"] } }

process.once("message", async ({ data, pages }: { data: Uint8Array; pages: number[] }) => {
  try {
    const task = getDocument({
      data: new Uint8Array(data), stopAtErrors: true, maxImageSize: 32_000_000,
      canvasMaxAreaInBytes: 128_000_000, useSystemFonts: true,
      cMapUrl: join(root, "cmaps") + "/", cMapPacked: true,
      standardFontDataUrl: join(root, "standard_fonts") + "/", wasmUrl: join(root, "wasm") + "/",
    })
    task.onPassword = () => process.exit(1)
    const doc = await task.promise
    if (doc.numPages > 120 || pages.some(n => n < 1 || n > doc.numPages)) throw Error()
    for (const number of pages) {
      const page = await doc.getPage(number)
      const view = page.getViewport({ scale: 1 })
      const scale = 1920 / Math.max(view.width, view.height)
      if (!Number.isFinite(scale) || scale <= 0) throw Error()
      const viewport = page.getViewport({ scale })
      const { canvas, context } = (doc.canvasFactory as Factory).create(Math.ceil(viewport.width), Math.ceil(viewport.height))
      await page.render({ canvas: null, canvasContext: context, viewport }).promise
      const bytes = canvas.toBuffer("image/jpeg", 90)
      if (!bytes.length || bytes.length > 3 * 1024 * 1024) throw Error()
      // Disconnecting before the IPC write drains can drop larger scanned pages.
      await new Promise<void>((resolve, reject) => {
        process.send!({ page: number, bytes }, (error: Error | null) => error ? reject(error) : resolve())
      })
      page.cleanup()
    }
    await task.destroy()
    process.disconnect?.()
  } catch { process.exit(1) }
})
