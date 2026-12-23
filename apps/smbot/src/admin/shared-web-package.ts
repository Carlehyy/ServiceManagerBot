import { crc32, inflateRawSync, inflateSync } from "node:zlib"

export interface WebPackage {
  name: string
  description: string
  version: string
  releaseNotes: string
  html: string
  icon?: string
}

export class WebPackageError extends Error {}

const PAGE_LIMIT = 4 * 1024 * 1024
const ICON_LIMIT = 64 * 1024
const FILES = new Map([["index.html", PAGE_LIMIT], ["app.json", 8 * 1024], ["icon.png", ICON_LIMIT]])
const PNG_PREFIX = "data:image/png;base64,"
const INVALID_ZIP = "ZIP 文件损坏或格式不受支持，请重新打包"
const INVALID_ICON = "图标应为不超过 64 KiB、宽高均不超过 512 像素的 PNG 图片"
const INVALID_HTML = "入口应为不超过 4 MiB 的 UTF-8 HTML 网页"
const INVALID_INPUT = "上传信息无效，请重新选择文件"

function check(condition: unknown, message = INVALID_ZIP): asserts condition {
  if (!condition) throw new WebPackageError(message)
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key))
}

function decode(value: unknown, limit: number, error: string): Buffer {
  check(typeof value === "string" && value.length > 0 && value.length <= 4 * Math.ceil(limit / 3), error)
  const data = Buffer.from(value, "base64")
  check(data.length <= limit && data.toString("base64") === value, error)
  return data
}

function utf8(data: Buffer, error: string): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data) }
  catch { throw new WebPackageError(error) }
}

function validText(value: unknown, max: number, required = false): value is string {
  return typeof value === "string" && value.length <= max * 2 && Array.from(value).length <= max
    && (!required || value.trim().length > 0)
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(value)
}

function validatePage(html: unknown): asserts html is string {
  check(typeof html === "string" && Buffer.byteLength(html) <= PAGE_LIMIT
    && !/[\u0000\ud800-\udfff]/u.test(html) && /<[a-z][\w:-]*(?:\s|\/?>)/i.test(html), INVALID_HTML)
}

function inflateExact(data: Buffer, maxOutputLength: number, raw: boolean): Buffer {
  const inflate = raw ? inflateRawSync : inflateSync
  // Node 的类型声明未体现 info:true 时的返回类型。检查实际读入长度，拒绝压缩流尾部夹带数据。
  const result = inflate(data, { maxOutputLength, info: true }) as unknown as { buffer: Buffer, engine: { bytesWritten: number } }
  check(result.engine.bytesWritten === data.length)
  return result.buffer
}

/** 校验图片容器、尺寸和像素流上限，禁止动画图层放大实际资源消耗。 */
function validateIcon(data: Buffer): void {
  check(data.length >= 45 && data.length <= ICON_LIMIT && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a", INVALID_ICON)
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  check(width > 0 && width <= 512 && height > 0 && height <= 512, INVALID_ICON)
  const depth = data.readUInt8(24)
  const color = data.readUInt8(25)
  const channels = [1, 0, 3, 1, 2, 0, 4][color]
  check(channels && [1, 2, 4, 8, 16].includes(depth) && !(channels > 1 && depth < 8)
    && !(color === 3 && depth === 16) && data.readUInt16BE(26) === 0 && data.readUInt8(28) <= 1, INVALID_ICON)
  const pixels: Buffer[] = []
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset)
    const end = offset + 8 + size
    check(end + 4 <= data.length && crc32(data.subarray(offset + 4, end)) === data.readUInt32BE(end), INVALID_ICON)
    const type = data.toString("latin1", offset + 4, offset + 8)
    if (offset === 8) check(type === "IHDR" && size === 13, INVALID_ICON)
    else check(type !== "IHDR" && type !== "acTL", INVALID_ICON)
    if (type === "IDAT") pixels.push(data.subarray(offset + 8, end))
    if (type === "IEND") {
      check(size === 0 && end + 4 === data.length && pixels.length > 0, INVALID_ICON)
      // 每行有 1 字节滤波类型，交错扫描允许每行拆分至多 7 次。
      const stride = Math.ceil(width * channels * depth / 8) + 1
      try {
        const decoded = inflateExact(Buffer.concat(pixels), height * (stride + 14), false)
        check(decoded.length >= height * stride, INVALID_ICON)
        if (data.readUInt8(28) === 0) {
          check(decoded.length === height * stride, INVALID_ICON)
          for (let row = 0; row < height; row++) check(decoded.readUInt8(row * stride) <= 4, INVALID_ICON)
        }
      } catch { throw new WebPackageError(INVALID_ICON) }
      return
    }
    offset = end + 4
  }
  throw new WebPackageError(INVALID_ICON)
}

export function decodeWebIcon(input: unknown): Buffer {
  check(typeof input === "string" && input.startsWith(PNG_PREFIX), INVALID_ICON)
  const icon = decode(input.slice(PNG_PREFIX.length), ICON_LIMIT, INVALID_ICON)
  validateIcon(icon)
  return icon
}

function metadata(input: Record<string, unknown>) {
  const { name, description, version, releaseNotes } = input
  check(validText(name, 60, true), "请填写 60 字以内的应用名称")
  check(validText(version, 32, true), "请填写 32 字以内的版本号")
  check(validText(description, 300), "应用说明不能超过 300 字")
  check(validText(releaseNotes, 300), "更新说明不能超过 300 字")
  return { name: name.trim(), description: description.trim(), version: version.trim(), releaseNotes: releaseNotes.trim() }
}

const META_KEYS = ["name", "description", "version", "releaseNotes"]

export function validateWebPackage(input: unknown): input is WebPackage {
  if (!fields(input, [...META_KEYS, "html", "icon"])) return false
  try {
    metadata(input)
    validatePage(input.html)
    if (input.icon !== undefined) decodeWebIcon(input.icon)
    return true
  } catch { return false }
}

/** 仅接受单盘 ZIP 的普通文件。按中心目录核对本地文件头，原始文件名只匹配白名单，绝不落盘。 */
function readArchive(data: Buffer): Map<string, Buffer> {
  // EOCD 固定 22 字节，尾部允许标准 ZIP 注释。
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  check(end >= 0 && end + 22 <= data.length && end + 22 + data.readUInt16LE(end + 20) === data.length)
  const count = data.readUInt16LE(end + 10)
  const directory = data.readUInt32LE(end + 16)
  check(data.readUInt32LE(end + 4) === 0 && count === data.readUInt16LE(end + 8)
    && directory + data.readUInt32LE(end + 12) === end)
  check(count <= FILES.size, "请上传发布包，根目录只应包含 app.json、index.html 和可选的 icon.png")

  const result = new Map<string, Buffer>()
  const ranges: [number, number][] = []
  let cursor = directory
  for (let i = 0; i < count; i++) {
    check(cursor + 46 <= end && data.readUInt32LE(cursor) === 0x02014b50 && data.readUInt16LE(cursor + 34) === 0)
    const flags = data.readUInt16LE(cursor + 8)
    const method = data.readUInt16LE(cursor + 10)
    const crc = data.readUInt32LE(cursor + 16)
    const compressed = data.readUInt32LE(cursor + 20)
    const size = data.readUInt32LE(cursor + 24)
    const nameLength = data.readUInt16LE(cursor + 28)
    const attrs = data.readUInt32LE(cursor + 38)
    const local = data.readUInt32LE(cursor + 42)
    const name = data.toString("latin1", cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32)
    check(cursor <= end)
    const limit = FILES.get(name)
    check(limit && !result.has(name), "ZIP 根目录仅允许 app.json、index.html 和可选的 icon.png，文件名不能重复")
    check(size > 0 && size <= limit, name + " 为空或超过大小限制")
    check((attrs & 0x10) === 0 && [0, 0x8000].includes((attrs >>> 16) & 0xf000), "ZIP 中不能包含链接或目录")
    check((flags & ~0x80e) === 0 && (method === 0 || method === 8), "请使用未加密的普通 ZIP 压缩包")

    check(local + 30 <= directory && data.readUInt32LE(local) === 0x04034b50
      && data.readUInt16LE(local + 6) === flags && data.readUInt16LE(local + 8) === method
      && data.readUInt16LE(local + 26) === nameLength
      && data.toString("latin1", local + 30, local + 30 + nameLength) === name)
    const start = local + 30 + nameLength + data.readUInt16LE(local + 28)
    let next = start + compressed
    check(next <= directory)
    const matches = (at: number) => data.readUInt32LE(at) === crc
      && data.readUInt32LE(at + 4) === compressed && data.readUInt32LE(at + 8) === size
    // 流式 ZIP 在文件数据之后写入数据描述符，可能带签名。
    if (flags & 8) {
      check(data.subarray(local + 14, local + 26).every(byte => byte === 0) || matches(local + 14))
      check(next + 12 <= directory)
      if (data.readUInt32LE(next) === 0x08074b50) next += 4
      check(next + 12 <= directory && matches(next))
      next += 12
    } else check(matches(local + 14))
    ranges.push([local, next])

    const bytes = data.subarray(start, start + compressed)
    // ZIP 声明大小并不可信，zlib 在解压过程中就限制真实输出。
    const file = method === 0 ? bytes : inflateExact(bytes, size, true)
    check(file.length === size && crc32(file) === crc)
    result.set(name, file)
  }
  let offset = 0
  for (const [start, finish] of ranges.sort((a, b) => a[0] - b[0])) {
    check(start === offset)
    offset = finish
  }
  check(cursor === end && offset === directory)
  return result
}

function parseArchive(bytes: Buffer): WebPackage {
  const files = readArchive(bytes)
  const manifest = files.get("app.json")
  const page = files.get("index.html")
  check(manifest && page, "ZIP 根目录缺少 app.json 或 index.html，请上传发布包")
  const json = utf8(manifest, "app.json 应为 UTF-8 编码的有效 JSON")
  let app: unknown
  try { app = JSON.parse(json) }
  catch { throw new WebPackageError("app.json 应为 UTF-8 编码的有效 JSON") }
  check(fields(app, [...META_KEYS, "entry", "schemaVersion", "capabilities", "icon"]), "app.json 包含不支持的字段或格式错误")
  // v1 是扁平对象。字符串外的冒号数应与字段数相等，避免 JSON.parse 静默覆盖同名字段。
  const count = json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1
  check(count === Object.keys(app).length, "app.json 不支持重复字段或嵌套对象")
  check(app.schemaVersion === 1 && app.entry === "index.html", "app.json 要求 schemaVersion 为 1，入口为 index.html")
  check(app.capabilities === undefined || (Array.isArray(app.capabilities) && app.capabilities.length === 0),
    "暂不支持额外权限，请将 capabilities 设为空数组")
  const icon = files.get("icon.png")
  check(icon ? app.icon === "icon.png" : app.icon === undefined, "请核对 app.json 的 icon 声明与 icon.png 文件")
  if (icon) validateIcon(icon)
  const html = utf8(page, INVALID_HTML)
  validatePage(html)
  return {
    ...metadata({ description: "", releaseNotes: "", ...app }),
    html,
    ...(icon ? { icon: PNG_PREFIX + icon.toString("base64") } : {}),
  }
}

export function parseWebPackage(input: unknown): WebPackage {
  check(fields(input, ["format", "data", ...META_KEYS]), INVALID_INPUT)
  check(input.format === "html" || (input.format === "zip" && fields(input, ["format", "data"])), INVALID_INPUT)
  const bytes = decode(input.data, PAGE_LIMIT, "文件为空、编码无效或超过 4 MiB，请重新选择")
  if (input.format === "html") {
    const html = utf8(bytes, INVALID_HTML)
    validatePage(html)
    return { ...metadata(input), html }
  }
  try { return parseArchive(bytes) }
  catch (error) {
    if (error instanceof WebPackageError) throw error
    throw new WebPackageError(INVALID_ZIP)
  }
}
