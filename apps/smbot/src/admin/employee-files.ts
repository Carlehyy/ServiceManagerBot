import { registerEditor } from "./employee-editor.js"
import { buffer } from "node:stream/consumers"
import { zipSync } from "fflate"
import { OfficePreview, FileProblem, previewFormat } from "./employee-preview.js"
import { posix, win32 } from "node:path"
import { normalizeDirectoryPath } from "../agent/acp/directories.js"
import { DaemonHubError } from "../agent/acp/daemon-hub.js"
import { DAEMON_RPC_ERROR, posixDirectory } from "../agent/acp/daemon-protocol.js"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify"
import type { ManagedAgent } from "../agent/acp/registry.js"
import type { AcpDaemonService } from "../agent/acp/daemon-service.js"

const MAX = 32 * 1024 * 1024
const CHUNK = 256 * 1024
const safeName = (name: unknown): name is string => typeof name === "string" && name.length > 0 &&
  name.length <= 255 && !/[\\/:\x00-\x1f]/.test(name) && !/[. ]$/.test(name)

export function registerEmployeeFiles(app: FastifyInstance, daemon: AcpDaemonService | undefined,
  owned: (req: FastifyRequest, reply: FastifyReply, id: string) => ManagedAgent | null,
  env: NodeJS.Dict<string> = {}, authorized?: (token: string, agent: ManagedAgent, cid?: string) => boolean,
  saved?: (cid: string, id: string) => {path: string; data: Buffer; sent?:()=>void} | undefined,
  updateState?: (agent: ManagedAgent) => string | undefined) {
  const editor = registerEditor(app, daemon, env)
  let busy = 0
  const office = new OfficePreview()
  app.addHook("onClose", () => office.close())
  const attachment = (name: string) => "attachment; filename*=UTF-8''" + encodeURIComponent(name).replaceAll("'", "%27")
  const base = "/api/admin/digital-employee/agents/:id/files"
  type Params = { id: string }
  app.post<{ Params: Params }>(base, { bodyLimit: Math.ceil(MAX * 4 / 3) + 4096 }, async (req, reply) => {
    const agent = owned(req, reply, req.params.id)
    if (!agent) return
    const { name, data, edit, isDark } = (req.body ?? {}) as Record<string, unknown>
    if (edit !== undefined) {
      const token = req.sessionToken
      if (!editor || !token || !authorized || typeof edit !== "string" || edit.length > 4096 ||
        !edit.split("/").every(part => safeName(part) && part !== "." && part !== "..") ||
        (req.query as { directory?: string }).directory !== undefined) return reply.code(400).send({ error: "无法编辑此文件" })
      if (busy >= 3) return reply.code(429).send({ error: "工作空间繁忙" })
      busy++
      reply.header("cache-control", "private, no-store")
      try { return await editor.start(agent, edit, () => authorized(token, agent, (req.query as { conversationId?: string }).conversationId), isDark === true) }
      catch { return reply.code(409).send({ error: "无法打开编辑器" }) }
      finally { busy-- }
    }
    if (!safeName(name) || typeof data !== "string" || !data || data.length > Math.ceil(MAX * 4 / 3)) {
      return reply.code(400).send({ error: "请选择有效文件，单个不超过 32 MiB" })
    }
    const bytes = Buffer.from(data, "base64")
    if (bytes.length > MAX || bytes.toString("base64") !== data) return reply.code(400).send({ error: "文件数据无效" })
    const path = "附件/" + randomUUID() + "/" + name
    try {
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        const end = Math.min(bytes.length, offset + CHUNK)
        const result = await daemon?.workspace(agent.host.id, { root: agent.profile.cwd, action: "upload", path, offset,
          data: bytes.subarray(offset, end).toString("base64") }, agent.nodeGeneration)
        if (result?.size !== end) throw Error()
      }
      return { path }
    } catch { return reply.code(409).send({ error: "上传失败，请检查目录写入权限及 Daemon 连接后重试" }) }
  })

  app.get<{ Params: Params; Querystring: { conversationId?: string; delivery?: string; editStatus?: string; directory?: string; path?: string; download?: string; preview?: string; offset?: string } }>(base, async (req, reply) => {
    const agent = owned(req, reply, req.params.id)
    if (!agent) return
    const { delivery, conversationId } = req.query
    const cloud = delivery !== undefined && typeof delivery === "string" && typeof conversationId === "string" &&
      req.query.directory === undefined && req.query.path === undefined && (req.query.preview === "1" || req.query.download === "1")
      ? saved?.(conversationId,delivery) : undefined
    if (delivery !== undefined && !cloud) return reply.code(404).send({error:"交付文件不存在或无权访问"})
    const relative = cloud?.path ?? req.query.path ?? ""
    const offset = Number(req.query.offset ?? 0)
    if (typeof relative !== "string" || relative.length > 4096 || (relative && !relative.split("/").every(safeName)) || !Number.isSafeInteger(offset) || offset < 0) {
      return reply.code(400).send({ error: "文件路径无效" })
    }
    reply.header("cache-control", "private, no-store")
    if (req.query.editStatus !== undefined) {
      const status = editor?.status(req.query.editStatus, agent.id)
      return status ?? reply.code(404).send({ error: "编辑会话已失效" })
    }
    // 上传始终使用已登记的 cwd。仅所有者读取时允许切换至其他本地绝对目录。
    const windows = agent.host.os === "windows"
    const fs = windows ? win32 : posix
    const requested = req.query.directory
    if (requested !== undefined && typeof requested !== "string") return reply.code(400).send({ error: "文件路径无效" })
    const directory = requested === undefined ? agent.profile.cwd
      : windows ? normalizeDirectoryPath(requested) : posixDirectory(requested)
    if (!directory || agent.host.ownerId !== agent.ownerId) return reply.code(400).send({ error: "请输入目标电脑上的有效绝对目录" })
    // 从盘符或 / 逐段检查，不能将用户输入直接作为 RPC 的可信根。
    const root = requested === undefined ? directory : fs.parse(directory).root
    const path = [directory.slice(root.length).split(fs.sep).join("/"), relative].filter(Boolean).join("/")
    const current = fs.join(directory, relative)
    const parent = fs.dirname(current)
    const stage = cloud ? undefined : updateState?.(agent)
    const waitForUpdate = () => reply.code(423).header("cache-control","no-store").header("retry-after","2")
      .send({code:"daemon_updating",error:"Daemon 正在升级，请稍后再试"})
    if (stage === "applying" || stage === "reconnecting") return waitForUpdate()
    try {
      if (!daemon && !cloud) throw Error()
      const archive = req.query.download === "zip"
      const call = (target: string, action: "list" | "read", offset: number) => {
        if (reply.raw.destroyed) throw Error()
        if (!daemon || cloud) throw Error()
        return daemon.workspace(agent.host.id, { root, path: target, action, offset, ...(archive && action === "list" ? { skipGit: true } : {}) }, agent.nodeGeneration)
      }
      const list = async (target: string, start: number) => {
        const page = await call(target, "list", start)
        if (page.missing === true) return null
        if (!Array.isArray(page.entries) || page.entries.length > 100 ||
          page.entries.some(entry => !safeName(entry.name) || typeof entry.directory !== "boolean")) throw Error()
        return { editable: !!editor && requested === undefined && page.canEdit === true, entries: page.entries.map(({ name, directory, git, deleted }) => ({ name, directory,
          deleted: deleted === true && git === "D" && !directory ? true : undefined,
          git: typeof git === "string" && /^[MADRU?]$/.test(git) ? git : undefined })), more: page.more === true }
      }
      const preview = req.query.preview === "1"
      if (!preview && !archive && req.query.download !== "1") {
        const page = await list(path, offset)
        if (page && !offset) office.warm()
        return { current, parent: parent === current ? null : parent, ...(page ?? { missing: true }) }
      }
      if (!relative || (preview && archive)) return reply.code(400).send({ error: "请选择文件或子目录" })
      const read = async (target: string) => {
        if (cloud) return { size: cloud.data.length, stream: Readable.from([cloud.data]) }
        const first = await call(target, "read", 0)
        const size = first.size
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof first.data !== "string") throw Error()
        async function* contents(length: number) {
          let pos = 0
          while (pos < length) {
            const part = pos ? await call(target, "read", pos) : first
            if (part.size !== length || typeof part.data !== "string") throw Error("文件已变化")
            const data = Buffer.from(part.data, "base64")
            if (!data.length || data.length > CHUNK || pos + data.length > length) throw Error("文件读取失败")
            pos += data.length
            yield data
          }
        }
        return { size, stream: Readable.from(contents(size)) }
      }
      const name = path.split("/").at(-1)!
      reply.header("x-content-type-options", "nosniff")
      if (preview || archive) {
        if (busy >= 3) throw new FileProblem("预览和打包繁忙，请稍后重试")
        busy++
        try {
          if (preview) {
            const started = performance.now()
            const format = previewFormat(name)
            const file = await read(path)
            if (file.size > format.limit * 1024 * 1024) throw new FileProblem("预览上限为 " + format.limit + " MiB，请下载后查看")
            if (!format.convert) return reply.type(format.type).send(await buffer(file.stream))
            const source = await buffer(file.stream)
            const loaded = performance.now()
            const body = await office.convert(source, format.convert)
            reply.header("server-timing", `read;dur=${Math.round(loaded - started)}, convert;dur=${Math.round(performance.now() - loaded)}`)
            return reply.type(format.type).send(body)
          }
          const zip = await archiveDirectory(path, name, list, read)
          return reply.type("application/zip").header("content-disposition", attachment(name + ".zip")).send(Buffer.from(zip))
        } finally { busy-- }
      }
      const file = await read(path)
      if (cloud?.sent && req.method === "GET") {
        const sent=cloud.sent
        reply.raw.once("finish",()=>{
          if (reply.raw.statusCode!==200 || !file.stream.readableEnded) return
          try { sent() } catch { /* Never interrupt a completed response for bookkeeping. */ }
        })
      }
      return reply.type("application/octet-stream").header("content-length", file.size)
        .header("content-disposition", attachment(name)).send(file.stream)
    } catch (error) {
      if (error instanceof FileProblem) return reply.code(422).send({ error: error.message })
      if (!cloud && error instanceof DaemonHubError &&
          (error.code === DAEMON_RPC_ERROR.BUSY || error.code === DAEMON_RPC_ERROR.OFFLINE || error.code === DAEMON_RPC_ERROR.TIMEOUT) &&
          (stage || updateState?.(agent))) return waitForUpdate()
      return reply.code(409).send({ error: "工作空间不可用，请检查文件权限、电脑连接和 Daemon 版本后重试" })
    }
  })
  return office
}

async function archiveDirectory(
  path: string,
  name: string,
  list: (target: string, offset: number) => Promise<{ entries: { name: string; directory: boolean; deleted?: boolean }[]; more: boolean } | null>,
  read: (target: string) => Promise<{ size: number; stream: Readable }>,
) {
  const files: Record<string, Uint8Array> = Object.create(null)
  let remaining = MAX
  let count = 0
  const visit = async (target: string, key: string, depth: number) => {
    if (depth > 16) throw new FileProblem("文件夹层级超过 16 层")
    files[key + "/"] = new Uint8Array()
    let start = 0
    while (true) {
      const page = await list(target, start)
      if (!page || (page.more && !page.entries.length)) throw Error()
      for (const entry of page.entries) {
        if (++count > 200) throw new FileProblem("文件夹超过 200 项，请选择更小的子目录")
        if (entry.deleted) continue
        const child = target + "/" + entry.name
        const dest = key + "/" + entry.name
        if (entry.directory) await visit(child, dest, depth + 1)
        else {
          const file = await read(child)
          if ((remaining -= file.size) < 0) throw new FileProblem("文件夹超过 32 MiB，请选择更小的子目录")
          files[dest] = await buffer(file.stream)
        }
      }
      if (!page.more) break
      start += page.entries.length
    }
  }
  await visit(path, name, 1)
  return zipSync(files, { level: 0 })
}
