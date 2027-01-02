import { isAbsolute, join, parse, resolve } from "node:path"
import type { FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { OfficePreview, previewFormat } from "../admin/employee-preview.js"
import { Artifacts } from "./artifacts.js"
import { AttachmentStore, decodeMedia } from "./attachments.js"
import type { FolderCall, FolderChange, FolderEntry, FolderResponse } from "./folder-contract.js"
import { textFile } from "./folder-store-fs.js"
import { folderScope } from "./folder-tools-scope.js"
import { FolderStore } from "./folder-store.js"
import { TurnError } from "./registry.js"
import type { Workspace } from "./workspace.js"

const path = z.string().max(480)
const version = z.string().min(1).max(256)
export const folderTarget = z.strictObject({ path, version })
export const folderPages = z.array(z.strictObject({
  page: z.int().positive().max(120), text: z.string().min(1).max(65536),
})).min(1).max(120)
const offset = z.int().nonnegative().optional()
const text = z.string().max(65536)
const session = { username: z.string(), readOnly: z.boolean() }
const write = { ...session, requestId: z.uuid(), path }
const action = z.discriminatedUnion("op", [
  z.strictObject({ ...session, op: z.literal("list"), path, offset, search: z.string().trim().max(128).optional() }),
  z.strictObject({ ...session, op: z.literal("versions"), path, offset }),
  z.strictObject({ ...session, op: z.literal("bin"), offset }),
  z.strictObject({ ...session, op: z.literal("read"), path, version }),
  z.strictObject({ ...write, op: z.literal("mkdir") }),
  z.strictObject({ ...write, op: z.literal("create"), text }),
  z.strictObject({ ...write, op: z.literal("edit"), version, text }),
  z.strictObject({ ...write, op: z.literal("upload"), data: z.string().max(11184812) }),
  z.strictObject({ ...write, op: z.literal("saveAs"), source: z.enum(["file", "media", "artifact"]), id: z.string().min(1).max(120) }),
  z.strictObject({ ...write, op: z.literal("revert"), version, previous: version }),
  z.strictObject({ ...write, op: z.enum(["copy", "move"]), version, destination: path }),
  z.strictObject({ ...write, op: z.enum(["trash", "restore"]), version }),
])
const fileQuery = z.strictObject({
  path, version, download: z.literal("1").optional(), preview: z.literal("1").optional(),
})
const filename = (p: string) => p.split("/").at(-1)!

// Only the server selects the storage root. Never infer it from the login or a request.
export function folderRoot(value: string | undefined, mode: "isolated" | "shared") {
  if (!value || !isAbsolute(value) || value.trim() !== value || /[\0-\x1f]/.test(value)) return
  const root = resolve(value)
  if (root === parse(root).root || /^[\\/]{2}/.test(value)) return
  if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(value)) return
  return join(root, mode)
}

export function personalFolderRequest(input: string) {
  if (/电脑|配对设备/u.test(input) && !/个人目录|个人工作空间|个人工作目录/u.test(input)) return false
  return /(?:个人|我的|本人)(?:工作空间|工作目录|文件夹|目录)|(?:在|到|从|打开|查看|列出|搜索|读取|整理|进入|查询|创建|新建|保存|写入)(?:这个|我的|个人)?工作空间/u.test(input) ||
    /(?:目录|文件夹)(?:中|里|下|内).{0,48}(?:文件|汇总|CSV|TSV|生成|读取)/iu.test(input)
}

// Look up names only. Explicit attachments, providers and computer requests have
// their own routing. Never infer permission to read the body from a filename.
export function namesPersonalFile(text: string, open: () => FolderStore, space: Workspace) {
  if (!/\.(?:txt|md|csv|tsv|json|pdf|docx|xlsx|pptx|png|jpe?g|webp)\b/iu.test(text) ||
      /电脑|配对设备|数字员工|委派|委托|插件|脚本|执行命令|终端|附件|上一份|上一个|上次的|PowerShell|\bbash\b/iu.test(text)) return false
  const scope = folderScope(text, false)
  if (!scope.enabled || !(scope.read || scope.copy || scope.move || scope.rename || scope.trash)) return false
  if (!open().search("", "").some(f => !f.directory && (scope.namesInput(f.path) || scope.namesInput(filename(f.path))))) return false
  if ([...space.files, ...space.media ?? []].some(f => scope.namesInput(f.name)))
    throw new TurnError("个人目录与附件中有同名文件，请在工作文件中选择一份。")
  return true
}

export function checkSelection(store: FolderStore, target: z.infer<typeof folderTarget>, pages?: z.infer<typeof folderPages>) {
  const item = store.stat(target.path)
  if (item.version !== target.version) throw new TurnError("所选文件或目录已变化，请刷新后重新选择。")
  if (!pages) return
  if (item.directory || !/\.(?:pdf|docx|xlsx|pptx)$/i.test(target.path) ||
      pages.some((p, i) => !p.text.trim() || p.text.includes("\0") || (i > 0 && p.page <= pages[i - 1]!.page)) ||
      pages.reduce((size, p) => size + Buffer.byteLength(p.text), 0) > 65536)
    throw new TurnError("请选择有效的文档页码，所选正文合计不能超过 64 KiB。")
}

type Access = {
  username: string
  space: Workspace
  current: () => Workspace | undefined
  busy: () => boolean
  open: () => FolderStore | undefined
  office: OfficePreview
  artifacts: Artifacts
  attachments: AttachmentStore
}

function page(entries: FolderEntry[], offset = 0, entry?: FolderEntry): FolderResponse {
  return { entries: entries.slice(offset, offset + 50), more: offset + 50 < entries.length, entry }
}

function fromOriginal(c: Extract<FolderCall, {op: "saveAs"}>, a: Access) {
  const doc = a.space
  const file = c.source === "media" ? doc.media?.find(m => m.id === c.id)
    : c.source === "file" ? doc.files.find(f => f.name === c.id)
    : a.artifacts.list(doc).find(f => f.id === c.id)
  if (!file || parse(file.name).ext.toLowerCase() !== parse(c.path).ext.toLowerCase())
    throw new TurnError("原件已变化或文件类型不一致。")
  return "text" in file ? Buffer.from(file.text) : a.attachments.get(file)
}

function mutation(c: Extract<FolderCall, {requestId: string}>, store: FolderStore, a: Access): FolderChange | Promise<FolderChange> {
  const { path } = c
  switch (c.op) {
    case "create":
    case "edit":
      if (!textFile(path)) throw new TurnError("只能编辑支持的文本文件。")
      return c.op === "create" ? { op: c.op, path, data: Buffer.from(c.text) }
        : { op: c.op, path, version: c.version, data: Buffer.from(c.text) }
    case "upload": {
      if (!textFile(path)) return decodeMedia(filename(path), c.data).then((data): FolderChange => ({ op: "create", path, data }))
      const data = Buffer.from(c.data, "base64")
      if (data.toString("base64") !== c.data) throw new TurnError("文件编码有误。")
      return { op: "create", path, data }
    }
    case "saveAs":
      return { op: "create", path, data: fromOriginal(c, a) }
    case "revert":
      return { op: "edit", path, version: c.version, data: store.read(path, c.previous) }
    case "mkdir": return { op: c.op, path }
    case "trash":
    case "restore": return { op: c.op, path, version: c.version }
    case "move":
    case "copy": return { op: c.op, path, version: c.version, destination: c.destination }
  }
}

export async function folderApi(req: FastifyRequest, reply: FastifyReply, a: Access) {
  let store: FolderStore | undefined
  const deny = (status: number, error: string) => reply.code(status).send({ error })
  try {
    if (req.method === "GET") {
      const parsed = fileQuery.safeParse(req.query)
      if (!parsed.success || !!parsed.data.preview === !!parsed.data.download) return deny(400, "请选择预览或下载")
      const { path, version, download } = parsed.data
      store = a.open()
      if (!store) return deny(403, "个人目录未启用")
      const original = store.read(path, version)
      let data = original
      const name = filename(path)
      const format = previewFormat(name)
      if (!textFile(name)) {
        await decodeMedia(name, data.toString("base64"))
        if (!download && format.convert) data = await a.office.convert(data, format.convert, format.convert === "xlsx")
        if (!a.current()) return deny(403, "请重新登录")
        if (!store.read(path, version).equals(original))
          return deny(409, "文件内容已变化，请重新打开")
      }
      reply.header("x-content-type-options", "nosniff")
      if (download) return reply.header("content-disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(name))
        .type("application/octet-stream").send(data)
      return reply.type(format.type).send(data)
    }
    const input = action.safeParse(req.body)
    if (!input.success) return deny(400, "请核对个人目录操作和文件名")
    const c = input.data
    if (c.username !== a.username) return deny(403, "账号已变化，请重新登录")
    if ("requestId" in c && c.readOnly) return deny(403, "临时只读已开启")
    store = a.open()
    if (!store) return deny(403, "个人目录未启用")
    switch (c.op) {
      case "list":
      case "versions": {
        const view = c.op === "list" ? store.listView(c.path, c.search || undefined) : store.versionsView(c.path)
        return page(view.entries, c.offset, view.entry)
      }
      case "bin": return page(store.trash(), c.offset)
      case "read":
        if (!textFile(c.path)) return deny(400, "请选择文档预览或下载原件")
        return { text: store.read(c.path, c.version).toString("utf8") }
      default: {
        let change = mutation(c, store, a)
        if (change instanceof Promise) {
          change = await change
          if (!a.current()) return deny(403, "账号已变化，请重新登录")
        }
        if (a.busy()) return deny(409, "有任务正在执行，请稍后重试")
        const source = c.op === "saveAs" ? JSON.stringify([c.op, c.source, c.id]) :
          c.op === "revert" ? JSON.stringify([c.op, c.previous]) : c.op
        return store.apply(change, c.requestId, source)
      }
    }
  } catch (error) {
    if (error instanceof TurnError) return deny(409, error.message)
    return deny(503, "个人目录暂不可用，请刷新后重试")
  } finally {
    store?.close()
  }
}
