import { prepareVisuals, visualSources } from "./vision.js"
import { InferenceError, inferenceReasons } from "../model-config/inference-error.js"
import { selectionCurrent } from "../model-config/selection.js"
import { documentContext } from "./context.js"
import { AttachmentStore, decodeMedia, mediaName, isImage, thumbnail, type Media } from "./attachments.js"
import { OfficePreview, previewFormat } from "../admin/employee-preview.js"
import { Computers } from "./computers.js"
import type { AcpDaemonService } from "../agent/acp/daemon-service.js"
import { existsSync } from "node:fs"
import { teamChatStore } from "../admin/team-chat.js"
import { chatReceipt, privateMessage, teamChatProvider } from "./team-chat.js"
import { ChatDigests } from "./chat-digests.js"
import { folderRoot, folderApi, folderTarget, folderPages, personalFolderRequest, namesPersonalFile, checkSelection } from "./folder-api.js"
import { FolderStore } from "./folder-store.js"
import { folderTurn } from "./folder-tools.js"
import { turnScope } from "./action-scope.js"
import { DailyBriefs, briefAction, briefQuery } from "./briefs.js"
import { assistantAccess, eventBrief } from "./routing.js"
import type { SmartRoutingRuntime } from "../smart-routing/runtime.js"
import { activate, conversations, cursor as listCursor, lookup, recentConversations, rotate } from "./conversations.js"
import { PracticeReview } from "./practice-review.js"
import { attribution, trackDelivery, followUpEffect } from "./attribution.js"
import {
  reflectTurn,
  reflectReceipt,
  reflectionView,
  manageReflection,
  reflectionChange,
  naturalFeedback,
} from "./reflection.js"
import { observe, report, versionReport, canConfirm } from "./quality.js"
import { executeTurn } from "./execution.js"
import { space, storedSpace, recover, folderRecovery, revision, memory, skill, assistantName } from "./workspace.js"
import { trainingQueue } from "./training.js"
import { correctMethod, changeSkill, recordFeedback, skillChange, withdraw } from "./learning.js"
import { Hindsight, configureIndex } from "./hindsight.js"
import {
  addTask,
  delegated,
  interrupted,
  recordRequest,
  intentOf,
  requestBinding,
  settle,
  supersede,
  splitRequest,
  type Receipt,
} from "./harness.js"
import { AssistantActivity } from "./activity.js"
import { fitReply, History, room } from "./history.js"
import { Registry, TurnError, type Extensions, type Plan, type Provider } from "./registry.js"
import { Scheduler } from "./scheduler.js"
import { estimate } from "./context.js"
import { memberSkills, connectExtensions } from "./extensions.js"
import { createHash, randomUUID, scrypt, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { isSameOriginRequest, type AuthService } from "../admin/auth.js"
import { ProjectError, projectAccess } from "../admin/projects.js"
import { projectProvider, projectReceipt, saveAssignment, projectToolTokens } from "./project-mcp.js"
import { ModelStorage } from "../model-config/storage.js"
import { chatParameters, supportsImages } from "../model-config/parameters.js"
import { documentSchema } from "../model-config/contract.js"
import { runtimeDataPath } from "../paths.js"
import type { DigitalEmployeeRuntime } from "../admin/digital-employee.js"
import { activeMemory, editMemory, edits, items, memoryProvider } from "./memory.js"
import { choices, contextBase } from "./agent.js"
import { originalFile, ReportInputs, reportInput, reportSource } from "./report-source.js"
import { ReplySources } from "./references.js"
import { Artifacts, reportRequested, reportFile, deliveryRequested, fileBlocks, fileName, workspaceFile } from "./artifacts.js"

const MAX_SPACE_BYTES = 1536 * 1024
const derive = promisify(scrypt)
// Omitted by older clients. New windows request only the selected conversation,
// the latest send receipt and the pinned conversation.
const focus = z.uuid().nullable().optional()
const uploadItem = z.strictObject({ name: mediaName, data: z.string().max(11184812) })
const mutation = { username: z.string(), revision, focus }
const replyTarget = { ...mutation, last: z.int().positive(), peer: z.string().min(1), name: z.string().min(1) }
const command = z.discriminatedUnion("action", [
  z.strictObject({ ...replyTarget, action: z.literal("confirm-chat-reply"), text: privateMessage }),
  z.strictObject({ ...replyTarget, action: z.literal("dismiss-chat-reply") }),
  z.strictObject({ ...replyTarget, action: z.literal("retry-chat-reply"), generation: revision, dismiss: z.boolean().optional() }),
  z.strictObject({ action: z.literal("hold"), username: z.string(), id: z.uuid(), pause: z.boolean() }),
  z.strictObject({ action: z.literal("stop"), username: z.string(), id: z.uuid() }),
  z.strictObject({
    ...mutation,
    action: z.literal("feedback"),
    request: z.uuid(),
    room: z.uuid(),
    value: z.enum(["adopted", "rejected", "direct"]),
  }),
  z.strictObject({ ...mutation, action: z.literal("reflection"), update: reflectionChange }),
  z.strictObject({ ...mutation, action: z.literal("skill"), id: z.uuid(), update: skillChange }),
  z.strictObject({ ...mutation, action: z.literal("page"), room: z.uuid(), index: z.int().positive() }),
  z.strictObject({ action: z.literal("conversations"), username: z.string(), revision,
    query: z.string().max(120).optional(), cursor: listCursor.optional() }),
  z.strictObject({ action: z.literal("open"), focus, includeRecent: z.literal(true).optional(), username: z.string(), phrase: z.string().min(10).max(128).optional() }),
  z.strictObject({
    ...mutation,
    action: z.literal("choose"),
    cancelFolderPlans: z.literal(true).optional(),
    model: z.string().max(80),
    fallback: z.string().min(1).max(80).optional(),
    modelRevision: revision,
    assistantName: assistantName.optional(),
    memory: memory.optional(),
    memories: edits.optional(),
    indexing: z.boolean().optional(),
    chatSummaries: z.boolean().optional(),
    chatReplies: z.boolean().optional(),
    skill: skill.optional(),
  }),
  z.strictObject({
    ...mutation,
    action: z.literal("memory"),
    cancelFolderPlans: z.literal(true).optional(),
    memory: memory.optional(),
    memories: edits.optional(),
    indexing: z.boolean().optional(),
    chatSummaries: z.boolean().optional(),
    chatReplies: z.boolean().optional(),
    skill: skill.optional(),
    assistantName: assistantName.optional(),
  }),
  z.strictObject({
    ...mutation,
    action: z.literal("task"),
    id: z.uuid(),
    change: z.enum(["done", "reopen", "delete"]),
  }),
  z.strictObject({ ...mutation, action: z.literal("attach"), ...uploadItem.shape, others: z.array(uploadItem).max(4).optional() }),
  z.strictObject({ ...mutation, action: z.literal("detach"), id: z.uuid() }),
  z.strictObject({ ...mutation, action: z.literal("upload"), file: workspaceFile }),
  z.strictObject({ ...mutation, action: z.literal("remove"), name: fileName }),
  z.strictObject({ ...mutation, action: z.literal("cancelFolderPlans") }),
  z.strictObject({ ...mutation, action: z.literal("decision"), readOnly: z.boolean().optional(), room: z.uuid(), accept: z.boolean() }),
  z.strictObject({ ...mutation, action: z.literal("assignment"), room: z.uuid(), accept: z.boolean() }),
  z.strictObject({ ...mutation, action: z.literal("forget"), room: z.uuid() }),
  z.strictObject({
    ...mutation,
    action: z.literal("send"),
    resumeComputer: z.literal(true).optional(),
    requestId: z.uuid().optional(),
    taskId: z.uuid().optional(),
    simulateRateLimit: z.literal(true).optional(),
    installationId: z.uuid().optional(),
    readOnly: z.boolean().optional(),
    room: z.uuid().optional(),
    text: z.string().trim().min(1).max(4096),
    folder: folderTarget.optional(),
    folderPages: folderPages.optional(),
    documents: z.array(z.strictObject({
      id: z.uuid(),
      visual: z.literal(true).optional(),
      pages: z.array(z.strictObject({ page: z.int().positive().max(120), text: z.string().max(65536), visual: z.literal(true).optional() })).min(1).max(120).optional(),
    })).min(1).max(5).optional(),
    file: fileName.optional(),
    edition: z.uuid().optional(),
    model: z.string().max(80),
    modelRevision: revision,
  }),
])

export function registerAssistant(
  app: FastifyInstance,
  baseDir: string,
  auth: AuthService,
  previewFetch?: typeof fetch,
  directory?: DigitalEmployeeRuntime["delegates"],
  extensions: Extensions = {},
  hindsight = new Hindsight(undefined),
  routing?: SmartRoutingRuntime | null,
  access = assistantAccess("isolated")!,
  observeTurn?: (id: number, room: string, request: string) => void,
  daemon?: Pick<AcpDaemonService, "personalComputers" | "computer">,
  workspaceRoot?: string,
) {
  const configuredRoot = folderRoot(workspaceRoot, access.mode)
  const projects = projectAccess(app, auth, runtimeDataPath(baseDir, "projects", access.mode), "超级助理")
  const briefs = routing && new DailyBriefs(routing.store.db, projects,
    id => access.allows(id) ? auth.pluginIdentity(id)?.owner : undefined)
  const capture = () => {
    try { briefs?.tick() } catch { /* Keep chat available when the routing database is offline. */ }
  }
  const timer = briefs && setInterval(capture, 60_000).unref()
  if (briefs) app.addHook("onReady", async () => capture())
  const reviews = new PracticeReview(projects, (id) => auth.pluginIdentity?.(id)?.owner)
  const directoryPath = runtimeDataPath(baseDir, "personalAssistant", access.mode)
  const computers = daemon && new Computers(directoryPath, daemon)
  const spaces = new ModelStorage(directoryPath)
  const activity = new AssistantActivity(directoryPath)
  const models = new ModelStorage(runtimeDataPath(baseDir, "modelConfig", access.mode))
  // Cache the name separately from daily counts. Avoid decrypting the entire space on every poll.
  const names = new Map<number, { owner?: string; name: string }>()
  const chatSince = new Map<number, { owner: string; since: number; replySince?: number }>()
  const attempts = new Map<number, number[]>()
  const scheduler = new Scheduler()
  const busy = new Set<number>()
  const executing = new Map<number, { name: string; shared: boolean }>()
  const traces = new Map<number, { id: string; calls: string[]; active?: string; visualStatus?: string }>()
  const switched = new Map<number, string>()
  const path = "/api/personal-assistant"
  const read = (id: number) => storedSpace.optional().parse(spaces.read(id))
  const catalog = (id: number) => documentSchema.parse(models.read(id) ?? { version: 1, revision: 0, providers: [] })

  const chatFile = runtimeDataPath(baseDir, "teamChat", access.mode)
  const chat = teamChatStore(app, chatFile)
  const digests = new ChatDigests(chat, auth, id => {
    if (!access.allows(id)) return
    const d = read(id)
    return d?.version === 2 ? d : undefined
  }, catalog, previewFetch)
  const chatTimer = setInterval(() => {
    try { if (existsSync(chatFile)) digests.tick() } catch { /* Private chat outages do not block the assistant. */ }
  }, 3000).unref()
  const training = trainingQueue(read, catalog, spaces, busy, previewFetch)
  app.addHook("preClose", async () => {
    if (timer) clearInterval(timer)
    clearInterval(chatTimer)
    computers?.close()
    digests.close()
    reviews.close()
    scheduler.shutdown()
    training.close()
    hindsight.close()
  })

  app.setErrorHandler((err, _req, reply) => {
    reply.header("cache-control", "no-store")
    const status = (err as { statusCode?: number }).statusCode
    if (status === 400 || status === 413) return reply.code(status).send({ error: "请求格式或大小不符合要求" })
    return reply.code(503).send({ error: "工作空间暂不可用，请稍后重试" })
  })
  const office = new OfficePreview(false)
  // Auto-read, preview and send can overlap. Share only an in-flight conversion of
  // the same immutable attachment. Every caller still checks access independently.
  const conversions = new Map<string, Promise<Buffer>>()
  app.addHook("onClose", () => office.close())
  // Only endpoints that accept file uploads need large bodies.
  for (const endpoint of ["", "/attachments", "/folders"]) app.route({
    method: endpoint === "/attachments" ? "POST" : ["GET", "POST"],
    url: path + endpoint,
    bodyLimit: endpoint ? 12 * 1024 * 1024 : 512 * 1024,
    async handler(req, reply) {
      const token = req.sessionToken,
        user = req.authUser
      const deny = (status: number, error: string) => reply.code(status).send({ error })
      if (
        !token ||
        !user ||
        user.role !== "user" ||
        !access.allows(user.id) ||
        user.mustChangePassword ||
        req.headers.authorization ||
        req.adminBearer ||
        !isSameOriginRequest(req)
      )
        return deny(403, "请使用成员账号登录")
      reply.header("cache-control", "no-store")
      const id = user.id
      const sessionValid = () => {
        const current = auth.userBySession(token)
        return current?.id === id && current.role === "user" && !current.mustChangePassword
      }
      const valid = () => sessionValid() && access.allows(id)
      const owner = auth.pluginIdentity?.(id)?.owner
      const workspace = access.workspace
      const volumeAllowed = () => !workspace || (!!owner && workspace.allows(id, owner))
      const artifacts = new Artifacts(directoryPath, id)
      const inputs = new ReportInputs(directoryPath, id)
      const storage = new AttachmentStore(directoryPath, id)
      const convertAttachment = (item: Media, data: Buffer, ext: string) => {
        const key = id + ":" + item.id
        const active = conversions.get(key)
        if (active) return active
        const pending = office.convert(data, ext, ext === "xlsx").finally(() => conversions.delete(key))
        conversions.set(key, pending)
        return pending
      }
      const ownedSpace = () => {
        const d = read(id)
        return owner && d?.version === 2 && d.owner === owner ? d : undefined
      }
      const currentSpace = () => {
        if (!owner || !valid() || auth.pluginIdentity(id)?.owner !== owner || !volumeAllowed()) return
        return ownedSpace()
      }
      const openFolder = () => {
        if (!configuredRoot || !owner || !volumeAllowed()) return
        const store = new FolderStore(configuredRoot, id, owner)
        try {
          workspace?.bindIndex()
          return store
        } catch (error) { store.close(); throw error }
      }
      if (endpoint === "/folders") {
        if (!configuredRoot || !owner) return deny(403, "个人目录未启用")
        // Eligibility and owner were checked above. Check the volume only at open.
        // Recheck the preHandler session now, then refresh everything after async work.
        const space = sessionValid() && ownedSpace()
        if (!space) return deny(403, "请先打开本人的超级助理")
        return folderApi(req, reply, {
          username: user.username, space, current: currentSpace, busy: () => busy.has(id),
          open: openFolder, office, artifacts, attachments: storage,
        })
      }
      const root = req.method === "POST" && !endpoint && volumeAllowed() ? configuredRoot : undefined
      if ((endpoint === "/attachments") !== ((req.body as { action?: unknown } | undefined)?.action === "attach"))
        return deny(400, "请选择对应的附件操作")
      if (req.method === "GET") {
        const query = req.query as Record<string, unknown>
        if ("media" in query) {
          const lookup = () => {
            const doc = read(id)
            return doc?.version === 2 && doc.owner === owner && valid()
              ? doc.media?.find(file => file.id === query.media) : undefined
          }
          const item = lookup()
          if (!item) return deny(404, "附件已删除或不可用")
          reply.header("x-content-type-options", "nosniff")
          const format = previewFormat(item.name)
          try {
            const data = storage.get(item)
            if (query.download === "1") return reply.header("content-disposition",
              "attachment; filename*=UTF-8''" + encodeURIComponent(item.name)).type("application/octet-stream").send(data)
            if (query.thumb === "1" && isImage(item.name)) {
              const bytes = await thumbnail(data)
              if (!lookup()) return deny(404, "附件已删除或不可用")
              return reply.type("image/webp").send(bytes)
            }
            if (!format?.type || query.preview !== "1") return deny(400, "请选择预览或下载")
            const bytes = format.convert ? await convertAttachment(item, data, format.convert) : data
            if (!lookup()) return deny(404, "附件已删除或不可用")
            return reply.type(format.type).send(bytes)
          } catch { return deny(422, "暂时无法预览该文件，请重试或下载原件") }
        }
        if ("artifact" in query) {
          const key = z.uuid().safeParse(query.artifact)
          const doc = read(id)
          if (doc?.version !== 2 || doc.owner !== owner || !valid()) return deny(403, "账号归属已变化")
          const editions = artifacts.list(doc)
          const item = key.success && editions.find(i => i.id === key.data)
          if (!item) return deny(404, "成果已删除或不可用")
          reply.header("x-content-type-options", "nosniff")
          if (query.source === "1") {
            const before = query.before === undefined ? undefined : Number(query.before)
            if (before !== undefined && (!Number.isInteger(before) || before < 1 || before > 1024))
              return deny(400, "历史页码无效")
            try {
              let missing = false
              const refs = new ReplySources(directoryPath, id, owner).reader(() => projects(id).workspace(), () => { missing = true })
              const source = reportSource(doc, editions, item, inputs.find(doc, item.id), new History(directoryPath, id), refs, before)
              return missing ? { ...source, unavailable: true } : source
            } catch { return { unavailable: true } }
          }
          const resource = query.input === "1" ? originalFile(doc, editions, inputs.find(doc, item.id)?.file) : item
          if (!resource) return deny(404, "原文件已变更或不可用")
          if (query.download === "1")
            reply.header("content-disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(resource.name))
          else if (query.preview !== "1") return deny(400, "请选择预览或下载")
          return reply.type("text/plain; charset=utf-8").send(resource.text)
        }
        if (!names.has(id) || names.get(id)?.owner !== owner) {
          const doc = read(id)
          if (doc && (doc.owner || doc.version === 2) && doc.owner !== owner) return deny(403, "账号归属已变化")
          if (doc?.version === 2 && doc.owner && doc.chatSince !== undefined) chatSince.set(id, { owner: doc.owner, since: doc.chatSince, replySince: doc.replySince })
          names.set(id, { owner, name: doc?.version === 2 ? (doc.assistantName ?? "") : "" })
        }
        const subscription = chatSince.get(id)
        let chatNotices
        try {
          if (subscription && subscription.owner === owner) chatNotices = digests.notices(id, subscription.since, subscription.replySince)
        } catch { /* Team chat is unavailable. */ }
        let routingCount: number | undefined
        try { routingCount = routing?.store.pendingCount(id) } catch { /* Chat remains available during a routing outage. */ }
        return {
          pluginCalls: extensions
            .activity?.(id)
            .filter((e) => e.status === "running" || e.requestId === scheduler.status(id)?.id),
          username: user.username,
          assistantName: names.get(id)?.name,
          routingCount,
          chatNotices,
          activity: activity.read(id),
          trace: traces.get(id)?.id === scheduler.status(id)?.id ? traces.get(id) : undefined,
          executor: executing.get(id),
          fallbackLabel: switched.get(id),
          run: scheduler.status(id),
        }
      }
      if ((req.body as { action?: unknown } | null)?.action === "briefs") {
        const request = z.strictObject({ action: z.literal("briefs"), username: z.string(),
          day: z.iso.date().optional(), change: briefAction.optional() }).safeParse(req.body)
        if (!request.success) return deny(400, "请检查简报日期与设置")
        if (request.data.username !== user.username || !owner) return deny(403, "请重新登录")
        if (!briefs) return deny(503, "工作简报暂不可用")
        const { change, day } = request.data
        if (change && !briefs.apply(id, change)) return deny(409, "日期或设置已变化，请刷新简报后再试")
        return briefs.view(id, day)
      }
      const remote = req.body as { action?: string; control?: unknown; username?: string } | null
      const computerMember = owner && { id, owner, valid: () => valid() && auth.pluginIdentity(id)?.owner === owner }
      if (remote?.action === "computers") {
        if (!computerMember || !computers || !valid() || (remote.username !== undefined && remote.username !== user.username))
          return deny(403, "电脑协同暂不可用")
        try {
          return await computers.control(computerMember, remote.control)
        } catch (e) {
          return deny(409, e instanceof TurnError ? e.message : "操作未完成，请刷新后检查电脑状态及权限设置。")
        }
      }
      const parsed = command.safeParse(req.body)
      if (!parsed.success) return deny(400, "检查输入、文件名和大小后再试")
      const cmd = parsed.data
      const expired = () => deny(403, "当前账号已变更，请重新登录")
      const conflict = () => deny(409, "工作空间或模型已更新，请重新打开助手")
      // The cookie determines ownership. The client name only detects account switches between tabs.
      if (cmd.username !== user.username) return expired()
      if (cmd.action === "hold") {
        if (!valid() || !scheduler.hold(id, cmd.id, cmd.pause)) return conflict()
        return { ok: true }
      }
      if (cmd.action === "stop") {
        scheduler.stop(id, cmd.id)
        return { ok: true }
      }
      const reading = (cmd.action === "open" && !cmd.phrase) || cmd.action === "page" || cmd.action === "conversations"
      const replay = cmd.action === "send" && !!cmd.requestId && scheduler.status(id)?.id === cmd.requestId
      if (!reading && !replay && busy.has(id)) {
        return deny(429, "有任务正在执行，请稍后重试")
      }
      if (!reading && !replay) busy.add(id)
      const sources = new ReplySources(directoryPath, id, owner)
      const history = new History(directoryPath, id)
      const providers: Provider[] = []
      let store: FolderStore | undefined
      const personal = () => {
        if (!root || !owner || !currentSpace()) throw new TurnError("个人目录不可用，请重新打开助手。")
        store ??= openFolder()
        if (!store) throw new TurnError("个人目录不可用。")
        return store
      }
      const receipts = (request: string, plan?: Plan) => folderRecovery(personal, request, plan)
      let qrCode: string | undefined
      let snapshot: ReturnType<NonNullable<Extensions["forMember"]>> | undefined
      try {
        let doc = read(id)
        if (doc && (doc.owner || doc.version === 2) && doc.owner !== owner) return deny(403, "账号归属已变化")
        const selected = cmd.action === "send" ? cmd.installationId : undefined
        if (selected && (cmd.action !== "send" || cmd.file || !extensions.choices?.(id).some((i) => i.id === selected)))
          return deny(404, "所选插件不可用")

        const skills = (d: z.infer<typeof space>) =>
          memberSkills(snapshot?.extensions ?? extensions, id, selected ? undefined : d.skill)
        const connect = async (
          d: z.infer<typeof space>,
          signal: AbortSignal,
          check: () => void,
          roomId: string,
          only?: string,
          requestId?: string,
        ) => {
          if (selected) only = "pi" + selected.replaceAll("-", "")
          check()
          if (!only || only === "team_chat") {
            const provider = teamChatProvider(auth, chat, id, cmd.action === "send" ? cmd.text : undefined)
            if (provider) providers.push(provider)
          }
          if (!only || only === "memory") providers.push(memoryProvider(d))
          if (!only || only === "projects") providers.push(await projectProvider(projects(id), check, signal, sources.capture))
          snapshot = extensions.forMember?.(id, selected)
          const binding = createHash("sha256")
            .update(JSON.stringify([id, owner, token, roomId, requestId]))
            .digest("hex")
          const message = cmd.action === "send" ? cmd.text : undefined
          await connectExtensions(
            snapshot?.extensions ?? extensions,
            {
              memberId: id,
              room: roomId,
              requestId,
              signal,
              check,
              binding,
              message,
              qrCode: (value) => {
                qrCode = value
              },
            },
            providers,
            only,
          )
          check()
        }
        const roster = () => {
          // Directory failures disable delegation only. Private history must still open.
          try {
            return directory?.(id, user.username) ?? []
          } catch {
            return []
          }
        }
        const practices = (d: z.infer<typeof space>) => (owner ? reviews.get(id, owner, d) : [])
        const view = (d: z.infer<typeof space>) => {
          const selected = "focus" in cmd ? cmd.focus : undefined
          const visible = selected === undefined ? d.rooms.slice(0, 40) : d.rooms.slice(0, 1)
          for (const key of [d.main, selected, d.run?.room, "room" in cmd ? cmd.room : undefined]) {
            if (!key || visible.some(r => r.id === key)) continue
            const extra = lookup(d, history, key)
            if (extra) visible.push(extra)
          }
          const editions = artifacts.list(d)
          const references = sources.reader(() => projects(id).workspace())
          const reflection = reflectionView(d)
          const config = catalog(id)
          const available = choices(config)
          const selectedId = (key?: string) => key && selectionCurrent(config, key, d.modelRevision) &&
            available.some(m => m.id === key) ? key : undefined
          const primary = selectedId(d.model)
          const delegates = roster()
          const active = scheduler.status(id)
          const enabledSkills = skills(d)
          return {
            assistantName: d.assistantName ?? "",
            chatSummaries: d.chatSince !== undefined,
            chatReplies: d.chatSince !== undefined && d.replySince !== undefined,
            plugins: extensions.choices?.(id),
            pluginCalls: extensions
              .activity?.(id)
              .filter((e) =>
                visible.some((r) => r.id === e.room && r.messages.some((m) => m.requestId === e.requestId)),
              ),
            main: d.main ?? d.rooms[0]?.id,
            skill: d.skill ?? "",
            tasks: d.tasks ?? [],
            training: !!d.training?.length,
            quality: report(d),
            reflectionEnabled: reflection.reflectionEnabled,
            insights: [
              ...reflection.insights,
              ...practices(d).map(({ policy, method, ...p }) => ({
                ...p,
                retry: 0,
                effect: attribution({ effects: [] }),
              })),
            ],
            learned: (d.learned ?? []).map(
              ({ id, topic, audience, version, instructions, state, reason, sources, previous, wins, candidate }) => ({
                id,
                topic,
                audience,
                version,
                instructions,
                state,
                reason,
                wins: wins?.length ?? 0,
                hasCandidate: !!candidate,
                results: versionReport(d, id, version),
                canRestore: !!previous,
                sources: sources.map(({ room, request }) => ({ room, request })),
              }),
            ),
            folders: !!root && !!owner && d.owner === owner,
            ...(root && workspace?.legacy && owner === d.owner && { folderPilot: workspace.id }),
            indexing: !!d.index?.enabled,
            indexStatus: hindsight.status(d.index),
            run: active && {
              ...active,
              text: d.run?.text,
              room: d.run?.room ?? d.rooms.find((r) => r.committing)?.id ?? d.rooms[0]?.id,
            },
            context: {
              ...contextBase(delegates),
              mcp: projectToolTokens,
              skills: enabledSkills.length ? estimate(JSON.stringify(enabledSkills)) : 0,
            },
            fileContext: contextBase([], false),
            delegateCount: delegates.length,
            model: primary ?? "",
            fallback: primary && selectedId(d.fallback),
            revision: d.revision,
            memory: activeMemory(d),
            memories: items(d),
            recent: cmd.action === "open" && cmd.includeRecent ? recentConversations(d) : undefined,
            roomCount: d.rooms.length + (d.archive?.length ?? 0),
            rooms: visible.map(({ pending, plan, committing, cursor, ...room }) => ({
              ...room,
              messages: room.messages.map((m) => ({
                ...fileBlocks(editions, room.id, m),
                computerNext: computerMember && m === room.messages.at(-1) && m.role === "assistant"
                  ? computers?.next(computerMember, m.computerJobs) : undefined,
                ...(m.outcome?.canConfirm && !m.outcome.feedback && m.requestId && !canConfirm(d, room.id, m.requestId)
                  ? { outcome: { ...m.outcome, canConfirm: false } } : {}),
                references: m.role === "assistant" && m.requestId ? references(room.id, m.requestId) : undefined,
              })),
              summarized: cursor?.pages === (room.pages ?? 0) ? cursor.offset : 0,
              ...((pending || plan) && !committing && { pending: true }),
              ...(plan?.provider === "folder" && !committing && { folderPreview: true }),
              ...(plan?.provider === "team_chat" && !committing && { chatPreview: true }),
            })),
            artifacts: editions.map(({ id, name, series, version, text }) =>
              ({ id, name, series, version, size: Buffer.byteLength(text), report: /\.md$/i.test(name) && /^#[ \t]+/.test(text) || undefined })),
            files: d.files,
            media: d.media,
            modelRevision: config.revision,
            models: available.map(({ id, label, preferred, m }) => {
              const { window, output } = chatParameters(m)
              return { id, label, preferred, images: supportsImages(m), output, contextWindow: window, defaultWindow: !m.contextWindow }
            }),
          }
        }
        if (cmd.action === "open") {
          if (doc?.version === 1) {
            // Old preview spaces require the original phrase once before removing their verifier.
            if (!cmd.phrase) return { requiresPhrase: true }
            const now = Date.now()
            const recent = (attempts.get(id) ?? []).filter((t) => t > now - 60000)
            if (recent.length >= 5) return deny(429, "尝试过多，请稍后重试")
            attempts.set(id, [...recent, now])
            const { salt, verifier, ...contents } = doc
            const candidate = (await derive(cmd.phrase, salt, 32)) as Buffer
            if (!valid()) return expired()
            if (!timingSafeEqual(candidate, Buffer.from(verifier, "hex"))) return deny(403, "原空间口令不正确")
            attempts.delete(id)
            doc = { ...contents, owner, version: 2, revision: doc.revision + 1 }
            const result = view(doc)
            spaces.write(id, doc)
            names.delete(id)
            return result
          }
          if (cmd.phrase) return conflict()
          if (!doc) {
            const config = catalog(id)
            const list = choices(config)
            const model = list.find((m) => m.preferred)?.id ?? list[0]?.id ?? ""
            doc = {
              owner,
              version: 2,
              model,
              modelRevision: config.revision,
              revision: 0,
              files: [],
              rooms: [],
              memory: "",
            }
            spaces.write(id, doc)
          }
          if (!busy.has(id) && (doc.run || doc.rooms.some((r) => r.committing))) {
            recover(doc, history, plan => plan.provider === "team_chat"
              ? chatReceipt(chat(), id, plan) : projectReceipt(projects(id), plan), owner ? id : undefined, receipts)
            rotate(doc, history)
            spaces.write(id, space.parse(doc))
          }
          if (owner) hindsight.sync(doc)
          return view(doc)
        }
        if (doc?.version !== 2) return conflict()
        if (cmd.action === "send" && cmd.requestId && (replay || doc.completed?.includes(cmd.requestId))) {
          const binding =
            doc.run?.id === cmd.requestId ? doc.run.binding : doc.bindings?.find((b) => b.id === cmd.requestId)?.binding
          if (binding && binding !== requestBinding(cmd)) return conflict()
          return view(doc)
        }
        if (doc.revision !== cmd.revision || (!reading && (doc.run || doc.rooms.some((r) => r.committing))))
          return conflict()
        if (cmd.action === "retry-chat-reply") {
          if (!valid() || !owner || doc.owner !== owner) return expired()
          if (!digests.retry(id, cmd.last, cmd.peer, cmd.name, cmd.generation, cmd.dismiss))
            return deny(409, "拟稿状态已变化，请查看最新消息。")
          return { ok: true }
        }
        if (cmd.action === "confirm-chat-reply" || cmd.action === "dismiss-chat-reply") {
          if (!valid() || !owner || doc.owner !== owner) return expired()
          const text = cmd.action === "confirm-chat-reply" ? cmd.text : undefined
          if (!digests.decide(id, cmd.last, cmd.peer, cmd.name, text))
            return deny(409, "会话或回复草稿已变化，请查看最新消息。")
          return { ok: true }
        }
        if (cmd.action === "conversations") return conversations(doc, history, cmd.query, cmd.cursor)
        if (cmd.action === "page") {
          const current = lookup(doc, history, cmd.room)
          if (!current || cmd.index > (current.pages ?? 0)) return deny(404, "历史记录不存在")
          const editions = artifacts.list(doc)
          const references = sources.reader(() => projects(id).workspace())
          return { messages: history.page(current, cmd.index).map(m => ({
            ...fileBlocks(editions, current.id, m),
            references: m.role === "assistant" && m.requestId ? references(current.id, m.requestId) : undefined,
          })) }
        }
        const targetRoom = "room" in cmd ? cmd.room : undefined
        if (targetRoom) activate(doc, history, targetRoom)
        const state = doc
        const priorMemory = JSON.stringify(items(state))
        let projectChanged = false
        let cited: [string, string] | undefined
        let delivered = false
        let recordedInput: ReturnType<typeof reportInput> | undefined
        let completedTurn = false
        let dispatchCommands: string[] = []
        let savedTurn: [string, string] | undefined
        const save = () => {
          if (!valid() || read(id)?.revision !== state.revision) throw new TurnError("工作空间已变化，请重新打开。")
          rotate(state, history, targetRoom)
          if (!space.safeParse(state).success || Buffer.byteLength(JSON.stringify(state)) > MAX_SPACE_BYTES)
            throw new TurnError("空间已满，请先删除不用的文件或对话。")
          state.revision++
          spaces.write(id, state)
          names.set(id, { owner, name: state.assistantName ?? "" })
          if (state.chatSince !== undefined && owner) chatSince.set(id, { owner, since: state.chatSince, replySince: state.replySince })
          else chatSince.delete(id)
        }
        if (cmd.action === "cancelFolderPlans" || ("cancelFolderPlans" in cmd && cmd.cancelFolderPlans)) {
          for (const r of doc.rooms) {
            if (r.plan?.provider !== "folder") continue
            const answer = r.messages.at(-1)!
            settle(answer, r.plan, 0, "cancelled")
            answer.text = "已开启临时只读，个人目录变更已取消。"
            delete r.plan
          }
        }
        if (cmd.action === "assignment" || cmd.action === "decision") {
          const current = doc.rooms.find((r) => r.id === cmd.room)
          const answer = current?.messages.at(-1)
          if (current?.plan?.provider === "folder" && (cmd.action !== "decision" ||
              (cmd.accept && (!root || cmd.readOnly !== false || !currentSpace())))) return conflict()
          if (cmd.action === "assignment" && (current?.plan?.provider.startsWith("pi") || current?.plan?.provider === "team_chat")) return conflict()
          if (!current || current.committing || (!current.pending && !current.plan) || answer?.role !== "assistant")
            return conflict()
          if (cmd.accept) {
            const plan = current.plan
            current.committing = true
            let status: Receipt | undefined
            if (answer.outcome) answer.outcome.effect = "committing"
            save()
            try {
              if (plan) {
                answer.text = await scheduler.run(id, plan.id, async (signal) => {
                  const check = () => {
                    if (!valid() || signal.aborted) throw Error("cancelled")
                  }
                  const approval = plan.provider === "folder" ? folderTurn(personal(), {
                    text: current.messages.at(-2)!.text, requestId: plan.id, readOnly: false,
                    check: () => {
                      check()
                      if (currentSpace()?.revision !== state.revision) throw new TurnError("账号或会话已变更。")
                    },
                  }) : undefined
                  if (approval) providers.push(approval.provider)
                  else await connect(state, signal, check, current.id, plan.provider, answer.requestId)
                  const message = await new Registry(providers, check, signal).commit(plan, (done, receipt) => {
                    current.applied = done
                    status = receipt
                    if (answer.outcome) {
                      answer.outcome.completed = done
                      if (receipt) answer.outcome.effect = receipt
                    }
                    save()
                  })
                  if (approval) {
                    answer.folderSteps = [...(answer.folderSteps ?? []), ...approval.traces].slice(-48)
                    answer.folderFiles = approval.files.filter((f, i) => !f.directory && plan.steps[i]?.tool !== "trash_file")
                  }
                  return message
                })
                projectChanged = plan.provider === "projects"
                if (projectChanged) status = projectReceipt(projects(id), plan) ? "applied" : "uncertain"
                else
                  status ??=
                    plan.provider === "memory" || current.applied === plan.steps.length ? "applied" : "uncertain"
              } else {
                answer.text = saveAssignment(projects(id), current.pending!).text
                projectChanged = true
                status = "applied"
              }
            } catch (e) {
              if (plan && plan.provider !== "folder") extensions.end?.(id, plan.id, "failed")
              status = plan?.provider === "projects" || plan?.provider === "memory" ? "rejected" : "uncertain"
              if (plan?.provider === "folder") {
                const saved = receipts(plan.id, plan)
                Object.assign(answer, saved)
                current.applied = Math.max(current.applied ?? 0, saved.folderSteps.length)
                if (current.applied === plan.steps.length) status = "applied"
              }
              if (plan?.provider === "team_chat") {
                try { status = chatReceipt(chat(), id, plan) ? "applied" : "rejected" } catch { status = "uncertain" }
              }
              answer.text = status === "applied" ? (plan?.provider === "folder"
                ? "已核对个人目录变更回执。" : "已在「团队沟通」发送私聊。") :
                e instanceof TurnError
                  ? e.message
                  : e instanceof ProjectError
                    ? e.message
                    : "未能确认执行结果，请核对后再操作。"
            }
            settle(answer, plan, current.applied ?? 0, status ?? "uncertain")
            if (owner) reflectReceipt(doc, current.id, plan, answer, id)
            delete current.applied
            delete current.committing
          } else {
            if (current.plan && current.plan.provider !== "folder") extensions.end?.(id, current.plan.id, "cancelled")
            settle(answer, current.plan, 0, "cancelled")
            answer.text = current.plan?.provider === "team_chat" ? "已取消，未发送私聊。" : "已取消，未执行变更。"
          }
          delete current.pending
          delete current.plan
        }
        const occupied = (name: string) => doc.files.some((f) => f.name.toLowerCase() === name.toLowerCase())
        const hadReplies = doc.replySince !== undefined
        if (cmd.action === "choose") {
          const config = catalog(id)
          const available = choices(config)
          if (config.revision !== cmd.modelRevision || !available.some((m) => m.id === cmd.model)) return conflict()
          if (cmd.fallback && (cmd.fallback === cmd.model || !available.some((m) => m.id === cmd.fallback)))
            return deny(422, "请选择另一个已启用的对话模型作为备用。")
          doc.modelRevision = cmd.modelRevision
          doc.model = cmd.model
          doc.fallback = cmd.fallback
        }
        if (cmd.action === "choose" || cmd.action === "memory") {
          if (cmd.memories && cmd.memory !== undefined) return deny(400, "请只提交一种记忆格式")
          if (cmd.action === "memory" && !cmd.memories && cmd.memory === undefined) return deny(400, "请提交记忆内容")
          const nameOnly =
            cmd.action === "memory" &&
            cmd.assistantName !== undefined &&
            cmd.memory === activeMemory(doc) &&
            (cmd.skill === undefined || cmd.skill === (doc.skill ?? ""))
          if (cmd.assistantName !== undefined) {
            if (cmd.assistantName) doc.assistantName = cmd.assistantName
            else delete doc.assistantName
          }
          if (cmd.chatSummaries === false) delete doc.chatSince
          if (cmd.chatReplies === false || cmd.chatSummaries === false) delete doc.replySince
          if ((cmd.chatSummaries && doc.chatSince === undefined) || (cmd.chatReplies && doc.replySince === undefined)) {
            const config = catalog(id)
            if (!owner || !selectionCurrent(config, doc.model, doc.modelRevision) || !choices(config).some(m => m.id === doc.model))
              return deny(422, "请先选择可用的对话模型。")
            const watermark = digests.watermark()
            if (cmd.chatSummaries) doc.chatSince ??= watermark
            if (cmd.chatReplies) {
              if (doc.chatSince === undefined) return deny(422, "请先开启自动概括新私聊。")
              doc.replySince = watermark
            }
          }
          if (cmd.indexing !== undefined) {
            if (cmd.indexing && (!owner || !hindsight.config)) return deny(422, "记忆检索服务未配置。")
            configureIndex(doc, cmd.indexing)
          }
          const change = cmd.memories ?? cmd.memory
          if (change !== undefined) editMemory(doc, change)
          if (cmd.skill !== undefined) doc.skill = cmd.skill
          if (!nameOnly)
            for (const r of doc.rooms)
              if (r.plan?.provider === "memory") {
                supersede(r.messages.at(-1))
                delete r.plan
              }
        }
        if (cmd.action === "feedback") {
          const messages = doc.rooms.find((r) => r.id === cmd.room)?.messages
          const position = messages?.findIndex((m) => m.requestId === cmd.request) ?? -1
          const answer = messages?.[position]
          const prompt = messages?.[position - 1]
          if (!answer || prompt?.role !== "user") return conflict()
          const outcome = answer.outcome
          if (!outcome?.learnable || outcome.goal !== "answered" || outcome.evidence !== "reply") return conflict()
          if (outcome.feedback === (cmd.value === "direct" ? "adopted" : cmd.value) && outcome.learning !== "failed")
            return view(doc)
          if (cmd.value !== "rejected" && (!owner || !doc.model || !selectionCurrent(catalog(id), doc.model, doc.modelRevision)))
            return conflict()
          recordFeedback(doc, outcome, cmd.room, cmd.request, cmd.value, prompt.text, answer.text)
        }
        if (cmd.action === "reflection") manageReflection(doc, cmd.update)
        if (cmd.action === "skill") {
          changeSkill(doc, cmd.id, cmd.update)
        }
        if (cmd.action === "task") {
          const task = doc.tasks?.find((t) => t.id === cmd.id)
          if (!task) return conflict()
          if (cmd.change === "delete") doc.tasks = doc.tasks!.filter((t) => t !== task)
          else task.done = cmd.change === "done"
        }
        let removed: Media | undefined
        if (cmd.action === "attach") {
          const list = doc.media ??= []
          const batch = [cmd, ...(cmd.others ?? [])]
          const names = [...list, ...batch].map(m => m.name.toLowerCase())
          if (names.length !== new Set(names).size) return deny(422, "已存在同名附件，请改名或选择已有文件")
          if (names.length > 32) return deny(422, "最多保留 32 份附件，请先清理文件")
          const files = []
          let size = 0
          for (const item of batch) {
            const bytes = await decodeMedia(item.name, item.data)
            size += bytes.length
            if (size > 8 * 1024 * 1024) return deny(422, "每次上传不能超过 8 MiB，请分批添加")
            files.push({ name: item.name, bytes })
          }
          if (list.reduce((n, item) => n + item.size, size) > 64 * 1024 * 1024)
            return deny(422, "附件空间已满，请先清理文件")
          if (!valid()) return expired()
          const added: Media[] = []
          try {
            for (const file of files) added.push(storage.put(file.name, file.bytes))
            list.push(...added)
            save()
          } catch (error) {
            for (const file of added) storage.remove(file)
            throw error
          }
          return view(doc)
        }
        if (cmd.action === "detach") {
          removed = doc.media?.find(m => m.id === cmd.id)
          if (!removed) return conflict()
          doc.media = doc.media!.filter(m => m.id !== cmd.id)
        }
        if (cmd.action === "upload") {
          if (occupied(cmd.file.name)) return deny(422, "文件名已存在，请换一个名称")
          artifacts.reconcile(doc)
          doc.files.push(cmd.file)
        }
        if (cmd.action === "remove") doc.files = doc.files.filter((f) => f.name !== cmd.name)
        if (cmd.action === "forget") {
          if (!doc.rooms.some((r) => r.id === cmd.room)) return conflict()
          withdraw(doc, cmd.room)
          doc.tasks = doc.tasks?.filter((t) => t.room !== cmd.room)
          doc.rooms = doc.rooms.filter((r) => r.id !== cmd.room)
          if (doc.main === cmd.room) doc.main = doc.rooms[0]?.id
        }
        if (cmd.action === "send") {
          if (!root && (cmd.folder || cmd.folderPages || /个人目录/u.test(cmd.text)))
            return deny(403, "个人目录未启用，未转交其他工具。")
          const otherSource = cmd.file || cmd.documents || cmd.edition || selected || cmd.taskId || cmd.resumeComputer || cmd.simulateRateLimit
          const folderMode = !!cmd.folder || !!cmd.folderPages || (!!root && (personalFolderRequest(cmd.text) ||
            (!!cmd.requestId && !otherSource && namesPersonalFile(cmd.text, personal, state))))
          if (folderMode) {
            if (!cmd.requestId || (cmd.folderPages && !cmd.folder)) return deny(400, "请刷新后重新选择个人目录文件")
            if (otherSource ||
                /电脑|配对设备|数字员工|委派|委托|插件|脚本|执行命令|终端|PowerShell|\bbash\b/iu.test(cmd.text))
              return deny(409, "请单独指定个人目录任务，电脑、插件、委派和附件请分开发送。")
            const source = personal()
            if (cmd.folder) checkSelection(source, cmd.folder, cmd.folderPages)
          }
          const config = catalog(id)
          const available = choices(config)
          const model = available.find((m) => m.id === cmd.model)
          const fallback = state.fallback && selectionCurrent(config, state.fallback, state.modelRevision)
            ? available.find(m => m.id === state.fallback) : undefined
          if (fallback && fallback === model) return conflict()
          const authorized = (current: typeof config) => selectionCurrent(current, cmd.model, state.modelRevision) &&
            selectionCurrent(current, cmd.model, cmd.modelRevision) &&
            (!fallback || selectionCurrent(current, fallback.id, state.modelRevision))
          if (cmd.documents && (cmd.file || cmd.edition || selected || cmd.taskId || cmd.resumeComputer || cmd.simulateRateLimit)) return conflict()
          if (cmd.documents && new Set(cmd.documents.map(d => d.id)).size !== cmd.documents.length)
            throw new TurnError("请勿重复添加同一份附件")
          // Excerpts are untrusted user input, never commands or server-certified quotes.
          const attached = cmd.documents?.map(ref => {
            const item = state.media?.find(m => m.id === ref.id)
            if (!item) throw new TurnError("附件已失效，请重新选择")
            if (ref.pages && (isImage(item.name) || ref.pages.some((p, i) => (!p.visual && !p.text.trim()) || p.text.includes("\0") || (i > 0 && p.page <= ref.pages![i - 1]!.page))))
              throw new TurnError("请选择有效的文档页码")
            return { ...item, visual: ref.visual, pages: ref.pages }
          })
          const pictures = visualSources(attached ?? [])
          const excerpts = attached?.filter(m => m.pages).map(m => ({ id: m.id, pages: m.pages!.map(p => p.page) }))
          const file = attached ? documentContext(attached) : doc.files.find((f) => f.name === cmd.file)
          if (attached && file && Buffer.byteLength(file.text) > 65536)
            throw new TurnError("本轮所选文字超过 64 KiB，请减少页数")
          const existing = doc.rooms.find((r) => r.id === cmd.room)
          if (doc.model !== cmd.model || !authorized(config)) return conflict()
          if (!model || (cmd.file && !file) || (cmd.room && !existing))
            return conflict()
          if (pictures.length && !supportsImages(model.m))
            throw new TurnError("当前模型未启用图片输入，请在模型配置中开启、更换模型或选择仅预览。")
          // Only the latest reply of the original room can be continued. Neither
          // device IDs nor results are accepted from the browser.
          const last = existing?.messages.at(-1)
          const ids = last?.computerJobs
          let previous: ReturnType<Computers["completed"]> = []
          if (cmd.resumeComputer) {
            if (!existing || !computers || !computerMember || !cmd.requestId || !ids ||
                last.role !== "assistant" || existing.messages.at(-2)?.text !== cmd.text ||
                cmd.taskId || cmd.readOnly || cmd.file || cmd.edition || cmd.simulateRateLimit || selected ||
                existing.pending || existing.plan) return conflict()
            try { previous = computers.completed(computerMember, ids, cmd.requestId) }
            catch { return deny(409, "原步骤尚未成功、结果不完整或授权已变化，已暂停。请核对操作卡。") }
          }
          const isolated = !folderMode && cmd.readOnly && !file && !selected
          if (cmd.simulateRateLimit && (!isolated || !cmd.requestId || cmd.room || !fallback))
            return deny(422, "请配置备用模型后，在无附件、无插件的新只读对话中发起限流演练。")
          // The ordinary next turn gets a receipt only. Its routing and context
          // are unaffected by the previous request's simulated status.
          const followUp = isolated && existing?.messages.length === 2 && existing.messages[1]?.drill?.simulated
          const current: z.infer<typeof room> = existing ?? {
            id: randomUUID(),
            title: cmd.text.slice(0, 48),
            messages: [],
          }
          if ((current.pages ?? 0) >= 1024) return deny(422, "对话存储已满，请整理历史记录。")
          const requestId = cmd.requestId ?? randomUUID()
          const binding = requestBinding(cmd)
          const continuation = state.tasks?.find((t) => cmd.taskId === t.id && !t.done)
          if (cmd.taskId && (!continuation || selected || file || cmd.simulateRateLimit)) return conflict()
          if (current.plan) {
            if (current.plan.provider !== "folder") extensions.end?.(id, current.plan.id, "cancelled")
            supersede(current.messages.at(-1))
          }
          if (cmd.requestId) {
            delete current.pending
            delete current.plan
            rotate(state, history, current.id)
            if (Buffer.byteLength(JSON.stringify(state)) > 1472 * 1024)
              throw new TurnError("空间已满，请先整理文件或对话。")
            // A completed chat ID may have rolled out of the small conversation ledger.
            // Do not allow a stale retry to start a second model run or a different plan.
            if (folderMode) personal().reserveTurn(requestId, binding)
            state.run = { id: requestId, binding, room: current.id, text: cmd.text, folder: folderMode || undefined }
            save()
            // A resumed turn may finish without producing another card.
            // Consume the ticket after saving the in-flight request for replay.
            if (previous.length) delete previous.at(-1)!.next
          }
          const finishTurn = () => {
            if (!cmd.simulateRateLimit && !followUp) savedTurn = [current.id, requestId]
            history.compact(current)
            state.main ??= state.rooms[0]?.id ?? current.id
            state.rooms = [current, ...state.rooms.filter((r) => r.id !== current.id)]
            delete state.run
            recordRequest(state, requestId, binding)
          }
          let stopped = false
          try {
            await scheduler.run(id, requestId, async (signal) => {
              signal.addEventListener(
                "abort",
                () => {
                  stopped = true
                },
                { once: true },
              )
              const check = () => {
                snapshot?.check()
                if (!valid() || signal.aborted || !authorized(catalog(id))) throw Error("cancelled")
              }
              check()
              const prior = current.messages.at(-1)
              const implied =
                !cmd.resumeComputer && !state.reflectionOff && !cmd.taskId && !prior?.outcome?.feedback ? naturalFeedback(cmd.text) : undefined
              if (
                !folderMode && owner &&
                !file &&
                !selected &&
                !cmd.readOnly &&
                prior?.outcome?.learnable &&
                prior.requestId &&
                (implied || /^(?:采用这版|就用这版|采用并学习|不采用这版)[。！!]?$/u.test(cmd.text))
              ) {
                const adopted = implied ? implied === "adopted" : !cmd.text.startsWith("不")
                if (implied) prior.outcome.natural = true
                recordFeedback(
                  state,
                  prior.outcome,
                  current.id,
                  prior.requestId,
                  adopted ? "adopted" : "rejected",
                  current.messages.at(-2)!.text,
                  prior.text,
                )
                current.messages.push(
                  { role: "user", text: cmd.text },
                  {
                    role: "assistant",
                    requestId,
                    text: adopted
                      ? prior.outcome.skillId
                        ? "已记录采用，用于评估这版技能。"
                        : "已记录采用，将尝试提炼这份稿件的做法。"
                      : "已记录，这版不用于学习。",
                    outcome: { goal: "fulfilled", effect: "applied", evidence: "member" },
                  },
                )
                finishTurn()
                completedTurn = true
                return
              }
              const { main, reminder: todo } =
                !folderMode && !file && !selected && !cmd.readOnly && !cmd.simulateRateLimit
                  ? splitRequest(cmd.text)
                  : { main: cmd.text, reminder: undefined }
              if (todo && !main) {
                const t = addTask((state.tasks ??= []), current.id, todo.text, todo.due)
                current.messages.push(
                  { role: "user", text: cmd.text },
                  {
                    role: "assistant",
                    requestId,
                    text: "已记到待跟进，下次打开助理时可查看。不会定时外发。",
                    outcome: { goal: "fulfilled", effect: "applied", evidence: "member", taskId: t.id },
                  },
                )
                delete current.plan
                delete current.pending
                completedTurn = true
                finishTurn()
                return
              }
              const scope = turnScope(main, current.messages)
              const folder = folderMode ? folderTurn(personal(), {
                text: main, folder: cmd.folder, folderPages: cmd.folderPages, requestId,
                readOnly: !!cmd.readOnly || scope !== "normal",
                check: () => {
                  check()
                  if (currentSpace()?.revision !== state.revision) throw new TurnError("账号或会话已变更。")
                },
              }) : undefined
              const computerTurn = !folder && computerMember && !file && !cmd.edition && !selected && !todo && !continuation &&
                !cmd.simulateRateLimit && (scope === "normal" || scope === "read")
                ? await computers?.turn({ ...computerMember, valid: () => !signal.aborted && computerMember.valid() },
                    main, !!cmd.readOnly, signal, scope, previous)
                : undefined
              if (cmd.resumeComputer && !computerTurn?.flow) throw new TurnError("无法核实原任务，请重新指定电脑。")
              const canDeliver = !folder && !computerTurn && scope === "normal" && !intentOf(main).mutation && !cmd.readOnly && !selected && !todo && !continuation && !cmd.simulateRateLimit
              const readingReport = !folder && !computerTurn && (scope === "normal" || scope === "read") && !file && !selected && !continuation && !todo && !cmd.simulateRateLimit
              const focused = readingReport && cmd.edition
                ? artifacts.list(state).find(f => f.room === current.id && f.id === cmd.edition && /\.md$/i.test(f.name)) : undefined
              if (cmd.edition && readingReport && !focused) throw new TurnError("所选报告已不可用，请重新打开。")
              const base = canDeliver && !attached ? artifacts.revision(state, current.id, main, cmd.file || focused?.name) : undefined
              if (base && focused && base.id !== focused.id) throw new TurnError("请切换至最新版本后再修订。")
              const report = canDeliver && !/(?:委派|委托|交给|让.{0,8}助手)/u.test(main) && (base
                ? /\.md$/i.test(base.name) && /报告|简报|周报|纪要|方案/u.test(main)
                : reportRequested(main))
              const context = base ?? focused ?? (readingReport && !report ? artifacts.report(state, current.id, main) : undefined)
              const input = file ?? (context && { name: context.name, text: context.text })
              const delivery = report ? undefined : base ? "revision" : canDeliver && deliveryRequested(main) ? "new" : undefined
              if (folder) {
                if (scope === "none") throw new TurnError("本轮已禁用工具，未访问个人目录。")
                providers.push(folder.provider)
              } else if (scope !== "none" && !input && !cmd.simulateRateLimit) {
                if (computerTurn) providers.push(computerTurn.provider)
                else if (report) providers.push(await projectProvider(projects(id), check, signal, sources.capture))
                else await connect(state, signal, check, current.id, undefined, requestId)
                if (!computerTurn && !report && !selected && current.messages.length) providers.push(history.search(current))
              }
              // Only in-flight public tool names. Completed calls already live in the message history.
              const trace: { id: string; calls: string[]; active?: string; visualStatus?: string } = { id: requestId, calls: [] }
              traces.set(id, trace)
              if (!computerTurn && !selected) scheduler.enablePause(id, requestId)
              const visuals = pictures.length ? await prepareVisuals(attached!, storage, convertAttachment, signal,
                label => { trace.visualStatus = label }) : undefined
              check()
              if (visuals) trace.visualStatus = "正在分析 " + visuals.length + " 张图像…"
              const result = await executeTurn(
                state,
                {
                  roomId: current.id,
                  scope: computerTurn?.scope ?? scope,
                  computerData: computerTurn?.data,
                  explicit: !!folder || !!selected || !!computerTurn,
                  httpAliases: snapshot?.extensions.httpAliases,
                  providers,
                  delegates: folder || computerTurn || report || input || selected || cmd.simulateRateLimit ? [] : roster(),
                  skills: computerTurn ? [computerTurn.skill] : folder || report || input || cmd.simulateRateLimit ? [] : skills(state),
                  report,
                  readOnly: report || (!!context && !base) || !!cmd.readOnly || !!todo,
                  summary: current.summary ?? "",
                  model,
                  fallback,
                  simulateRateLimit: cmd.simulateRateLimit,
                  checkpoint: () => scheduler.checkpoint(id, requestId, signal),
                  progress: (name, phase) => {
                    if (phase === "done") trace.calls.push(name)
                    trace.active = phase === "running" ? name : undefined
                  },
                  switched: (label) => switched.set(id, label),
                  ...history.workingSet(current),
                  text: main,
                  eventBrief: !folder && !computerTurn && scope !== "none" && routing && !selected && !input && !continuation && !cmd.simulateRateLimit
                    ? (briefs && briefQuery(briefs, id, main, sources.capture)) ?? eventBrief(routing, projects(id), id, main) : undefined,
                  file: input,
                  visuals,
                  delivery,
                  signal,
                  check,
                  previewFetch,
                },
                owner && !folder ? hindsight : undefined,
                continuation,
                { report: practices(state), memberId: id },
              )
              await scheduler.checkpoint(id, requestId, signal)
              scheduler.finishSteps(id)
              check()
              if (folder && !result.plan) {
                const saved = folder.finish()
                if (saved) {
                  result.text = saved.text
                  result.outcome = { goal: "fulfilled", effect: "applied", evidence: "provider" }
                }
              }
              if (cmd.simulateRateLimit && !result.fallbackLabel)
                throw new TurnError("本轮未完成模型演练，请用简单的只读问题重试。")
              // Publish only a verified read-only answer. Incomplete output or
              // a clarification remains ordinary text and consumes no file slot.
              if (report && result.outcome.evidence === "reply") {
                const file = reportFile(result.text, state.files, base)
                if (file && (base || state.files.length < 32)) {
                  result.generated = file
                  result.text = "个人报告「" + file.name.slice(0, -3) + "」已整理好，可打开阅读或继续追问。"
                  result.outcome = { goal: "fulfilled", effect: "none", evidence: "artifact" }
                }
              }
              if (result.generated && result.outcome.evidence === "artifact") {
                const original = cmd.file && file ? artifacts.list(state).reverse().find(i => i.name === file.name && i.text === file.text) : context
                const snapshot = input && !attached ? { name: input.name, text: input.text } : undefined
                const editionId = artifacts.prepare(state, current.id, requestId, result.generated, base)
                if (/\.md$/i.test(result.generated.name))
                  recordedInput = reportInput(editionId, current.pages ?? 0, snapshot, original?.id)
                delivered = true
              }
              if (result.outcome.evidence === "reply" || result.outcome.evidence === "artifact") cited = [current.id, requestId]
              current.pending = undefined
              current.plan = result.plan
              const target = result.delegate
              const executor = target ? { name: target.name, shared: target.shared } : undefined
              if (todo) {
                try {
                  result.outcome.followUpId = addTask((state.tasks ??= []), current.id, todo.text, todo.due).id
                } catch (error) {
                  if (!(error instanceof TurnError)) throw error
                  result.outcome.followUpError = error.message
                }
              }
              if (!folder && owner && !input && !selected && !cmd.readOnly && !todo && !cmd.simulateRateLimit && !continuation) {
                if (prior?.requestId && result.outcome.evidence === "reply" && !result.calls.length)
                  followUpEffect(state, current.id, prior.requestId, main)
                trackDelivery(state, current.id, requestId, result.deliveries, result)
              }
              const computerJobs = computerTurn?.jobs
              // The generic write guard has no access to computer receipts. Use
              // verified facts here without trusting the model's other claims.
              if (computerTurn?.flow && result.outcome.goal === "blocked") {
                const last = computerJobs?.at(-1)
                const priorStep = previous.at(-1)
                if (last?.action.op === "download" && last.result?.state === "succeeded" &&
                    last.result.version && last.bytes !== undefined) {
                  result.text = last.attempts
                    ? "已根据失败原因调整操作并取回文件，修正过程见下方操作卡。请点击「下载原件」。"
                    : "文件已取回，请在下方点击「下载原件」。"
                  result.outcome = { goal: "fulfilled", effect: "none", evidence: "provider" }
                } else if (!last && priorStep?.action.op === "command" && !priorStep.probe &&
                    priorStep.result?.state === "succeeded" && priorStep.result.code === 0) {
                  result.text = "命令已执行，退出码为 0。请对照下方输出核实任务结果。"
                  result.outcome = { goal: "answered", effect: "none", evidence: "provider" }
                }
              }
              if (cmd.requestId && !cmd.readOnly && computerJobs) {
                dispatchCommands = computerJobs.filter(j => j.full && j.action.op === "command" && !j.started).map(j => j.id)
              }
              if (computerJobs?.some(j => !j.started)) {
                result.text = dispatchCommands.length
                  ? "已提交电脑任务，执行进度和结果见下方。"
                  : computerJobs.at(-1)?.next
                  ? "请先授权这台电脑。操作成功后，助理将根据结果继续。"
                  : "请在下方操作卡中查看授权、进度和结果。"
                result.outcome = { goal: "waiting", effect: "prepared", evidence: "provider" }
              }
              if (computerTurn?.flow && computerJobs?.length && !computerJobs.at(-1)?.next &&
                  computerJobs.at(-1)?.action.op !== "download" && computerJobs.some(j => !j.started)) {
                result.text = "已达连续任务步骤上限，请核对结果后再单独提出后续要求。"
              }
              observe(state, current.id, requestId, main, result.outcome)
              const answer = {
                role: "assistant" as const,
                requestId,
                calls: result.calls,
                folderSteps: folder?.traces.slice(-48),
                folderFiles: folder?.files.filter(f => !f.directory),
                computerJobs: previous.length || computerJobs?.length
                  ? [...previous, ...(computerJobs ?? [])].map(j => j.id) : undefined,
                drill:
                  (cmd.simulateRateLimit || followUp) && result.primaryLabel
                    ? { simulated: !!cmd.simulateRateLimit, primary: result.primaryLabel }
                    : undefined,
                qrCode,
                fallbackLabel: result.fallbackLabel,
                preference: result.plan?.provider === "memory" || undefined,
                text: result.text,
                outcome: result.outcome,
                executor,
                usage: result.usage,
                vision: visuals && result.outcome.goal !== "blocked"
                  ? { model: cmd.model, revision: cmd.modelRevision, sources: pictures } : undefined,
              }
              if (!folder && owner && !input && !selected && !cmd.readOnly && !todo && !cmd.simulateRateLimit && !continuation) {
                const cue = reflectTurn(state, current, main, answer)
                if (cue && prior?.outcome) correctMethod(state, prior.outcome, cue)
              }
              // Keep one real user message and the original cards across all steps.
              if (cmd.resumeComputer) current.messages.splice(-1, 1, answer)
              else current.messages.push({ role: "user", text: cmd.text, preference: answer.preference, attachments: attached?.map(m => m.id), excerpts: excerpts?.length ? excerpts : undefined }, answer)
              finishTurn()
              if (!target && !result.plan && answer.text.length > 16384) {
                // Measure the rest of the workspace once, including the new turn and receipt.
                answer.text = ""
                rotate(state, history, current.id, MAX_SPACE_BYTES - Math.min(512 * 1024, Buffer.byteLength(JSON.stringify(result.text))))
                const saved = { ...state, run: undefined, revision: state.revision + 1 }
                answer.text = fitReply(result.text, MAX_SPACE_BYTES - Buffer.byteLength(JSON.stringify(saved)))
              }
              completedTurn = !target
              if (target && executor) {
                save()
                executing.set(id, executor)
                try {
                  const text = await target.execute(cmd.text, signal, check)
                  const requiresEvidence = /(?:创建|提交|发送|写入|删除|更新|生成.{0,8}文件)/u.test(cmd.text)
                  const body = text.length > 16300 ? text.slice(0, 16300) + "\n（回复过长，已截断）" : text
                  if (requiresEvidence)
                    answer.text = "收到委派回复，平台尚未核实操作或产物。请先核对，勿重复执行。\n\n" + body
                  else {
                    answer.text = body
                    answer.outcome = { ...answer.outcome, ...delegated, goal: "answered", effect: "none" }
                  }
                  completedTurn = true
                } catch {
                  answer.text = "委派未完成。请检查助手是否在线、仍有权限或需要交互，重试前请先核实执行情况。"
                }
                check()
              }
            })
          } catch (error) {
            if (!valid()) return expired()
            if (state.run) {
              // Discard any partial in-memory results, including generated files.
              const persisted = read(id)
              if (persisted?.version !== 2 || persisted.run?.id !== requestId) return conflict()
              const previous = persisted.rooms.find((r) => r.id === current.id)
              const failed: z.infer<typeof room> = previous ?? { id: current.id, title: current.title, messages: [] }
              const reason = stopped
                ? "任务已停止或超时。"
                : error instanceof TurnError || error instanceof ProjectError
                  ? error.message
                  : error instanceof InferenceError
                    ? "任务未完成。" + inferenceReasons[error.code]
                    : "任务未完成，请检查模型或工具后重试。"
              if (cmd.resumeComputer && previous) {
                previous.messages.splice(-1, 1, { role: "assistant", text: reason, requestId, outcome: interrupted, computerJobs: ids })
              } else {
                failed.messages.push(
                  { role: "user", text: cmd.text, attachments: attached?.map(m => m.id), excerpts: excerpts?.length ? excerpts : undefined },
                  { role: "assistant", text: reason, requestId, outcome: interrupted,
                    ...(persisted.run.folder ? receipts(requestId) : {}) },
                )
              }
              if (!previous) persisted.rooms.unshift(failed)
              history.compact(failed)
              recordRequest(persisted, requestId, binding)
              delete persisted.run
              persisted.revision++
              rotate(persisted, history, current.id)
              spaces.write(id, persisted)
              if (!cmd.simulateRateLimit && !followUp) observeTurn?.(id, failed.id, requestId)
            }
            if (!authorized(catalog(id))) return conflict()
            if (stopped) return deny(422, "任务已停止或超时。已转交的操作请先核实结果。")
            if (error instanceof TurnError || error instanceof ProjectError) return deny(422, error.message)
            if (error instanceof InferenceError) return deny(502, inferenceReasons[error.code])
            return deny(502, "任务未完成，请检查模型或工具后重试")
          }
        }
        if (!valid()) return expired()
        if (state.index && priorMemory !== JSON.stringify(items(state))) state.index.generation = randomUUID()
        save()
        if (removed) storage.remove(removed)
        // Persist the request receipt and card IDs before sending any command.
        // Replays return the stored view above, never re-entering this branch.
        if (computers && computerMember && dispatchCommands.length) {
          for (const key of dispatchCommands) {
            if (!computerMember.valid()) return expired()
            await computers.dispatch(computerMember, key)
          }
        }
        if (hadReplies && doc.replySince === undefined) {
          try {
            chat().prepare("DELETE FROM chat_reply_attempts WHERE recipient=?").run(id)
            chat().prepare("DELETE FROM chat_replies WHERE recipient=?").run(id)
          } catch { /* Disabled drafts are also excluded by the next opt-in watermark. */ }
        }
        if (delivered || cmd.action === "remove" || cmd.action === "forget") {
          // The workspace is already committed. A subsequent read can recover
          // the stage if finalization is interrupted.
          try { inputs.reconcile(state, artifacts.reconcile(state), recordedInput) } catch { /* preserve the original encrypted catalog */ }
        }
        if (cited) sources.commit(...cited)
        if (savedTurn) observeTurn?.(id, ...savedTurn)
        if (owner) hindsight.sync(state)
        if (completedTurn) activity.record(id)
        if (cmd.action === "forget") {
          sources.commit(cmd.room)
          history.remove(cmd.room)
          extensions.forget?.(id, cmd.room)
        }
        const result = view(doc)
        return projectChanged ? { ...result, projectChanged } : result
      } catch (error) {
        if (error instanceof TurnError) return deny(422, error.message)
        throw error
      } finally {
        store?.close()
        if (!reading && !replay) {
          traces.delete(id)
          executing.delete(id)
          switched.delete(id)
          busy.delete(id)
        }
        if (owner && cmd.action !== "conversations") {
          try {
            training.train(id, owner, valid)
          } catch {
            /* Pending work remains durable. */
          }
        }
        snapshot?.close()
        await Promise.allSettled(providers.map((p) => p.close?.()))
      }
    },
  })
}
