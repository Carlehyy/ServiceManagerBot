import Fastify from "fastify"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from "node:zlib"
import { expect, it } from "vitest"
import { registerWebAssets } from "../src/http/web-assets.js"

it("渲染脚本按编码协商、按哈希缓存，入口和缺失脚本不继承长期缓存", async () => {
  const root = mkdtempSync(join(tmpdir(), "smbot-assets-"))
  const app = Fastify()
  try {
    mkdirSync(join(root, "assets"))
    const url = "/assets/pdf.worker.min-CIqJB0yW.mjs"
    const js = "export const version = 1"
    writeFileSync(join(root, url), js)
    writeFileSync(join(root, url + ".gz"), gzipSync(js))
    writeFileSync(join(root, url + ".br"), brotliCompressSync(js))
    writeFileSync(join(root, "index.html"), "entry")
    await registerWebAssets(app, root)
    const modern = await app.inject({ url, headers: { "accept-encoding": "gzip, deflate, br, zstd" } })
    expect(modern.headers["content-encoding"]).toBe("br")
    expect(modern.headers["content-type"]).toContain("javascript")
    expect(modern.headers["cache-control"]).toContain("immutable")
    expect(modern.headers.vary).toMatch(/accept-encoding/i)
    expect(brotliDecompressSync(modern.rawPayload).toString()).toBe(js)
    const compressed = await app.inject({ url, headers: { "accept-encoding": "gzip" } })
    expect(compressed.headers["content-encoding"]).toBe("gzip")
    expect(compressed.headers["content-type"]).toContain("javascript")
    expect(compressed.headers["cache-control"]).toContain("immutable")
    expect(compressed.headers.vary).toMatch(/accept-encoding/i)
    expect(gunzipSync(compressed.rawPayload).toString()).toBe(js)
    expect((await app.inject(url)).body).toBe(js)
    expect((await app.inject("/index.html")).headers["cache-control"]).not.toContain("immutable")
    expect((await app.inject("/assets/gone-abcdefgh.js")).statusCode).toBe(404)
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }) }
})
