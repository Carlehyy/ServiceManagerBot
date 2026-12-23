import { releaseZip } from "../../web/src/pages/admin/shared-apps/webAppZip.js"
import { crc32 } from "node:zlib"
import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { decodeWebIcon, parseWebPackage, validateWebPackage, WebPackageError } from "../src/admin/shared-web-package.js"

const html = "<!doctype html><html><body><h1>离线工具</h1></body></html>"
const metadata = { name: "离线工具", description: "", version: "1.0.0", releaseNotes: "" }
const manifest = { name: metadata.name, version: metadata.version, schemaVersion: 1, entry: "index.html" }
const upload = { format: "html", data: Buffer.from(html).toString("base64"), ...metadata }
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")

function zip(app: unknown = manifest, files: Record<string, Buffer> = {}, level: 0 | 6 = 6) {
  return Buffer.from(zipSync({
    "app.json": Buffer.from(JSON.stringify(app)),
    "index.html": Buffer.from(html),
    ...files,
  }, { level }))
}

function readZip(data: Buffer) {
  return parseWebPackage({ format: "zip", data: data.toString("base64") })
}

describe("轻量网页上传", () => {
  it("下载的应用包可原样再次上传，保留图标、版本和用户填写的基本信息", () => {
    for (const icon of [undefined, "data:image/png;base64," + png.toString("base64")]) {
      const pkg = { ...metadata, html, description: "团队使用", releaseNotes: "首版", ...(icon && { icon }) }
      expect(readZip(Buffer.from(releaseZip(pkg)))).toEqual(pkg)
    }
  })

  it("HTML 与压缩和未压缩的 ZIP 生成相同的版本内容，支持中文与 UTF-8 BOM", () => {
    const expected = { ...metadata, html }
    expect(parseWebPackage({ ...upload, name: " 离线工具 ", data: Buffer.from("\ufeff" + html).toString("base64") })).toEqual(expected)
    expect(readZip(zip())).toEqual(expected)
    expect(readZip(zip({ ...manifest, capabilities: [] }, {}, 0))).toEqual(expected)
    expect(validateWebPackage(expected)).toBe(true)
  })

  it("只接受受限的 PNG，读库时重新校验图片与正文", () => {
    const app = { ...manifest, icon: "icon.png", description: "说明", releaseNotes: "更新" }
    const output = readZip(zip(app, { "icon.png": png }))
    expect(output).toEqual({ ...metadata, description: "说明", releaseNotes: "更新", html, icon: "data:image/png;base64," + png.toString("base64") })
    expect(validateWebPackage(output)).toBe(true)
    expect(decodeWebIcon(output.icon)).toEqual(png)
    expect(validateWebPackage({ ...output, icon: "https://example.org/file" })).toBe(false)
    expect(validateWebPackage({ ...output, html: "corrupt" })).toBe(false)
    expect(validateWebPackage({ ...output, ownerId: 2 })).toBe(false)
    expect(validateWebPackage({ ...output, version: " " })).toBe(false)
    const oversized = Buffer.from(png)
    oversized.writeUInt32BE(513, 16)
    oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29)
    for (const bad of [oversized, png.subarray(0, -1), Buffer.from("<svg/>"), Buffer.alloc(65537)]) {
      expect(() => readZip(zip(app, { "icon.png": bad }))).toThrow(WebPackageError)
    }
    expect(() => readZip(zip(app))).toThrow(/icon.png/)
    expect(() => readZip(zip(manifest, { "icon.png": png }))).toThrow(/icon.png/)
  })

  it("按字数限制展示字段，拒绝额外字段、无效编码与空内容", () => {
    const name = "🍊".repeat(60)
    expect(parseWebPackage({ ...upload, name }).name).toBe(name)
    for (const invalid of [
      null, {}, { ...upload, ownerId: 1 }, { ...upload, published: true }, { ...upload, format: "exe" },
      { ...upload, name: name + "X" }, { ...upload, name: " " }, { ...upload, version: "X".repeat(33) },
      { ...upload, releaseNotes: "X".repeat(301) }, { ...upload, description: null },
      { ...upload, data: " " + upload.data }, { ...upload, data: "" }, { ...upload, data: "/w==" },
      { ...upload, data: Buffer.from("plain text").toString("base64") },
      { ...upload, data: Buffer.from(html + "\0").toString("base64") },
      { format: "zip", data: zip().toString("base64"), name: "额外字段" },
    ]) expect(() => parseWebPackage(invalid)).toThrow(WebPackageError)
  })

  it("原文件与展开后的网页都限制为 4 MiB，清单最多 8 KiB", () => {
    const limit = 4 * 1024 * 1024
    const page = Buffer.alloc(limit + 1, 32)
    page.write(html)
    expect(Buffer.byteLength(readZip(zip(manifest, { "index.html": page.subarray(0, limit) })).html)).toBe(limit)
    expect(() => readZip(zip(manifest, { "index.html": page }))).toThrow(/index.html/)
    expect(() => parseWebPackage({ ...upload, data: page.toString("base64") })).toThrow(/4 MiB/)
    expect(() => readZip(zip(manifest, { "app.json": Buffer.alloc(8193) }))).toThrow(/app.json/)
  })

  it("拒绝不兼容的协议、未知权限、外部入口与无效清单", () => {
    for (const app of [
      null, [], {}, { ...manifest, schemaVersion: 2 }, { ...manifest, entry: "https://example.org/" },
      { ...manifest, capabilities: ["api"] }, { ...manifest, capabilities: null }, { ...manifest, ownerId: 1 },
      { ...manifest, name: " " }, { ...manifest, version: false }, { ...manifest, releaseNotes: null },
    ]) expect(() => readZip(zip(app))).toThrow(WebPackageError)
    expect(() => readZip(zip(manifest, { "app.json": Buffer.from("{") }))).toThrow(/JSON/)
    const duplicate = JSON.stringify(manifest).replace("{", '{"name":"其他",')
    expect(() => readZip(zip(manifest, { "app.json": Buffer.from(duplicate) }))).toThrow(/重复/)
    const description = '支持 "x:y" 示例'
    expect(readZip(zip({ ...manifest, description })).description).toBe(description)
    expect(() => readZip(zip(manifest, { "index.html": Buffer.from([255]) }))).toThrow(/UTF-8/)
  })

  it("拒绝多余文件、路径、同名文件、链接和缺少入口的包", () => {
    for (const extra of ["./index.html", "../other", "C:\\file", "/app.json", "assets/main.js", "INDEX.HTML"]) {
      expect(() => readZip(zip(manifest, { [extra]: Buffer.from("X") }))).toThrow(WebPackageError)
    }
    const duplicate = zip(manifest, { "app.txtx": Buffer.from("X") })
    for (const at of [duplicate.indexOf("app.txtx"), duplicate.lastIndexOf("app.txtx")]) duplicate.write("app.json", at)
    expect(() => readZip(duplicate)).toThrow(/重复/)
    const link = zip()
    const directory = link.readUInt32LE(link.length - 6)
    link.writeUInt32LE(0xa1ff0000, directory + 38)
    expect(() => readZip(link)).toThrow(/链接/)
    expect(() => readZip(Buffer.from(zipSync({ "app.json": Buffer.from("{}") })))).toThrow(/缺少/)
  })

  it("拒绝伪造大小、损坏校验和、加密、截断、文件头与目录不符的包", () => {
    const bytes = zip({ ...manifest, description: "A".repeat(300) })
    const directory = bytes.readUInt32LE(bytes.length - 6)
    const fake = Buffer.from(bytes)
    fake.writeUInt32LE(10, 22)
    fake.writeUInt32LE(10, directory + 24)
    expect(() => readZip(fake)).toThrow(WebPackageError)
    const damaged = Buffer.from(bytes)
    damaged.writeUInt32LE(1, 14)
    damaged.writeUInt32LE(1, directory + 16)
    expect(() => readZip(damaged)).toThrow(WebPackageError)
    for (const offset of [6, 30, directory, directory + 8, directory + 42, bytes.length - 6]) {
      const broken = Buffer.from(bytes)
      broken[offset] = broken[offset]! ^ 1
      expect(() => readZip(broken)).toThrow(WebPackageError)
    }
    expect(() => readZip(bytes.subarray(0, -1))).toThrow(WebPackageError)
  })
})
