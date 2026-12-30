import Fastify from "fastify"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { pickEncoding, registerResponseCompression } from "../src/http/compress.js"
import { registerWebAssets } from "../src/http/web-assets.js"

const samples = Array.from({ length: 200 }, (_, i) => ({ id: i, note: "合成样本 ".repeat(4) }))
const bigJson = JSON.stringify({ samples })
const smallJson = JSON.stringify({ note: "合成样本 ".repeat(60) })
const noise = randomBytes(4096)
const preGzipped = gzipSync(Buffer.from(bigJson), { level: 0 })

async function app() {
  const instance = Fastify()
  registerResponseCompression(instance)
  instance.get("/json", (_req, reply) => reply.header("cache-control", "no-store").send({ samples }))
  instance.get("/text", (_req, reply) => reply.type("text/plain").send(bigJson))
  instance.get("/binary", (_req, reply) => reply.type("application/octet-stream").send(noise))
  instance.get("/incompressible", (_req, reply) => reply.type("application/json").send(noise))
  instance.get("/small", (_req, reply) => reply.type("application/json").send(smallJson))
  instance.get("/problem", (_req, reply) => reply.code(400).type("application/problem+json").send({ detail: bigJson }))
  instance.get("/stream", (_req, reply) => reply.type("application/json").header("content-length", String(bigJson.length)).send(Readable.from([bigJson])))
  instance.get("/events", (_req, reply) => reply.type("text/event-stream").send("data: " + bigJson + "\n\n"))
  instance.get("/partial", (_req, reply) => reply.code(206).header("content-range", `bytes 0-3999/${bigJson.length}`).send(bigJson.slice(0, 4000)))
  instance.get("/vary", (_req, reply) => reply.header("vary", "origin").send(bigJson))
  instance.get("/vary-same", (_req, reply) => reply.header("vary", "accept-encoding").send(bigJson))
  instance.get("/pre-gzip", (_req, reply) => reply.type("application/json").header("content-encoding", "gzip").send(preGzipped))
  await instance.ready()
  return instance
}

const decode = (headers: Record<string, unknown>, raw: Buffer) =>
  headers["content-encoding"] === "br" ? brotliDecompressSync(raw) : headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw

it("Accept-Encoding 协商：按 q 值选编码，同分取 br，没有可用的就不压缩", () => {
  expect(pickEncoding(undefined)).toBeUndefined()
  expect(pickEncoding("gzip, deflate, br, zstd")).toBe("br")
  expect(pickEncoding("gzip")).toBe("gzip")
  expect(pickEncoding("GZIP")).toBe("gzip")
  expect(pickEncoding("br;q=0, gzip")).toBe("gzip")
  expect(pickEncoding("br, gzip;q=0")).toBe("br")
  expect(pickEncoding("gzip;q=0.5, br;q=0.3")).toBe("gzip")
  expect(pickEncoding("*")).toBe("br")
  expect(pickEncoding("*;q=0, gzip")).toBe("gzip")
  expect(pickEncoding("*;q=0")).toBeUndefined()
  expect(pickEncoding("identity")).toBeUndefined()
  expect(pickEncoding("zstd")).toBeUndefined()
})

it("大于 1 KB 的 JSON 与文本按客户端声明压缩，内容可还原，content-length 与 vary 跟着改", async () => {
  const instance = await app()
  try {
    for (const [accept, encoding] of [["br", "br"], ["gzip", "gzip"]] as const) {
      const res = await instance.inject({ url: "/json", headers: { "accept-encoding": accept } })
      expect(res.statusCode).toBe(200)
      expect(res.headers["content-encoding"]).toBe(encoding)
      expect(res.headers["content-length"]).toBe(String(res.rawPayload.length))
      expect(res.rawPayload.length).toBeLessThan(bigJson.length / 4)
      expect(JSON.parse(decode(res.headers, res.rawPayload).toString()).samples).toHaveLength(200)
      expect(res.headers["cache-control"]).toBe("no-store")
      expect(String(res.headers.vary).toLowerCase()).toContain("accept-encoding")
      const text = await instance.inject({ url: "/text", headers: { "accept-encoding": "br" } })
      expect(text.headers["content-encoding"]).toBe("br")
      expect(decode(text.headers, text.rawPayload).toString()).toBe(bigJson)
      const problem = await instance.inject({ url: "/problem", headers: { "accept-encoding": "br" } })
      expect(problem.statusCode).toBe(400)
      expect(problem.headers["content-encoding"]).toBe("br")
      expect(JSON.parse(decode(problem.headers, problem.rawPayload).toString()).detail).toBe(bigJson)
    }
    const plain = await instance.inject("/json")
    expect(plain.headers["content-encoding"]).toBeUndefined()
    expect(plain.json().samples).toHaveLength(200)
    expect(plain.headers.vary).toBeUndefined()
  } finally { await instance.close() }
})

it("不压缩：小响应、二进制、压不小的内容、事件流、分片响应、HEAD、流式响应，以及已经预压缩的静态文件", async () => {
  const instance = await app()
  const root = mkdtempSync(join(tmpdir(), "smbot-compress-"))
  try {
    expect(Buffer.byteLength(smallJson)).toBeGreaterThan(500)
    expect(Buffer.byteLength(smallJson)).toBeLessThan(1024)
    const small = await instance.inject({ url: "/small", headers: { "accept-encoding": "br" } })
    expect(small.headers["content-encoding"]).toBeUndefined()
    expect(small.body).toBe(smallJson)
    const binary = await instance.inject({ url: "/binary", headers: { "accept-encoding": "br, gzip" } })
    expect(binary.headers["content-encoding"]).toBeUndefined()
    expect(binary.rawPayload.equals(noise)).toBe(true)
    const incompressible = await instance.inject({ url: "/incompressible", headers: { "accept-encoding": "br" } })
    expect(incompressible.headers["content-encoding"]).toBeUndefined()
    expect(incompressible.rawPayload.equals(noise)).toBe(true)
    const events = await instance.inject({ url: "/events", headers: { "accept-encoding": "br" } })
    expect(events.headers["content-encoding"]).toBeUndefined()
    const partial = await instance.inject({ url: "/partial", headers: { "accept-encoding": "br" } })
    expect(partial.statusCode).toBe(206)
    expect(partial.headers["content-encoding"]).toBeUndefined()
    expect(partial.body).toHaveLength(4000)
    const head = await instance.inject({ method: "HEAD", url: "/json", headers: { "accept-encoding": "br" } })
    expect(head.headers["content-encoding"]).toBeUndefined()
    expect(head.body).toBe("")
    // 路由自己已经压好的内容不能再压一层
    const pre = await instance.inject({ url: "/pre-gzip", headers: { "accept-encoding": "br" } })
    expect(pre.headers["content-encoding"]).toBe("gzip")
    expect(gunzipSync(pre.rawPayload).toString()).toBe(bigJson)
    // 流式响应：内容与 content-length 原样送达（灵动岛分发就是这种写法）
    const stream = await instance.inject({ url: "/stream", headers: { "accept-encoding": "br" } })
    expect(stream.headers["content-encoding"]).toBeUndefined()
    expect(stream.headers["content-length"]).toBe(String(bigJson.length))
    expect(stream.body).toBe(bigJson)
    // 已预压缩的静态文件不能被再压一层
    mkdirSync(join(root, "assets"))
    const js = "export const value = " + JSON.stringify(bigJson)
    writeFileSync(join(root, "assets/page-abcdefgh.js"), js)
    writeFileSync(join(root, "assets/page-abcdefgh.js.br"), brotliCompressSync(Buffer.from(js)))
    const assets = Fastify()
    registerResponseCompression(assets)
    await registerWebAssets(assets, root)
    const asset = await assets.inject({ url: "/assets/page-abcdefgh.js", headers: { "accept-encoding": "br" } })
    expect(asset.headers["content-encoding"]).toBe("br")
    expect(brotliDecompressSync(asset.rawPayload).toString()).toBe(js)
    await assets.close()
  } finally { await instance.close(); rmSync(root, { recursive: true, force: true }) }
})

it("vary 已有别的取值时追加而不是覆盖", async () => {
  const instance = await app()
  try {
    const res = await instance.inject({ url: "/vary", headers: { "accept-encoding": "gzip" } })
    expect(res.headers["content-encoding"]).toBe("gzip")
    expect(String(res.headers.vary).toLowerCase()).toBe("origin, accept-encoding")
    expect(decode(res.headers, res.rawPayload).toString()).toBe(bigJson)
    const same = await instance.inject({ url: "/vary-same", headers: { "accept-encoding": "br" } })
    expect(String(same.headers.vary).toLowerCase()).toBe("accept-encoding")
  } finally { await instance.close() }
})

it("两个对外 Fastify 实例都在创建后立刻挂上响应压缩，早于任何路由", async () => {
  const source = readFileSync(fileURLToPath(new URL("../src/http/server.ts", import.meta.url)), "utf8")
  expect(source).toContain('import { registerResponseCompression } from "./compress.js"')
  for (const name of ["adminApp", "uiApp"]) {
    const line = `const ${name} = Fastify({ logger: false })`
    const created = source.indexOf(line)
    expect(created).toBeGreaterThan(0)
    expect(source.indexOf(`registerResponseCompression(${name})`)).toBe(created + line.length + "\n  ".length)
  }
})
