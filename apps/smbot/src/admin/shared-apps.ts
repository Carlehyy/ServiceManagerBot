import type { MemberAvatarRef } from "./profile-avatar-contract.js"
import { defaultAppCategory, isAppCategory } from "./shared-app-categories.js"
import { parseWebPackage, WebPackageError } from "./shared-web-package.js"
import { WebLimitError } from "./shared-web-versions.js"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { AdminDeps } from "./routes.js"
import type { AuthService } from "./auth.js"
import {
  normalizeAppBasics,
  normalizeSharedAppInput,
  normalizeSharedAppRecordValues,
  SHARED_APP_RECORD_PAGE_MAX,
} from "./shared-apps-validation.js"
import { SharedAppsStore, type SharedApp, type SaveAppResult } from "./shared-apps-store.js"

const APP_BODY_LIMIT = 96 * 1024
const RECORD_BODY_LIMIT = 12 * 1024
const PUBLISH_BODY_LIMIT = 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MISSING = "轻量应用不存在或无权访问"
const UNKNOWN_OWNER_NAME = "平台成员"

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key)) && keys.every(key => Object.hasOwn(value, key))
}

function appView(app: SharedApp, userId: number, hasMyRecord: boolean, ownerDisplayName: string, avatarRef?: MemberAvatarRef) {
  return {
    id: app.id,
    kind: app.kind,
    ...(app.iconColor ? { iconColor: app.iconColor } : {}),
    ...(app.appIcon ? { appIcon: app.appIcon } : {}),
    category: app.category ?? defaultAppCategory(app.kind),
    name: app.name,
    description: app.description,
    fields: app.fields,
    published: app.published,
    revision: app.revision,
    ownedByMe: app.ownerId === userId,
    owner: { displayName: ownerDisplayName, avatarRef },
    hasMyRecord,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  }
}

type MemberNames = Pick<AuthService, "memberDisplayNames"> & Partial<Pick<AuthService, "memberAvatarRefs">>

function ownerNames(auth: MemberNames, ownerIds: Iterable<number>): Map<number, string> {
  try { return auth.memberDisplayNames(ownerIds) } catch { return new Map() }
}

function ownerNameOf(names: Map<number, string>, ownerId: number): string {
  return names.get(ownerId) ?? UNKNOWN_OWNER_NAME
}

function requireMember(req: FastifyRequest, reply: FastifyReply): { id: number } | null {
  const user = req.authUser
  if (!user) {
    reply.code(403).send({ ok: false, error: "请使用个人账号登录后访问轻量应用", code: "session_required" })
    return null
  }
  if (user.role !== "user") {
    reply.code(403).send({ ok: false, error: "轻量应用仅面向平台成员账号", code: "member_required" })
    return null
  }
  if (user.mustChangePassword) {
    reply.code(403).send({ ok: false, error: "请先修改初始密码，再使用轻量应用", code: "password_change_required" })
    return null
  }
  return { id: user.id }
}

function unavailable(reply: FastifyReply) {
  return reply.code(503).send({ ok: false, error: "轻量应用暂时不可用，请稍后重试", code: "shared_apps_unavailable" })
}

function missing(reply: FastifyReply) {
  return reply.code(404).send({ ok: false, error: MISSING, code: "shared_app_not_found" })
}

function canView(store: SharedAppsStore, app: SharedApp, userId: number): boolean {
  return app.published || app.ownerId === userId || (app.kind === "form" && store.hasRecordOwner(app.id, userId))
}

function isCapacityError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("数量已达上限")
}

const noStore = async (_req: FastifyRequest, reply: FastifyReply) => {
  reply.header("cache-control", "no-store")
}

export interface SharedAppsDeps {
  store: SharedAppsStore
  auth: MemberNames
}

/** 存储未装配时仍登记完整路由集合，避免不同方法得到 404 / 503 两种口径。 */
export function registerSharedAppUnavailableRoutes(app: FastifyInstance): void {
  const paths = [
    "/api/admin/shared-apps",
    "/api/admin/shared-apps/:id",
    "/api/admin/shared-apps/trash",
    "/api/admin/shared-apps/:id/trash",
    "/api/admin/shared-apps/:id/publish",
    "/api/admin/shared-apps/web",
    "/api/admin/shared-apps/:id/versions",
    "/api/admin/shared-apps/:id/download",
    "/api/admin/shared-apps/:id/page",
    "/api/admin/shared-apps/:id/icon",
    "/api/admin/shared-apps/:id/records",
    "/api/admin/shared-apps/:id/records/:recordId",
  ] as const
  for (const url of paths) {
    for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
      app.route({ method, url, onRequest: noStore, handler: async (_req, reply) => unavailable(reply) })
    }
  }
}

export function registerSharedAppRoutes(app: FastifyInstance, _deps: AdminDeps, { store, auth }: SharedAppsDeps): void {
  const view = (item: SharedApp, userId: number, hasMyRecord: boolean, names?: Map<number, string>, avatars = auth.memberAvatarRefs?.(userId)) =>
    ({
      ...appView(item, userId, hasMyRecord, ownerNameOf(names ?? ownerNames(auth, [item.ownerId]), item.ownerId), avatars?.get(item.ownerId)),
      ...(item.kind === "web" ? { web: store.web.summary(item, userId) } : {}),
    })

  const root = "/api/admin/shared-apps"
  const uploadOptions = { bodyLimit: 6 * 1024 * 1024, onRequest: noStore }
  const invalid = (reply: FastifyReply, error = "应用版本请求无效") =>
    reply.code(400).send({ ok: false, code: "invalid_web_app", error })
  const webFailure = (reply: FastifyReply, error: unknown) => {
    if (error instanceof WebPackageError) return invalid(reply, error.message)
    if (error instanceof WebLimitError || isCapacityError(error)) {
      return reply.code(409).send({ ok: false, code: "shared_app_limit", error: error instanceof WebLimitError ? error.message : "应用数量已达上限" })
    }
    return unavailable(reply)
  }

  app.delete<{ Params: { id: string } }>(`${root}/:id`, { bodyLimit: PUBLISH_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = req.body
    if (!UUID_RE.test(req.params.id) || !isObject(body) || !exactKeys(body, ["revision", "permanent"])
      || body.permanent !== true || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1) {
      return reply.code(400).send({ ok: false, error: "请刷新页面并重新确认删除", code: "invalid_shared_app" })
    }
    try {
      const result = store.deleteApp(member.id, req.params.id, body.revision)
      if (result === "missing") return missing(reply)
      if (result === "conflict") return reply.code(409).send({ ok: false, error: "应用已被修改，请刷新后重试", code: "revision_conflict" })
      return { ok: true }
    } catch { return unavailable(reply) }
  })

  app.get(`${root}/trash`, { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    try { return { items: store.listTrash(member.id) } }
    catch { return unavailable(reply) }
  })

  app.post<{ Params: { id: string } }>(`${root}/:id/trash`, { bodyLimit: PUBLISH_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = req.body
    if (!UUID_RE.test(req.params.id) || !isObject(body) || !exactKeys(body, ["revision", "action"])
      || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1
      || (body.action !== "restore" && body.action !== "purge")) {
      return reply.code(400).send({ ok: false, error: "操作已失效，请刷新后重试", code: "invalid_shared_app" })
    }
    try {
      const result = store.changeTrash(member.id, req.params.id, body.revision, body.action)
      if (result === "missing") return missing(reply)
      if (result === "conflict") return reply.code(409).send({ ok: false, error: "应用已被修改，请刷新后重试", code: "revision_conflict" })
      return { ok: true }
    } catch { return unavailable(reply) }
  })

  app.post(`${root}/web`, uploadOptions, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    try {
      if (!isObject(req.body)) return invalid(reply)
      const { category, ...pkg } = req.body
      if (category !== undefined && !isAppCategory(category)) return invalid(reply, "应用分类无效")
      const basics = normalizeAppBasics(req.body)
      const item = store.createWeb(member.id, basics ?? parseWebPackage(pkg), category)
      return { app: view(item, member.id, false) }
    } catch (error) { return webFailure(reply, error) }
  })

  type WebParams = { Params: { id: string } }
  app.get<WebParams>(`${root}/:id/versions`, { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    try {
      const item = store.get(req.params.id)
      if (!item || item.kind !== "web" || item.ownerId !== member.id) return missing(reply)
      return { app: view(item, member.id, false), versions: store.web.list(item.id) }
    } catch { return unavailable(reply) }
  })

  app.post<WebParams>(`${root}/:id/versions`, uploadOptions, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = req.body
    if (!isObject(body) || !UUID_RE.test(req.params.id) || typeof body.revision !== "number"
      || !Number.isSafeInteger(body.revision) || body.revision < 1) return invalid(reply)
    try {
      const item = store.get(req.params.id)
      if (!item || item.kind !== "web" || item.ownerId !== member.id) return missing(reply)
      let action: Parameters<SharedAppsStore["changeWeb"]>[3]
      if (body.type === "upload" && exactKeys(body, ["type", "revision", "pkg"])) {
        action = { type: "upload", pkg: parseWebPackage(body.pkg) }
      } else if ((body.type === "activate" || body.type === "remove") && exactKeys(body, ["type", "revision", "versionId"])
        && typeof body.versionId === "string" && UUID_RE.test(body.versionId)) {
        action = { type: body.type, versionId: body.versionId }
      } else return invalid(reply)
      const result = store.changeWeb(member.id, item.id, body.revision, action)
      if (result.kind === "missing") return missing(reply)
      if (result.kind === "conflict") return reply.code(409).send({ ok: false, error: "应用已被修改，请刷新后重试", code: "revision_conflict" })
      return { app: view(result.app, member.id, false) }
    } catch (error) { return webFailure(reply, error) }
  })

  // Send only verified data to the author. The client creates the ZIP locally.
  app.get<WebParams & { Querystring: { versionId?: string } }>(`${root}/:id/download`, { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    reply.header("x-content-type-options", "nosniff")
    const { versionId } = req.query
    if (!UUID_RE.test(req.params.id) || typeof versionId !== "string" || !UUID_RE.test(versionId)) return missing(reply)
    try {
      const item = store.get(req.params.id)
      if (!item || item.kind !== "web" || item.ownerId !== member.id) return missing(reply)
      const info = store.web.summary(item, member.id)
      if (!info || (versionId !== info.id && versionId !== info.draftId)) return missing(reply)
      const pkg = store.web.read(item.id, versionId)
      if (!pkg) return missing(reply)
      return { ...pkg, name: item.name, description: item.description }
    } catch { return unavailable(reply) }
  })

  // Never expose executable documents under the dashboard origin, even via a direct link.
  app.get<WebParams & { Querystring: { draft?: string } }>(`${root}/:id/page`, { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    reply.header("x-content-type-options", "nosniff")
    try {
      const item = store.get(req.params.id)
      if (!item || item.kind !== "web" || (item.ownerId !== member.id && !item.published)) return missing(reply)
      const info = store.web.summary(item, member.id)
      if (!info) return missing(reply)
      const draft = req.query.draft
      if (draft !== undefined && (!draft || draft !== info.draftId)) return missing(reply)
      const id = draft ?? info.id
      const pkg = store.web.read(item.id, id)
      if (!pkg) return missing(reply)
      return { id, name: item.name, html: pkg.html }
    } catch { return unavailable(reply) }
  })

  app.get<WebParams & { Querystring: { source?: string } }>(`${root}/:id/icon`, { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    try {
      const item = store.get(req.params.id)
      if (!item || (item.ownerId !== member.id && !item.published)) return missing(reply)
      let icon
      if (item.appIcon === "custom" && req.query.source !== "package") icon = store.customIcon(item.id)
      else {
        if (item.kind !== "web") return missing(reply)
        const info = store.web.summary(item, member.id)
        if (!info) return missing(reply)
        icon = store.web.icon(item.id, info.id)
      }
      if (!icon) return missing(reply)
      return reply.header("x-content-type-options", "nosniff").type("image/png").send(icon)
    } catch { return unavailable(reply) }
  })

  app.get("/api/admin/shared-apps", { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    try {
      const apps = store.list(member.id)
      const names = ownerNames(auth, apps.map(item => item.ownerId))
      const avatars = auth.memberAvatarRefs?.(member.id)
      return { canRestore: store.hasRecoverable(member.id), apps: apps.map(item => view(item, member.id, store.hasRecordOwner(item.id, member.id), names, avatars)) }
    } catch { return unavailable(reply) }
  })

  app.post("/api/admin/shared-apps", { bodyLimit: APP_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = normalizeSharedAppInput(req.body)
    if (!body) return reply.code(400).send({ ok: false, error: "应用信息或字段设置无效", code: "invalid_shared_app" })
    try {
      const item = store.create(member.id, body.name, body.description, body.fields, body.kind)
      return { app: view(item, member.id, false) }
    } catch (error) {
      return isCapacityError(error)
        ? reply.code(409).send({ ok: false, error: "轻量应用数量已达上限，请先清理旧应用", code: "shared_app_limit" })
        : unavailable(reply)
    }
  })

  app.get<{ Params: { id: string } }>("/api/admin/shared-apps/:id", { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    if (!UUID_RE.test(req.params.id)) return missing(reply)
    try {
      const item = store.get(req.params.id, member.id)
      if (!item || !canView(store, item, member.id)) return missing(reply)
      return { app: view(item, member.id, store.hasRecordOwner(item.id, member.id)) }
    } catch { return unavailable(reply) }
  })

  app.put<{ Params: { id: string } }>("/api/admin/shared-apps/:id", { bodyLimit: APP_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = req.body
    if (!UUID_RE.test(req.params.id) || !isObject(body)
      || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1) {
      return reply.code(400).send({ ok: false, error: "应用修改请求无效", code: "invalid_shared_app" })
    }
    try {
      const item = store.get(req.params.id)
      if (!item || item.ownerId !== member.id) return missing(reply)
      const { revision, ...changes } = body
      let result: SaveAppResult
      const basics = normalizeAppBasics(changes)
      if (basics) {
        result = store.updateAppBasics(member.id, item.id, revision, basics)
      } else if (exactKeys(changes, ["category"]) && isAppCategory(changes.category)) {
        result = store.categorize(member.id, item.id, revision, changes.category)
      } else {
        const update = normalizeSharedAppInput(changes, item.kind)
        if (!update) return reply.code(400).send({ ok: false, error: "应用信息或字段设置无效", code: "invalid_shared_app" })
        result = store.update(member.id, item.id, revision, update.name, update.description, update.fields)
      }
      if (result.kind === "missing") return missing(reply)
      if (result.kind === "conflict") return reply.code(409).send({ ok: false, error: "应用已被修改，请刷新后重试", code: "revision_conflict" })
      return { app: view(result.app, member.id, store.hasRecordOwner(result.app.id, member.id)) }
    } catch (error) { return webFailure(reply, error) }
  })

  app.post<{ Params: { id: string } }>("/api/admin/shared-apps/:id/publish", { bodyLimit: PUBLISH_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = req.body
    if (!UUID_RE.test(req.params.id) || !isObject(body) || !exactKeys(body, ["revision", "published"])
      || !Number.isSafeInteger(body.revision) || (body.revision as number) < 1 || typeof body.published !== "boolean") {
      return reply.code(400).send({ ok: false, error: "发布请求无效", code: "invalid_shared_app" })
    }
    try {
      const result = store.publish(member.id, req.params.id, body.revision as number, body.published)
      if (result.kind === "empty") return invalid(reply, "请先上传应用，再开启共享")
      if (result.kind === "missing") return missing(reply)
      if (result.kind === "conflict") return reply.code(409).send({ ok: false, error: "应用已被修改，请刷新后重试", code: "revision_conflict" })
      return { app: view(result.app, member.id, store.hasRecordOwner(result.app.id, member.id)) }
    } catch { return unavailable(reply) }
  })

  app.get<{ Params: { id: string }; Querystring: { offset?: string; limit?: string } }>("/api/admin/shared-apps/:id/records", { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    if (!UUID_RE.test(req.params.id)) return missing(reply)
    const offsetRaw = req.query.offset ?? "0"
    const limitRaw = req.query.limit ?? "20"
    if (!/^\d{1,9}$/.test(offsetRaw) || !/^\d{1,3}$/.test(limitRaw)) {
      return reply.code(400).send({ ok: false, error: "记录分页参数无效", code: "invalid_pagination" })
    }
    const offset = Number(offsetRaw)
    const limit = Number(limitRaw)
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit) || limit < 1 || limit > SHARED_APP_RECORD_PAGE_MAX) {
      return reply.code(400).send({ ok: false, error: "记录分页参数无效", code: "invalid_pagination" })
    }
    try {
      const item = store.get(req.params.id, member.id)
      if (!item || !canView(store, item, member.id)) return missing(reply)
      if (item.kind !== "form") return reply.code(400).send({ ok: false, error: "该轻量应用不支持记录", code: "shared_app_records_unsupported" })
      const ownOnly = !item.published && item.ownerId !== member.id
      const result = store.listRecords(item.id, offset, limit, ownOnly ? member.id : undefined)
      return {
        total: result.total,
        records: result.records.map(record => ({
          id: record.id, appId: record.appId, values: record.values, fields: record.fields,
          createdAt: record.createdAt, mine: record.ownerId === member.id,
        })),
      }
    } catch { return unavailable(reply) }
  })

  app.post<{ Params: { id: string } }>("/api/admin/shared-apps/:id/records", { bodyLimit: RECORD_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    if (!UUID_RE.test(req.params.id)) return missing(reply)
    const body = req.body
    if (!isObject(body) || !exactKeys(body, ["revision", "values"]) || !Number.isSafeInteger(body.revision)
      || (body.revision as number) < 1 || !isObject(body.values)) {
      return reply.code(400).send({ ok: false, error: "提交内容无效，请检查后重试", code: "invalid_record" })
    }
    try {
      const item = store.get(req.params.id)
      if (!item || (!item.published && item.ownerId !== member.id)) return missing(reply)
      if (item.kind !== "form") return reply.code(400).send({ ok: false, error: "该轻量应用不支持记录", code: "shared_app_records_unsupported" })
      if (item.revision !== body.revision) return reply.code(409).send({ ok: false, error: "应用字段已更新，请刷新后重试", code: "revision_conflict" })
      const values = normalizeSharedAppRecordValues(item, body.values, true)
      if (!values) return reply.code(400).send({ ok: false, error: "请填写有效的记录内容", code: "invalid_record" })
      const record = store.createRecord(item, member.id, values)
      return { record: {
        id: record.id, appId: record.appId, values: record.values, fields: record.fields,
        createdAt: record.createdAt, mine: true,
      } }
    } catch (error) {
      if (isCapacityError(error)) return reply.code(409).send({ ok: false, error: "记录数量已达上限，请联系应用创建者", code: "shared_app_record_limit" })
      if (error instanceof Error && error.message.includes("已更新")) {
        return reply.code(409).send({ ok: false, error: "应用字段已更新，请刷新后重试", code: "revision_conflict" })
      }
      return unavailable(reply)
    }
  })

  app.put<{ Params: { id: string; recordId: string } }>("/api/admin/shared-apps/:id/records/:recordId", { bodyLimit: RECORD_BODY_LIMIT, onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    const body = req.body
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(req.params.recordId) || !isObject(body) || !exactKeys(body, ["values"]) || !isObject(body.values)) {
      return reply.code(400).send({ ok: false, error: "记录修改请求无效", code: "invalid_record" })
    }
    try {
      const item = store.get(req.params.id, member.id)
      if (!item || !canView(store, item, member.id)) return missing(reply)
      if (item.kind !== "form") return reply.code(400).send({ ok: false, error: "该轻量应用不支持记录", code: "shared_app_records_unsupported" })
      const values = normalizeSharedAppRecordValues(item, body.values, true)
      if (!values) return reply.code(400).send({ ok: false, error: "请填写有效的记录内容", code: "invalid_record" })
      const record = store.updateRecord(member.id, item.id, req.params.recordId, values)
      if (!record) return reply.code(404).send({ ok: false, error: "记录不存在或无权修改", code: "shared_app_record_not_found" })
      return { record: {
        id: record.id, appId: record.appId, values: record.values, fields: record.fields,
        createdAt: record.createdAt, mine: true,
      } }
    } catch { return unavailable(reply) }
  })

  app.delete<{ Params: { id: string; recordId: string } }>("/api/admin/shared-apps/:id/records/:recordId", { onRequest: noStore }, async (req, reply) => {
    const member = requireMember(req, reply)
    if (!member) return
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(req.params.recordId)) return missing(reply)
    try {
      const item = store.get(req.params.id, member.id)
      if (!item || !canView(store, item, member.id)) return missing(reply)
      if (item.kind !== "form") return reply.code(400).send({ ok: false, error: "该轻量应用不支持记录", code: "shared_app_records_unsupported" })
      if (!store.deleteRecord(member.id, item.id, req.params.recordId)) return reply.code(404).send({ ok: false, error: "记录不存在或无权删除", code: "shared_app_record_not_found" })
      return { ok: true }
    } catch { return unavailable(reply) }
  })
}
