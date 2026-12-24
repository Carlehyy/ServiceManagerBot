import { randomUUID, scrypt, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService } from "../admin/auth.js"
import { projectAccess } from "../admin/projects.js"
import { assignment, connectProjects, saveAssignment, projectFailure } from "./project-mcp.js"
import { ModelStorage } from "../model-config/storage.js"
import { documentSchema } from "../model-config/contract.js"
import { runtimeDataPath } from "../paths.js"
import type { DigitalEmployeeRuntime } from "../admin/digital-employee.js"
import { choices, contextBase, DEFAULT_CONTEXT, fileName, respond, workspaceFile } from "./agent.js"

const derive = promisify(scrypt)
const revision = z.int().nonnegative()
const memory = z.string().max(4096)
const room = z.strictObject({
  id: z.uuid(), title: z.string().max(48), pending: assignment.optional(),
  messages: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), text: z.string().max(16384),
    executor: z.strictObject({ name: z.string().min(1).max(512), shared: z.boolean() }).optional(),
    usage: z.strictObject({ input: z.int().positive(), cached: revision }).optional(),
  })).max(100),
})
const space = z.strictObject({
  version: z.literal(2), revision,
  model: z.string().max(80), modelRevision: revision,
  memory, rooms: z.array(room).max(40), files: z.array(workspaceFile).max(32),
})
const storedSpace = z.discriminatedUnion("version", [
  space,
  space.extend({ version: z.literal(1), salt: z.hex().length(32), verifier: z.hex().length(64) }),
])
const mutation = { username: z.string(), revision }
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("open"), username: z.string(), phrase: z.string().min(10).max(128).optional() }),
  z.strictObject({ ...mutation, action: z.literal("choose"), model: z.string().max(80), modelRevision: revision, memory: memory.optional() }),
  z.strictObject({ ...mutation, action: z.literal("memory"), memory }),
  z.strictObject({ ...mutation, action: z.literal("upload"), file: workspaceFile }),
  z.strictObject({ ...mutation, action: z.literal("remove"), name: fileName }),
  z.strictObject({ ...mutation, action: z.literal("assignment"), room: z.uuid(), accept: z.boolean() }),
  z.strictObject({ ...mutation, action: z.literal("forget"), room: z.uuid() }),
  z.strictObject({
    ...mutation, action: z.literal("send"), room: z.uuid().optional(), text: z.string().trim().min(1).max(4096),
    file: fileName.optional(), model: z.string().max(80), modelRevision: revision,
  }),
])

export function registerAssistant(app: FastifyInstance, baseDir: string, auth: AuthService, previewFetch?: typeof fetch, directory?: DigitalEmployeeRuntime["delegates"]) {
  const projects = projectAccess(app, auth, runtimeDataPath(baseDir, "projects", "isolated"))
  const spaces = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "isolated"))
  const models = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", "isolated"))
  const attempts = new Map<number, number[]>()
  const busy = new Set<number>()
  const executing = new Map<number, { name: string; shared: boolean }>()
  const path = "/api/personal-assistant"
  const read = (id: number) => storedSpace.optional().parse(spaces.read(id))
  const catalog = (id: number) => documentSchema.parse(models.read(id) ?? { version: 1, revision: 0, providers: [] })

  app.setErrorHandler((err, _req, reply) => {
    reply.header("cache-control", "no-store")
    const status = (err as { statusCode?: number }).statusCode
    if (status === 400 || status === 413) return reply.code(status).send({ error: "请求格式或大小不符合要求" })
    return reply.code(503).send({ error: "工作空间暂不可用，请稍后重试" })
  })
  app.route({
    method: ["GET", "POST"], url: path, bodyLimit: 512 * 1024,
    async handler(req, reply) {
      const token = req.sessionToken, user = req.authUser
      const deny = (status: number, error: string) => reply.code(status).send({ error })
      if (!token || !user || user.role !== "user" || user.mustChangePassword || req.headers.authorization ||
          req.adminBearer || !isSameOriginRequest(req)) return deny(403, "请使用成员账号登录")
      const id = user.id
      const valid = () => {
        const current = auth.userBySession(token)
        return current?.id === id && current.role === "user" && !current.mustChangePassword && !reply.raw.destroyed
      }
      if (req.method === "GET") return { username: user.username, executor: executing.get(id) }
      const parsed = command.safeParse(req.body)
      if (!parsed.success) return deny(400, "检查输入、文件名和大小后再试")
      const cmd = parsed.data
      const expired = () => deny(403, "当前账号已变更，请重新登录")
      const conflict = () => deny(409, "工作空间或模型已更新，请重新打开助手")
      // The cookie determines ownership. The client name only detects account switches between tabs.
      if (cmd.username !== user.username) return expired()
      if (busy.has(id) || busy.size >= 4) return deny(429, "有任务正在执行，请稍后重试")
      busy.add(id)
      const cancel = new AbortController()
      const abort = () => cancel.abort()
      reply.raw.once("close", abort)
      try {
        let doc = read(id)
        const roster = () => {
          // Directory failures disable delegation only. Private history must still open.
          try { return directory?.(id, user.username) ?? [] } catch { return [] }
        }
        const view = (d: z.infer<typeof space>) => {
          const config = catalog(id)
          const delegates = roster()
          return { context: contextBase(delegates), fileContext: contextBase([], false), delegateCount: delegates.length,
            model: d.modelRevision === config.revision ? d.model : "", revision: d.revision, memory: d.memory,
            rooms: d.rooms.map(({ pending, ...room }) => ({ ...room, ...(pending && { pending: true }) })), files: d.files,
            modelRevision: config.revision,
            models: choices(config).map(({ id, label, preferred, m }) => ({
              id, label, preferred, contextWindow: m.contextWindow ?? DEFAULT_CONTEXT, defaultWindow: !m.contextWindow,
            })) }
        }
        if (cmd.action === "open") {
          if (doc?.version === 1) {
            // Old preview spaces require the original phrase once before removing their verifier.
            if (!cmd.phrase) return { requiresPhrase: true }
            const now = Date.now()
            const recent = (attempts.get(id) ?? []).filter(t => t > now - 60000)
            if (recent.length >= 5) return deny(429, "尝试过多，请稍后重试")
            attempts.set(id, [...recent, now])
            const { salt, verifier, ...contents } = doc
            const candidate = await derive(cmd.phrase, salt, 32) as Buffer
            if (!valid()) return expired()
            if (!timingSafeEqual(candidate, Buffer.from(verifier, "hex"))) return deny(403, "原空间口令不正确")
            attempts.delete(id)
            doc = { ...contents, version: 2, revision: doc.revision + 1 }
            const result = view(doc)
            spaces.write(id, doc)
            return result
          }
          if (cmd.phrase) return conflict()
          if (!doc) {
            const config = catalog(id)
            const list = choices(config)
            const model = list.find(m => m.preferred)?.id ?? list[0]?.id ?? ""
            doc = { version: 2, model, modelRevision: config.revision, revision: 0, files: [], rooms: [], memory: "" }
            spaces.write(id, doc)
          }
          return view(doc)
        }
        if (doc?.version !== 2 || doc.revision !== cmd.revision) return conflict()
        let expectedRevision = cmd.revision
        let projectChanged = false
        // Reserve a turn before writing outside the private document. Even a crash or
        // disconnected browser must not allow the same revision to create a second task.
        let checkpoint: ((summary: string) => void) | undefined
        const reserveProject = (current: z.infer<typeof room>, text?: string) => {
          if (!valid() || read(id)?.revision !== expectedRevision || expectedRevision !== cmd.revision) throw Error("cancelled")
          const messages = text ? [...current.messages, { role: "user" as const, text }] : current.messages.slice(0, -1)
          messages.push({ role: "assistant", text: "项目操作结果待核实，请先到项目管理查看。" })
          const reserved = { ...doc, revision: expectedRevision + 1, rooms: [
            { ...current, pending: undefined, messages }, ...doc.rooms.filter(r => r.id !== current.id),
          ] }
          if (!space.safeParse(reserved).success || Buffer.byteLength(JSON.stringify(reserved)) > 1472 * 1024) throw Error("full")
          spaces.write(id, reserved)
          expectedRevision = doc.revision = reserved.revision
          checkpoint = summary => {
            if (read(id)?.revision !== expectedRevision) throw Error("conflict")
            messages[messages.length - 1]!.text = "本轮可能尚未全部完成，已保存以下操作。\n" + summary
            spaces.write(id, reserved)
          }
        }
        if (cmd.action === "assignment") {
          const current = doc.rooms.find(r => r.id === cmd.room)
          const answer = current?.messages.at(-1)
          if (!current?.pending || answer?.role !== "assistant") return conflict()
          if (cmd.accept) {
            reserveProject(current)
            try {
              answer.text = saveAssignment(projects(id), current.pending, true).text
              projectChanged = true
            } catch (error) { answer.text = projectFailure(error) }
          } else answer.text = "已取消待确认的分派。"
          delete current.pending
        }
        const occupied = (name: string) => doc.files.some(f => f.name.toLowerCase() === name.toLowerCase())
        if (cmd.action === "choose") {
          const config = catalog(id)
          if (config.revision !== cmd.modelRevision || !choices(config).some(m => m.id === cmd.model)) return conflict()
          doc.modelRevision = cmd.modelRevision
          doc.model = cmd.model
          if (cmd.memory !== undefined) doc.memory = cmd.memory
        }
        if (cmd.action === "memory") doc.memory = cmd.memory
        if (cmd.action === "upload") {
          if (occupied(cmd.file.name)) return deny(422, "文件名已存在，请换一个名称")
          doc.files.push(cmd.file)
        }
        if (cmd.action === "remove") doc.files = doc.files.filter(f => f.name !== cmd.name)
        if (cmd.action === "forget") doc.rooms = doc.rooms.filter(r => r.id !== cmd.room)
        if (cmd.action === "send") {
          const config = catalog(id)
          const model = choices(config).find(m => m.id === cmd.model)
          const file = doc.files.find(f => f.name === cmd.file)
          const existing = doc.rooms.find(r => r.id === cmd.room)
          if (doc.model !== cmd.model || doc.modelRevision !== cmd.modelRevision) return conflict()
          if (!model || config.revision !== cmd.modelRevision || (cmd.file && !file) || (cmd.room && !existing)) return conflict()
          const current: z.infer<typeof room> = existing ?? { id: randomUUID(), title: cmd.text.slice(0, 48), messages: [] }
          if (!existing && doc.rooms.length >= 40) return deny(422, "最多保存 40 个对话，请先删除旧对话")
          if (current.messages.length > 98) return deny(422, "会话已满，请新建对话")
          const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(60000)])
          const check = () => {
            if (!valid() || signal.aborted || catalog(id).revision !== cmd.modelRevision) throw Error("cancelled")
          }
          try {
            const mcp = file ? undefined : await connectProjects(projects(id), check,
              () => reserveProject(current, cmd.text), signal, summary => checkpoint?.(summary))
            let fileConflict = false
            const result = await respond({
              projects: mcp, delegates: file ? [] : roster(), model, memory: doc.memory, history: current.messages,
              text: cmd.text, file, signal, check, previewFetch,
              canSave(output, generated) {
                if (occupied(output.name) || generated.some(f => f.name.toLowerCase() === output.name.toLowerCase())) {
                  fileConflict = true
                  return false
                }
                const files = [...doc.files, ...generated, output]
                return files.length <= 32 && Buffer.byteLength(JSON.stringify({ ...doc, files })) <= 1536 * 1024
              },
            }).finally(mcp?.close)
            check()
            if (fileConflict && !result.generated?.length && !result.project) return deny(422, "生成的文件重名，请指定新文件名")
            if (result.generated) doc.files.push(...result.generated)
            current.pending = result.project?.pending
            projectChanged = result.project?.changed === true
            const target = result.delegate
            const executor = target ? { name: target.name, shared: target.shared } : undefined
            const answer = { role: "assistant" as const, text: result.text ?? "尚未确认委派结果，请先核实执行情况。", executor, usage: result.usage }
            current.messages.push({ role: "user", text: cmd.text }, answer)
            doc.rooms = [current, ...doc.rooms.filter(r => r.id !== current.id)]
            if (target && executor) {
              // Reserve this revision before any external side effect. A disconnect or crash
              // leaves an attributed, unconfirmed turn and stale retries cannot send twice.
              if (read(id)?.revision !== expectedRevision) return conflict()
              if (!space.safeParse(doc).success || Buffer.byteLength(JSON.stringify(doc)) > 1472 * 1024)
                return deny(422, "空间已满，请先删除不用的文件或对话")
              doc.revision++
              spaces.write(id, doc)
              expectedRevision = doc.revision
              executing.set(id, executor)
              try {
                const text = await target.execute(cmd.text, signal, check)
                answer.text = text.length > 16384 ? text.slice(0, 16360) + "\n（回复过长，已截断）" : text
              } catch {
                answer.text = "委派未完成。请检查助手是否在线、仍有权限或需要交互，重试前请先核实执行情况。"
              }
              check()
            }
          } catch {
            if (!valid()) return expired()
            if (catalog(id).revision !== cmd.modelRevision) return conflict()
            if (expectedRevision !== cmd.revision && !executing.has(id)) return deny(504, "请先到项目管理核实结果，然后重新打开超级助理")
            if (executing.has(id)) return deny(504, "无法确认委派结果，请重新打开超级助理核实执行情况")
            return deny(502, "任务未完成，请检查模型或沙箱运行环境后重试")
          }
        }
        if (!valid()) return expired()
        if (read(id)?.revision !== expectedRevision) return conflict()
        doc.revision++
        if (!space.safeParse(doc).success || Buffer.byteLength(JSON.stringify(doc)) > 1536 * 1024)
          return deny(422, "空间已满，请先删除不用的文件或对话")
        const result = view(doc)
        spaces.write(id, doc)
        return projectChanged ? { ...result, projectChanged } : result
      } finally {
        reply.raw.off("close", abort)
        executing.delete(id)
        busy.delete(id)
      }
    },
  })
}
