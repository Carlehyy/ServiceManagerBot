import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import { PDFDocument } from "pdf-lib"
import { AttachmentStore } from "../src/personal-assistant/attachments.js"
import { expect, it } from "vitest"
import { unchangedSelections } from "../src/model-config/selection.js"
import type { Document } from "../src/model-config/contract.js"
import { supportsImages } from "../src/model-config/parameters.js"
import { fillImages, prepareVisuals } from "../src/personal-assistant/vision.js"
import { runWorker } from "../src/personal-assistant/process.js"
import { respond, choices } from "../src/personal-assistant/agent.js"

const frames = [{ label: "p.jpg", data: "QUJD" }]
it.each(["openai-completions", "openai-responses", "anthropic-messages"] as const)(
  "sends native image blocks via %s without substituting user-written slot names", async api => {
    let data = ""
    await expect(runWorker({ api, model: "offline", reasoning: "auto", window: 8192, output: 1024, tools: [],
      system: "test", data: "{}", text: "visual-0", visualLabels: ["p.jpg"] }, AbortSignal.timeout(8000), async rpc => {
        if (rpc.kind !== "model") throw Error("unexpected tool")
        const body = JSON.parse(rpc.body)
        fillImages(body, frames)
        data = JSON.stringify(body)
        throw Error("checked")
      })).rejects.toThrow("checked")
    expect(data).toContain('"text":"visual-0"')
    expect(data).toContain(api === "anthropic-messages" ? '"data":"QUJD"' : 'data:image/jpeg;base64,QUJD')
    expect(data).not.toContain("base64,visual-")
  }, 12000)

it("honors explicit opt-outs and fails closed when a protocol drops an image", () => {
  for (const name of ["glm-5.3-flash", "GLM-5.4", "MiniMax-M4"]) {
    expect(supportsImages({ name })).toBe(true)
    expect(supportsImages({ name, images: false })).toBe(false)
  }
  expect(supportsImages({ name: "text" })).toBe(false)
  expect(() => fillImages({ messages: [{ role: "user", content: "visual-0" }] }, frames)).toThrow(/全部图像/)
})

it("requires renewed selection when an implicit visual model is explicitly disabled", () => {
  const provider: Document["providers"][number] = {
    name: "test", id: "test", kind: "chat", protocol: "openai", apiKey: "", engineId: "",
    enabled: true, endpoint: "https://offline.invalid/v1", models: [{ slot: "chat", name: "glm-5.4", preferred: true }],
  }
  const before: Document = { version: 1, revision: 3, providers: [provider] }
  const after = (images: boolean) => [{ ...provider, models: [{ ...provider.models[0]!, images }] }]
  expect(unchangedSelections(before, after(false))).toEqual({})
  expect(unchangedSelections(before, after(true))).toEqual({ "test/0": 3 })
})

it.each(["rate limit", "disconnect"])("blocks text-only fallback and retains images on a capable switch after %s", async reason => {
  const [model, fallback] = choices({ version: 1, revision: 1, providers: [{
    name: "test", id: "test", kind: "chat", protocol: "openai", apiKey: "", engineId: "",
    enabled: true, endpoint: "https://offline.invalid/v1", models: [
      { slot: "chat", name: "primary", preferred: true, images: true },
      { slot: "chat", name: "fallback", preferred: false, images: false },
    ],
  }] })
  const bodies: string[] = []
  const run = () => respond({ model: model!, fallback, memory: "", history: [], summary: "", text: "看图",
    file: { name: "本轮附件.txt", text: "p.jpg" }, visuals: frames, explicit: false, skills: [], delegates: [],
    readOnly: true, providers: [], check() {}, signal: AbortSignal.timeout(8000),
    previewFetch: async (_, init) => {
      bodies.push(String(init?.body))
      if (reason === "disconnect") throw Object.assign(Error("reset"), { code: "ECONNRESET" })
      return new Response(null, { status: 429 })
    },
  })
  await expect(run()).rejects.toThrow(/备用模型未启用图片/)
  expect(bodies).toHaveLength(1)
  fallback!.m.images = true
  await expect(run()).rejects.toThrow(/主用和备用模型/)
  expect(bodies).toHaveLength(3)
  expect(bodies.every(body => body.includes("base64,QUJD"))).toBe(true)
  model!.m.images = false
  await expect(run()).rejects.toThrow(/当前模型未启用/)
  expect(bodies).toHaveLength(3)
}, 20000)

it("flushes large scanned pages before closing the renderer and rejects missing pages", async () => {
  const root = mkdtempSync(join(tmpdir(), "vision-pages-"))
  try {
    const store = new AttachmentStore(root, 1)
    const pdf = await PDFDocument.create()
    const noise = await sharp(randomBytes(900 * 600), { raw: { width: 900, height: 600, channels: 1 } })
      .jpeg().toBuffer()
    const picture = await pdf.embedJpg(noise)
    for (let i = 0; i < 2; i++) pdf.addPage([900, 600]).drawImage(picture)
    const item = store.put("pages.pdf", Buffer.from(await pdf.save()))
    const read = (...numbers: number[]) => prepareVisuals([{ ...item,
      pages: numbers.map(page => ({ page, visual: true, text: "" })),
    }], store, async () => { throw Error("PDF should not use Office") }, AbortSignal.timeout(20000), () => {})
    const images = await read(1, 2)
    expect(images.map(p => p.label)).toEqual(["pages.pdf 第 1 页", "pages.pdf 第 2 页"])
    for (const image of images) {
      const bytes = Buffer.from(image.data, "base64")
      expect(bytes.length).toBeGreaterThan(256 * 1024)
      expect((await sharp(bytes).metadata()).width).toBe(1920)
    }
    await expect(read(3)).rejects.toThrow(/核对页码/)
    store.remove(item)
    await expect(read(1)).rejects.toThrow(/核对页码/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 45000)
