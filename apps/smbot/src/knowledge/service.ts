import { defaultCategory, type LibraryCategory } from "./category.js"
import type { QualityCommand } from "./quality.js"
import { matcher, normalizeQuery } from "./retrieval.js"
import { EmbeddedFigures } from "./figures.js"
import { setTimeout as delay } from "node:timers/promises"
import type { WikiAction } from "./wiki.js"
import { createHash } from "node:crypto"
import type { AuthService, AuthUser } from "../admin/auth.js"
import { active, infoRevision, leaveRevision, trashRevision, TRASH_RETENTION_MS, KnowledgeStore, KnowledgeStoreError, validCatalogPreferences, type Grant, type Library, type ReadyLibrary } from "./store.js"
import { UpstreamError, WEKNORA_MAX_DOCUMENTS, WEKNORA_MAX_SEARCH_HITS, type GalleryQuery, type KnowledgeUpstream, type UpstreamDocument } from "./upstream.js"

const WORKSPACE_TTL_MS = 60_000
const DELETE_GUARD_MS = 5 * 60_000

export const KNOWLEDGE_ERRORS = {
  login_required: [401, "请先登录"],
  session_required: [403, "知识治理仅支持网页登录会话"],
  password_change_required: [403, "请先修改初始密码"],
  role_required: [403, "当前账号不能访问此入口"],
  secure_transport_required: [403, "当前入口与知识治理配置不符，请核对平台访问地址"],
  origin_rejected: [403, "不允许跨站访问知识治理"],
  knowledge_unavailable: [503, "知识治理暂不可用，请稍后重试或联系平台维护人员"],
  not_found: [404, "资料或知识库不存在，或当前无权访问"],
  invalid_request: [400, "请求参数有误，请检查后再试"],
  preview_failed: [422, "预览转换失败，请检查文件是否损坏或加密，也可下载原件查看"],
  invalid_file: [400, "文件内容或名称不符合要求，请选择有效的 PDF、DOCX、XLSX、PPTX、TXT 或 Markdown 文件"],
  file_too_large: [413, "单个文件不能超过 10 MiB"],
  rate_limited: [429, "操作过于频繁，请稍后再试"],
  busy: [429, "当前操作较多，请稍后重试"],
  library_exists: [409, "知识库已存在，请刷新后查看"],
  library_pending: [409, "建库结果待核对，请勿重复创建，请联系平台维护人员"],
  library_limit: [409, "知识库数量已达上限，请联系平台维护人员"],
  document_limit: [409, "此知识库最多保存 50 份资料，请先清理不再使用的资料"],
  document_processing: [409, "资料正在解析，暂时不能调整目录，请等待解析完成后重试"],
  duplicate_file: [409, "此文件已在该库中，无需重复上传"],
  wiki_conflict: [409, "Wiki 页面或目录已变更，请核对版本、重名和目录内容"],
  revision_conflict: [409, "成员权限已更新，请刷新后再保存"],
} as const

export type KnowledgeErrorCode = keyof typeof KNOWLEDGE_ERRORS
export class KnowledgeError extends Error {
  constructor(readonly code: KnowledgeErrorCode) { super(code) }
}

export interface KnowledgeActor { user: AuthUser; session: string }
interface Access { row: ReadyLibrary; canManage: boolean }

// An upstream document is addressed only after re-listing this authorised library. No raw upstream ID is exposed.
const localDocumentId = (library: string, upstream: string) => createHash("sha256").update(`${library}\0${upstream}`).digest("hex")
const tagKey = (id: string, tag: string) => localDocumentId(id, "tag:" + tag)
const illustratedFile = (doc: UpstreamDocument) => !doc.web && !doc.manual && /\.(pdf|docx)$/i.test(doc.name)
const rebuildRevision = (id: string, doc: UpstreamDocument) =>
  localDocumentId(id, JSON.stringify(["reparse", doc.id, doc.updated, doc.status, doc.name, doc.size]))
const qualityRevision = (id: string, doc: UpstreamDocument) =>
  localDocumentId(id, JSON.stringify(["quality", doc.id, doc.updated, doc.status, doc.summary, doc.issue,
    doc.summaryBusy, doc.invalidMeta, Object.entries(doc.meta ?? {}).sort(([a], [b]) => a.localeCompare(b))]))
const idle = (doc: UpstreamDocument) => !doc.summaryBusy && ["completed", "failed", "cancelled"].includes(doc.status)
const figureKey = (id: string, doc: UpstreamDocument, ref: string) => localDocumentId(id, JSON.stringify(["figure", doc.id, ref]))
const inlineImage = /!\[([^\]\r\n]{0,200})\]\((resource:\/\/[\w-]{22})\)/g
const cleanExcerpt = (text: string) => text.replace(inlineImage, "[图片]").replace(/resource:\/\/[\w-]+/g, "[图片]")
const tagRevision = (id: string, doc: UpstreamDocument) =>
  localDocumentId(id, JSON.stringify([doc.id, (doc.tags ?? []).map(t => t.id).sort()]))
function conflict(): never { throw new KnowledgeError("revision_conflict") }
function notFound(): never { throw new KnowledgeError("not_found") }
function unavailable(): never { throw new KnowledgeError("knowledge_unavailable") }

interface ServiceOptions {
  store: KnowledgeStore
  upstream: KnowledgeUpstream | null
  auth: AuthService
  now?: () => number
}

export class KnowledgeService {
  private readonly now: () => number
  private readonly attempts = new Map<string, { count: number; until: number }>()
  private readonly figures = new EmbeddedFigures()
  // Reading a long article must not re-download 100 chunks per visible image.
  // Only store selectors for versioned pages, never bytes, raw text or access decisions.
  private readonly figurePages = new Map<string, { until: number; refs: Map<string, string> }>()
  // Optional per-document Wiki hints. Never cache access decisions, traces or document content.
  private readonly wikiHints = new Map<string, { checked: number; progress?: "pending" | "running" }>()
  private wikiReads = 0
  private readonly busyLibraries = new Set<string>()
  private readonly deleting = new Map<string, number>()
  private probing?: Promise<void>
  private workspaceUntil = 0
  private workspacePair?: string
  private operations = 0
  private buffered = 0

  constructor(private readonly options: ServiceOptions) { this.now = options.now ?? Date.now }
  get configured() { return this.options.upstream !== null }
  private get store() { return this.options.store }
  private get upstream() { return this.options.upstream ?? unavailable() }
  private get auth() { return this.options.auth }

  /** A separate shared budget covers buffering request bodies before the upload handler runs. */
  admitBuffer(): () => void {
    if (this.buffered >= 3) throw new KnowledgeError("busy")
    this.buffered++
    let released = false
    return () => { if (!released) { released = true; this.buffered-- } }
  }

  private charge(key: string, limit: number, window: number) {
    const now = this.now()
    let bucket = this.attempts.get(key)
    if (!bucket || bucket.until <= now) {
      for (const [k, item] of this.attempts) if (item.until <= now) this.attempts.delete(k)
      if (this.attempts.size >= 3000) throw new KnowledgeError("busy")
      bucket = { count: 0, until: now + window }
      this.attempts.set(key, bucket)
    }
    if (bucket.count >= limit) throw new KnowledgeError("rate_limited")
    bucket.count++
  }

  private actor(actor: KnowledgeActor) {
    const user = this.auth.userBySession(actor.session)
    if (user?.id !== actor.user.id) throw new KnowledgeError("login_required")
    if (user.mustChangePassword) throw new KnowledgeError("password_change_required")
    if (user.role !== actor.user.role) throw new KnowledgeError("role_required")
    return user
  }

  private member(actor: KnowledgeActor) {
    if (this.actor(actor).role !== "user") throw new KnowledgeError("role_required")
  }

  private admin(actor: KnowledgeActor) {
    if (this.actor(actor).role !== "admin") throw new KnowledgeError("role_required")
  }

  /** A read is rejected also on re-grant or downgrade while it was waiting on the upstream. */
  private authorize(actor: KnowledgeActor, id: string, write = false): Access {
    this.member(actor)
    const row = this.store.read().find((item) => item.id === id)
    if (!row?.upstreamId || !active(row)) return notFound()
    const ready = { ...row, upstreamId: row.upstreamId }
    if (row.kind === "private" && row.ownerId === actor.user.id) {
      return { row: ready, canManage: true }
    }
    const grant = row.grants.find((item) => item.userId === actor.user.id)
    if (!grant || (write && grant.access !== "manage")) return notFound()
    return { row: ready, canManage: grant.access === "manage" }
  }

  private recheck(actor: KnowledgeActor, access: Access, write = false) {
    const now = this.authorize(actor, access.row.id, write)
    const prior = access.row
    if (now.row.kind !== prior.kind || now.row.upstreamId !== prior.upstreamId
      || now.row.revision !== prior.revision) notFound()
  }

  prepareUpload(actor: KnowledgeActor, id: string, folder = "") {
    const access = this.authorize(actor, id, true)
    if (!this.configured) unavailable()
    this.charge(`upload:${actor.user.id}`, 20, 60_000)
    // Keep the proof from admission: a revocation and subsequent re-grant cannot revive a buffered upload.
    return (filename: string, content: Buffer) => this.upload(actor, access, filename, content, folder)
  }

  private async stats() {
    const up = this.upstream
    const [personal, shared] = await Promise.all([
      up.stats?.("private").catch(() => undefined),
      up.unified ? undefined : up.stats?.("shared").catch(() => undefined),
    ])
    return (row: Library) => (row.kind === "private" || up.unified ? personal : shared)?.get(row.upstreamId ?? "")
  }

  async list(actor: KnowledgeActor) {
    this.member(actor)
    const info = await this.operate(() => this.stats())
    this.member(actor)
    const registered = this.store.read().filter(row => row.upstreamId)
    const rows = registered.filter(active)
    const displayFields = (row: Library) => {
      const stats = info(row)
      return {
        category: row.kind === "private" ? row.category ?? defaultCategory : defaultCategory,
        ...(stats && { count: stats.count, updated: stats.updated, wikiEnabled: stats.wikiEnabled }),
      }
    }
    const owned = rows.flatMap(row => row.kind === "private" && row.ownerId === actor.user.id
      ? [{ ...displayFields(row), id: row.id, name: row.name, description: row.description, kind: "private",
        infoRevision: infoRevision(row), trashRevision: trashRevision(row), canManage: true, sharedCount: row.grants.length }] : [])
    const now = this.now()
    const trash = registered.flatMap(row => {
      if (row.kind !== "private" || row.ownerId !== actor.user.id || !row.deletedAt || row.purging) return []
      const expires = row.deletedAt + TRASH_RETENTION_MS
      if (now >= expires) return []
      return [{ ...displayFields(row), id: row.id, name: row.name, description: row.description, kind: "private",
        sharedCount: row.grants.length, trashRevision: trashRevision(row), expiresAt: new Date(expires).toISOString(),
        remainingDays: Math.ceil((expires - now) / 86400000) }]
    })
    const shared = rows.flatMap(row => {
      const grant = row.grants.find(g => g.userId === actor.user.id)
      return grant ? [{ ...displayFields(row), id: row.id, name: row.name, description: row.description, kind: "shared",
        leaveRevision: leaveRevision(row, actor.user.id), canManage: grant.access === "manage" }] : []
    })
    let preferences = null
    try {
      preferences = this.store.preferences(actor.user.id, new Set([...owned, ...shared].map(row => row.id)))
    } catch { /* The catalog remains available in session-only mode. */ }
    return { preferences, owned, shared, trash, private: owned.length ? { state: "ready", library: owned[0] } : { state: "unavailable" } }
  }

  saveCatalogPreferences(actor: KnowledgeActor, input: unknown) {
    this.member(actor)
    if (!validCatalogPreferences(input)) throw new KnowledgeError("invalid_request")
    // Also reject a stale tab if the browser's session has switched to another account.
    if (input.accountId !== actor.user.id) throw new KnowledgeError("role_required")
    this.charge("catalog:" + actor.user.id, 180, 60_000)
    const visible = new Set(this.store.read().filter(row => row.upstreamId && active(row) && (
      (row.kind === "private" && row.ownerId === actor.user.id) || row.grants.some(g => g.userId === actor.user.id)
    )).map(row => row.id))
    return this.store.savePreferences(input, visible)
  }

  async createPersonal(actor: KnowledgeActor, name: string, description: string, category?: LibraryCategory) {
    this.member(actor)
    this.charge("create:" + actor.user.id, 12, 60_000)
    return this.operate(async () => {
      this.member(actor)
      if (this.upstream.missingModel) unavailable()
      const row = this.store.reservePrivate(actor.user.id, name, description, category)
      await this.create(row)
      this.member(actor)
      return row.id
    })
  }

  updatePersonal(actor: KnowledgeActor, id: string, revision: string, name: string, description: string, category: LibraryCategory) {
    this.member(actor)
    this.store.updatePrivate(actor.user.id, id, revision, name, description, category)
  }

  movePersonal(actor: KnowledgeActor, id: string, revision: string, restore: boolean) {
    this.member(actor)
    this.charge("trash:" + actor.user.id, 30, 60_000)
    if (this.busyLibraries.has(id)) {
      const row = this.store.read().find(r => r.id === id)
      if (row?.kind !== "private" || row.ownerId !== actor.user.id) notFound()
      throw new KnowledgeError("busy")
    }
    this.store.movePrivate(actor.user.id, id, revision, restore, this.now())
  }

  async purgeExpired() {
    if (!this.configured) return
    const now = this.now()
    const expired = this.store.read().filter(row =>
      row.kind === "private" && row.deletedAt && now >= row.deletedAt + TRASH_RETENTION_MS)
    if (!expired.length) return
    this.workspaceUntil = 0
    await this.ensureWorkspaces()
    let failed = false
    for (const { id } of expired) {
      try {
        await this.operate(async () => {
          const kb = this.store.claimExpired(id, this.now())
          if (!kb) return
          await this.upstream.deletePrivateLibrary(kb, `SMBot-${id}`)
          this.store.finishPurge(id, kb)
        })
      } catch { failed = true }
    }
    if (failed) unavailable()
  }

  leaveSharing(actor: KnowledgeActor, id: string, revision: string) {
    const { row } = this.authorize(actor, id)
    const accountId = actor.user.id
    if (row.kind === "private" && row.ownerId === accountId) return notFound()
    if (leaveRevision(row, accountId) !== revision) throw new KnowledgeError("revision_conflict")
    const remaining = row.grants.filter(grant => grant.userId !== accountId)
    this.store.updateGrants(id, row.revision, remaining, row.kind === "private" ? row.ownerId : undefined)
    // 权限已撤销。独立偏好文件损坏时也不能阻止退出，目录仍按当前授权过滤。
    try { this.store.forgetStar(accountId, id) } catch { /* session-only preferences */ }
    return row.kind
  }

  sharing(actor: KnowledgeActor, id: string) {
    const { row } = this.authorize(actor, id)
    if (row.kind !== "private" || row.ownerId !== actor.user.id) return notFound()
    return { revision: row.revision, grants: row.grants, members: this.eligibleMembers().filter(m => m.id !== actor.user.id) }
  }

  share(actor: KnowledgeActor, id: string, revision: number, grants: Grant[]) {
    this.sharing(actor, id)
    this.validateMembers(grants)
    if (grants.some(g => g.userId === actor.user.id)) throw new KnowledgeError("invalid_request")
    this.store.updateGrants(id, revision, grants, actor.user.id)
  }

  async overview(actor: KnowledgeActor) {
    this.admin(actor)
    let connected = false
    let models
    let info: Awaited<ReturnType<KnowledgeService["stats"]>> | undefined
    try {
      this.workspaceUntil = 0
      await this.ensureWorkspaces()
      connected = true
      info = await this.stats()
      models = await this.upstream.models?.()
    } catch { /* Keep diagnostics available even with no upstream. */ }
    this.admin(actor)
    const rows = this.store.read().filter(active)
    const ready = rows.filter(row => row.upstreamId)
    const shared = ready.filter(row => row.kind === "shared" || row.grants.length).length
    const counts = ready.map(row => info?.(row)?.count)
    const documents = counts.includes(undefined) ? undefined : counts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
    // Only the primary workspace is relevant for models used by member-created libraries.
    const primary = ready.filter(row => row.kind === "private" || this.options.upstream?.unified)
    const bindings = {
      embedding: primary.some(row => info?.(row)?.embeddingBound),
      generation: primary.some(row => info?.(row)?.generationBound),
    }
    return { configured: this.configured, connected, models, bindings, documents, missingModel: this.options.upstream?.missingModel ?? true,
      total: ready.length, shared, personal: ready.length - shared, pending: rows.length - ready.length,
      participants: new Set(ready.flatMap(row => [...(row.kind === "private" ? [row.ownerId] : []), ...row.grants.map(g => g.userId)])).size }
  }

  listShared(actor: KnowledgeActor) {
    this.admin(actor)
    if (!this.configured) return unavailable()
    const members = this.eligibleMembers()
    const libraries = this.store.read().flatMap((row) => row.kind === "shared" ? [{
      id: row.id, name: row.name, description: row.description, kind: row.kind, revision: row.revision,
      state: row.upstreamId ? "ready" : "pending", grants: row.grants,
    }] : [])
    return { libraries, members }
  }

  private eligibleMembers() {
    return this.auth.listPlatformAccounts().filter((user) => user.role === "user" && user.enabled)
      .map(({ id, username, name }) => ({ id, username, name }))
  }

  private validateMembers(grants: Grant[]) {
    const ids = new Set(this.eligibleMembers().map((row) => row.id))
    if (grants.some((grant) => !ids.has(grant.userId))) throw new KnowledgeError("invalid_request")
  }

  private async ensureWorkspaces() {
    if (this.workspaceUntil > this.now()) return
    const upstream = this.upstream
    if (!upstream.workspaceOrigin || !upstream.probeWorkspace) return unavailable()
    if (!this.probing) {
      const probe = upstream.probeWorkspace.bind(upstream)
      this.probing = (async () => {
        const [personal, shared] = await Promise.all([probe("private"), upstream.unified ? null : probe("shared")])
        const pair = JSON.stringify([upstream.workspaceOrigin, personal, shared])
        if (personal === shared || (this.workspacePair && pair !== this.workspacePair)) return unavailable()
        this.store.bindWorkspace(createHash("sha256").update(pair).digest("hex"))
        this.workspacePair = pair
        this.workspaceUntil = this.now() + WORKSPACE_TTL_MS
      })().finally(() => { this.probing = undefined })
    }
    await this.probing
  }

  private async operate<T>(run: () => Promise<T>): Promise<T> {
    if (this.operations >= 6) throw new KnowledgeError("busy")
    this.operations++
    try {
      await this.ensureWorkspaces()
      return await run()
    } finally { this.operations-- }
  }

  private async create(row: Library) {
    let id: string
    try {
      // Opaque correlation marker; it contains no account ID, private title or shared library name.
      id = await this.upstream.createLibrary(row.kind, `SMBot-${row.id}`)
    } catch (error) {
      if (error instanceof UpstreamError && error.code === "creation_rejected") {
        this.store.cancelReservation(row.id)
        unavailable()
      }
      throw new KnowledgeError("library_pending")
    }
    // If writing the mapping fails, keep the already-written reservation rather than create twice.
    try { this.store.complete(row.id, id) }
    catch { throw new KnowledgeError("library_pending") }
  }

  async createShared(actor: KnowledgeActor, name: string, description: string, grants: Grant[]) {
    this.admin(actor)
    this.charge(`create:${actor.user.id}`, 12, 60_000)
    await this.operate(async () => {
      this.admin(actor)
      this.validateMembers(grants)
      if (this.upstream.missingSharedModel) unavailable()
      await this.create(this.store.reserveShared(name, description, grants))
      this.admin(actor)
    })
  }

  updateGrants(actor: KnowledgeActor, id: string, revision: number, grants: Grant[]) {
    this.admin(actor)
    this.validateMembers(grants)
    this.store.updateGrants(id, revision, grants)
  }

  private canAnalyzeImages(access: Access, doc: UpstreamDocument) {
    return access.canManage && !doc.summaryBusy && illustratedFile(doc)
      && doc.status === "completed" && !this.isDeleting(access.row.id, doc)
      && this.upstream.imageModelAvailable?.(access.row.kind) === true
  }

  // A library may have 50 active uploads. Sample the oldest hints first, without delaying
  // the authorized document list. Its next regular poll picks up the results.
  private refreshWikiHints(row: ReadyLibrary, docs: UpstreamDocument[]) {
    const upstream = this.upstream
    if (!upstream.timeline) return
    const now = this.now()
    const due = []
    for (const doc of docs) {
      const key = localDocumentId(row.id, doc.id)
      if (doc.status !== "finalizing" || !this.searchable(row.id, doc)) {
        this.wikiHints.delete(key)
        continue
      }
      const hint = this.wikiHints.get(key)
      if (!hint || now - hint.checked >= (hint.progress ? 30_000 : 12_000)) due.push({ doc, key, hint })
    }
    due.sort((a, b) => (a.hint?.checked ?? -1) - (b.hint?.checked ?? -1))
    for (const { doc, key, hint } of due) {
      if (this.wikiReads >= 3) break
      // While in flight, a second reader must not schedule a duplicate request.
      const entry = { checked: Infinity, progress: hint?.progress }
      this.wikiHints.delete(key)
      if (this.wikiHints.size >= 512) this.wikiHints.delete(this.wikiHints.keys().next().value!)
      this.wikiHints.set(key, entry)
      this.wikiReads++
      void upstream.timeline(row.kind, row.upstreamId, doc.id)
        .then(result => { entry.progress = result.wikiProgress })
        .catch(() => { entry.progress = undefined })
        .finally(() => { entry.checked = this.now(); this.wikiReads-- })
    }
  }

  async documents(actor: KnowledgeActor, id: string) {
    const access = this.authorize(actor, id)
    return await this.operate(async () => {
      const docs = await this.scopedDocuments(actor, access)
      this.refreshWikiHints(access.row, docs)
      return docs.map((doc) => ({ id: localDocumentId(id, doc.id),
        wikiProgress: doc.status === "finalizing" ? this.wikiHints.get(localDocumentId(id, doc.id))?.progress : undefined,
        name: doc.name, size: doc.size, updated: doc.updated, summary: doc.summary, web: doc.web, searchable: this.searchable(id, doc), manual: doc.manual, folder: doc.folder,
        tags: doc.tags?.map(t => ({ id: tagKey(id, t.id), name: t.name })), tagRevision: tagRevision(id, doc),
        ...(doc.meta ? { meta: doc.meta } : {}), ...(doc.invalidMeta ? { invalidMeta: true } : {}),
        ...(doc.summaryBusy ? { summaryBusy: true } : {}),
        ...(access.canManage && !this.isDeleting(id, doc) ? { qualityRevision: qualityRevision(id, doc) } : {}),
        ...(doc.issue ? { issue: doc.issue } : {}),
        ...(access.canManage && idle(doc) && !this.isDeleting(id, doc) ? { rebuildRevision: rebuildRevision(id, doc) } : {}),
        ...(this.canAnalyzeImages(access, doc) ? { canAnalyzeImages: true } : {}),
        status: this.isDeleting(id, doc) ? "deleting" : doc.status }))
    })
  }

  private async scopedDocuments(actor: KnowledgeActor, access: Access, write = false) {
    this.recheck(actor, access, write)
    const docs = await this.upstream.listDocuments(access.row.kind, access.row.upstreamId)
    this.recheck(actor, access, write)
    return docs
  }

  private isDeleting(id: string, doc: UpstreamDocument) {
    return doc.status === "deleting" || (this.deleting.get(localDocumentId(id, doc.id)) ?? 0) > this.now()
  }

  private findDocument(docs: UpstreamDocument[], id: string, documentId: string): UpstreamDocument {
    const doc = docs.find((doc) => localDocumentId(id, doc.id) === documentId)
    if (!doc || this.isDeleting(id, doc)) return notFound()
    return doc
  }

  private async writeInLibrary<T>(access: Access, run: () => Promise<T>): Promise<T> {
    if (this.busyLibraries.has(access.row.id)) throw new KnowledgeError("busy")
    this.busyLibraries.add(access.row.id)
    try { return await this.operate(run) }
    finally { this.busyLibraries.delete(access.row.id) }
  }

  private async upload(actor: KnowledgeActor, access: Access, filename: string, content: Buffer, folder: string) {
    this.recheck(actor, access, true)
    await this.writeInLibrary(access, async () => {
      const docs = await this.scopedDocuments(actor, access, true)
      if (docs.length >= WEKNORA_MAX_DOCUMENTS) throw new KnowledgeError("document_limit")
      this.recheck(actor, access, true)
      await this.upstream.uploadDocument(access.row.kind, access.row.upstreamId, filename, content, folder)
      this.recheck(actor, access, true)
    })
  }

  // WeKnora v0.9.1 can write the pre-move folder back when processing ends.
  // Wait only for the primary index, never for Wiki synthesis. Only reads retry.
  private async beforeFolderChange(actor: KnowledgeActor, access: Access,
    select: (docs: UpstreamDocument[]) => UpstreamDocument[]) {
    const pauses = [200, 500, 1000, 1500]
    for (;;) {
      const targets = select(await this.scopedDocuments(actor, access, true))
      if (targets.some(doc => doc.status === "unknown")) return unavailable()
      if (!targets.some(doc => doc.status === "pending" || doc.status === "processing")) return targets
      const pause = pauses.shift()
      if (!pause) throw new KnowledgeError("document_processing")
      await delay(pause)
    }
  }

  private movable(actor: KnowledgeActor, access: Access, documentId: string, previous: string) {
    return this.beforeFolderChange(actor, access, docs => {
      const doc = this.findDocument(docs, access.row.id, documentId)
      if ((doc.folder ?? "") !== previous) conflict()
      return [doc]
    })
  }

  async move(actor: KnowledgeActor, id: string, documentId: string, previous: string, folder: string) {
    const access = this.authorize(actor, id, true)
    this.charge("move:" + actor.user.id, 30, 60000)
    await this.writeInLibrary(access, async () => {
      const [doc] = await this.movable(actor, access, documentId, previous)
      if (!doc || !this.upstream.move) return unavailable()
      await this.upstream.move(access.row.kind, access.row.upstreamId, doc.id, folder)
      this.recheck(actor, access, true)
    })
  }

  private async scopedTags(actor: KnowledgeActor, access: Access, write = false) {
    this.recheck(actor, access, write)
    const { id, upstreamId, kind } = access.row
    const tags = await this.upstream.tags?.(kind, upstreamId)
    this.recheck(actor, access, write)
    if (!tags) return unavailable()
    return tags.map(tag => ({ ...tag, key: tagKey(id, tag.id) }))
  }

  async tags(actor: KnowledgeActor, id: string) {
    const access = this.authorize(actor, id)
    this.charge("tags:" + actor.user.id, 90, 60000)
    return this.operate(async () => (await this.scopedTags(actor, access)).map(({ key, name, used }) => ({ id: key, name, used })))
  }

  async changeTag(actor: KnowledgeActor, id: string, key: string, previous: string, name: string) {
    const access = this.authorize(actor, id, true)
    this.charge("tag-write:" + actor.user.id, 60, 60000)
    return this.writeInLibrary(access, async () => {
      const tags = await this.scopedTags(actor, access, true)
      const current = tags.find(t => t.key === key)
      if (key && (!current || current.name !== previous || (!name && current.used))) conflict()
      if (name && tags.some(t => t.key !== key && t.name === name)) conflict()
      if (!this.upstream.changeTag || (!key && tags.length >= 500)) return unavailable()
      const result = await this.upstream.changeTag(access.row.kind, access.row.upstreamId, current?.id, name || undefined)
      this.recheck(actor, access, true)
      return result ? { id: tagKey(id, result.id), name: result.name } : undefined
    })
  }

  async assignTags(actor: KnowledgeActor, id: string, documents: { id: string; revision: string }[], keys: string[],
    mode: "add" | "remove" | "replace") {
    const access = this.authorize(actor, id, true)
    this.charge("tag-write:" + actor.user.id, 60, 60000)
    await this.writeInLibrary(access, async () => {
      const tags = await this.scopedTags(actor, access, true)
      const selected = keys.map(key => tags.find(t => t.key === key)?.id ?? conflict())
      const docs = await this.scopedDocuments(actor, access, true)
      const updates: Record<string, string[]> = Object.create(null)
      for (const input of documents) {
        const doc = this.findDocument(docs, id, input.id)
        if (tagRevision(id, doc) !== input.revision) conflict()
        const previous = (doc.tags ?? []).map(t => t.id)
        updates[doc.id] = mode === "replace" ? selected : mode === "add" ? [...new Set([...previous, ...selected])]
          : previous.filter(tag => !selected.includes(tag))
      }
      if (!this.upstream.assignTags) return unavailable()
      await this.upstream.assignTags(access.row.kind, updates)
      this.recheck(actor, access, true)
    })
  }

  async renameFolder(actor: KnowledgeActor, id: string, from: string, to: string, count: number) {
    const access = this.authorize(actor, id, true)
    this.charge("move:" + actor.user.id, 30, 60000)
    await this.writeInLibrary(access, async () => {
      const under = (doc: UpstreamDocument, path: string) => doc.folder === path || doc.folder?.startsWith(path + "/")
      await this.beforeFolderChange(actor, access, docs => {
        const moving = docs.filter(doc => under(doc, from))
        if (moving.length !== count || docs.some(doc => under(doc, to)) || moving.some(doc => this.isDeleting(id, doc))) conflict()
        if (moving.some(doc => Array.from(to + doc.folder!.slice(from.length)).length > 240)) throw new KnowledgeError("invalid_request")
        return moving
      })
      const moved = await this.upstream.renameFolder?.(access.row.kind, access.row.upstreamId, from, to)
      this.recheck(actor, access, true)
      if (moved !== count) return unavailable()
    })
  }

  async graph(actor: KnowledgeActor, id: string, center: string, depth: number) {
    const access = this.authorize(actor, id)
    this.charge("wiki:" + actor.user.id, 90, 60000)
    return this.operate(async () => {
      this.recheck(actor, access)
      const graph = await this.upstream.graph?.(access.row.kind, access.row.upstreamId, center, depth)
      this.recheck(actor, access)
      return graph ?? unavailable()
    })
  }

  // Resolve provider handles only from a freshly authorised page. Neither a URL nor a
  // storage path is accepted from the browser, including for a previously viewed image.
  private async galleryPage(actor: KnowledgeActor, access: Access, query: GalleryQuery) {
    const { id, kind, upstreamId } = access.row
    const docs = await this.scopedDocuments(actor, access)
    const document = query.document ? this.findDocument(docs, id, query.document).id : undefined
    let data = await this.upstream.gallery?.(kind, upstreamId, { ...query, document })
    this.recheck(actor, access)
    if (!data) return unavailable()
    if (!data.total && !data.images.length && this.upstream.chunks && this.upstream.gallery) {
      // A filter miss must never bypass the native image index or its enabled flags.
      const all = query.keyword || query.enabled !== undefined
        ? await this.upstream.gallery(kind, upstreamId, { page: 1, keyword: "", order: "asc", document }) : data
      this.recheck(actor, access)
      if (!all.total && !all.images.length) {
        data = await this.figures.page(this.upstream, kind, upstreamId, docs.filter(doc => !this.isDeleting(id, doc)),
          { ...query, document }, this.now, () => this.recheck(actor, access))
        this.recheck(actor, access)
      }
    }
    const images = data.images.map(row => {
      const doc = docs.find(d => d.id === row.document)
      if (!doc || this.isDeleting(id, doc)) return unavailable()
      return { ...row, figure: figureKey(id, doc, row.url), id: localDocumentId(id, JSON.stringify(["image", row.id, doc.id, row.url])),
        document: localDocumentId(id, doc.id), source: doc.name }
    })
    return { images, total: data.total }
  }

  async gallery(actor: KnowledgeActor, id: string, query: GalleryQuery) {
    const access = this.authorize(actor, id)
    this.charge("gallery:" + actor.user.id, 90, 60000)
    return this.operate(async () => {
      const { images, total } = await this.galleryPage(actor, access, query)
      return { total, images: images.map(({ url: _url, ...item }) => item) }
    })
  }

  async image(actor: KnowledgeActor, id: string, query: GalleryQuery, key: string) {
    const access = this.authorize(actor, id)
    this.charge("image:" + actor.user.id, 240, 60000)
    return this.operate(async () => {
      const { images } = await this.galleryPage(actor, access, query)
      const image = images.find(item => item.id === key)
      if (!image) return conflict()
      const file = await this.upstream.image?.(access.row.kind, access.row.upstreamId, image.url)
      this.recheck(actor, access)
      return file ?? unavailable()
    })
  }

  async wikiAction(actor: KnowledgeActor, id: string, cmd: WikiAction) {
    const editor = cmd.action !== "folders" && cmd.action !== "stats"
    const access = this.authorize(actor, id, editor)
    this.charge("wiki:" + actor.user.id, 90, 60000)
    const run = async () => {
      const check = () => this.recheck(actor, access, editor)
      check()
      const result = await this.upstream.wikiAction?.(access.row.kind, access.row.upstreamId, cmd, check)
      check()
      return result ?? unavailable()
    }
    return editor && cmd.action !== "history" ? this.writeInLibrary(access, run) : this.operate(run)
  }

  async wiki(actor: KnowledgeActor, id: string, page: number, slug?: string) {
    const access = this.authorize(actor, id)
    this.charge("wiki:" + actor.user.id, 90, 60000)
    return this.operate(async () => {
      this.recheck(actor, access)
      const result = await this.upstream.wiki?.(access.row.kind, access.row.upstreamId, page, slug)
      this.recheck(actor, access)
      if (!result) return unavailable()
      return { ...result, pages: result.pages.map(p => ({ ...p, sources: p.sources.map(source => localDocumentId(id, source)) })) }
    })
  }

  async article(actor: KnowledgeActor, id: string, documentId: string, page: number) {
    const access = this.authorize(actor, id)
    return this.operate(async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access), id, documentId)
      const { kind, upstreamId } = access.row
      if (doc.manual) {
        const article = await this.upstream.article?.(kind, upstreamId, doc.id)
        this.recheck(actor, access)
        return article ?? unavailable()
      }
      const article = await this.upstream.chunks?.(kind, upstreamId, doc.id, page, illustratedFile(doc))
      this.recheck(actor, access)
      if (!article) return unavailable()
      if (!illustratedFile(doc)) return article
      const refs = new Map<string, string>()
      const project = (text: string) => cleanExcerpt(text.replace(inlineImage, (_, alt: string, ref: string) => {
        const key = figureKey(id, doc, ref)
        refs.set(key, ref)
        return "![" + alt + "](figure:" + key + ")"
      }))
      const blocks = article.blocks?.map(b => ({ kind: b.kind, text: b.kind === "text" ? project(b.text) : cleanExcerpt(b.text) }))
      const content = blocks ? blocks.map(b => b.text).join("\n\n") : project(article.content)
      if (doc.updated && refs.size && refs.size <= 500) {
        const key = rebuildRevision(id, doc) + ":" + page
        if (this.figurePages.size >= 100) this.figurePages.delete(this.figurePages.keys().next().value!)
        this.figurePages.set(key, { until: this.now() + 60_000, refs })
      }
      return { content, more: article.more, blocks }
    })
  }

  // A hash is only a selector. Re-resolve against this authorised document and page,
  // never let a browser supply a storage path or an external URL.
  async figure(actor: KnowledgeActor, id: string, documentId: string, page: number, figure: string) {
    const access = this.authorize(actor, id)
    this.charge("image:" + actor.user.id, 240, 60000)
    return this.operate(async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access), id, documentId)
      if (!illustratedFile(doc) || !["completed", "finalizing"].includes(doc.status)) return conflict()
      const { kind, upstreamId } = access.row
      const cached = this.figurePages.get(rebuildRevision(id, doc) + ":" + page)
      let ref = cached && cached.until > this.now() ? cached.refs.get(figure) : undefined
      if (!ref) {
        const article = await this.upstream.chunks?.(kind, upstreamId, doc.id, page, true)
        this.recheck(actor, access)
        if (!article) return unavailable()
        const text = article.blocks?.filter(b => b.kind === "text").map(b => b.text).join("\n") ?? article.content
        for (const m of text.matchAll(inlineImage)) {
          if (figureKey(id, doc, m[2]!) === figure) { ref = m[2]; break }
        }
      }
      if (!ref || this.isDeleting(id, doc)) return conflict()
      const image = await this.upstream.image?.(kind, upstreamId, ref)
      this.recheck(actor, access)
      if (this.isDeleting(id, doc)) return notFound()
      return image ?? unavailable()
    })
  }

  // A creation may succeed even when its subsequent move fails. Do not ask for a duplicate upload.
  private async place(actor: KnowledgeActor, access: Access, docId: string | void, folder: string) {
    this.recheck(actor, access, true)
    if (!folder) return {}
    if (!docId || !this.upstream.move) return { unfiled: true }
    try {
      await this.movable(actor, access, localDocumentId(access.row.id, docId), "")
      await this.upstream.move(access.row.kind, access.row.upstreamId, docId, folder)
    } catch {
      this.recheck(actor, access, true)
      return { unfiled: true }
    }
    this.recheck(actor, access, true)
    return {}
  }

  async quality(actor: KnowledgeActor, id: string, documentId: string, revision: string, command: QualityCommand) {
    const access = this.authorize(actor, id, true)
    this.charge("quality:" + actor.user.id, 20, 60000)
    await this.writeInLibrary(access, async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access, true), id, documentId)
      if (revision !== qualityRevision(id, doc) || (command.action === "cancel"
        ? !["pending", "processing", "finalizing"].includes(doc.status)
        : doc.status !== "completed" || doc.summaryBusy || (command.action === "metadata" && doc.invalidMeta))) return conflict()
      if (!this.upstream.quality) return unavailable()
      await this.upstream.quality(access.row.kind, access.row.upstreamId, doc.id, command)
      this.recheck(actor, access, true)
    })
  }

  async timeline(actor: KnowledgeActor, id: string, documentId: string, attempt?: number) {
    const access = this.authorize(actor, id)
    this.charge("timeline:" + actor.user.id, 45, 60000)
    return this.operate(async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access), id, documentId)
      if (!this.upstream.timeline) return unavailable()
      const result = await this.upstream.timeline(access.row.kind, access.row.upstreamId, doc.id, attempt)
      this.recheck(actor, access)
      if (this.isDeleting(id, doc)) return notFound()
      return result
    })
  }

  async reparse(actor: KnowledgeActor, id: string, documentId: string, images = false, revision?: string) {
    const access = this.authorize(actor, id, true)
    this.charge(`upload:${actor.user.id}`, 20, 60000)
    await this.writeInLibrary(access, async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access, true), id, documentId)
      if (!idle(doc) || (revision !== undefined && revision !== rebuildRevision(id, doc))
        || (images ? !this.canAnalyzeImages(access, doc) : doc.status === "completed" && !revision))
        throw new KnowledgeError("revision_conflict")
      if (!this.upstream.reparse) return unavailable()
      await this.upstream.reparse(access.row.kind, access.row.upstreamId, doc.id, images)
      this.recheck(actor, access, true)
    })
  }

  async importWeb(actor: KnowledgeActor, id: string, url: string, folder: string) {
    const access = this.authorize(actor, id, true)
    this.charge(`upload:${actor.user.id}`, 20, 60000)
    return this.writeInLibrary(access, async () => {
      const docs = await this.scopedDocuments(actor, access, true)
      if (docs.length >= WEKNORA_MAX_DOCUMENTS) throw new KnowledgeError("document_limit")
      if (!this.upstream.importWeb) return unavailable()
      const docId = await this.upstream.importWeb(access.row.kind, access.row.upstreamId, url)
      return this.place(actor, access, docId, folder)
    })
  }

  async publish(actor: KnowledgeActor, id: string, title: string, content: string, edit?: { documentId: string; revision: number }, folder = "") {
    const access = this.authorize(actor, id, true)
    this.charge("publish:" + actor.user.id, 30, 60000)
    return this.writeInLibrary(access, async () => {
      const docs = await this.scopedDocuments(actor, access, true)
      const row = access.row
      const doc = edit && this.findDocument(docs, id, edit.documentId)
      if (edit && doc) {
        if (!doc.manual) return notFound()
        const old = await this.upstream.article?.(row.kind, row.upstreamId, doc.id)
        if (old?.revision !== edit.revision) throw new KnowledgeError("revision_conflict")
      } else if (docs.length >= WEKNORA_MAX_DOCUMENTS) throw new KnowledgeError("document_limit")
      this.recheck(actor, access, true)
      if (!this.upstream.publish) return unavailable()
      const created = await this.upstream.publish(row.kind, row.upstreamId, title, content, doc?.id)
      return this.place(actor, access, created, edit ? "" : folder)
    })
  }

  private searchable(id: string, doc: UpstreamDocument) {
    return doc.enabled && (doc.status === "completed" || doc.status === "finalizing") && !this.isDeleting(id, doc)
  }

  // Explicit, bounded reads of authorized text only. No persistent copy or dependency on retrieval.
  async literal(actor: KnowledgeActor, id: string, query: string, cursor: string | undefined, page: number) {
    const access = this.authorize(actor, id)
    this.charge(`search:${actor.user.id}`, 30, 60_000)
    return this.operate(async () => {
      const { kind, upstreamId } = access.row
      const docs = (await this.scopedDocuments(actor, access)).filter(doc => this.searchable(id, doc))
      // Bind continuation to the exact ordered set so a changed list cannot silently skip documents.
      const snapshot = localDocumentId(id, JSON.stringify([query, docs.map(d => [d.id, d.size, d.name])]))
      const position = (doc: UpstreamDocument) => localDocumentId(snapshot, doc.id)
      let checked = cursor ? docs.findIndex(doc => position(doc) === cursor) : 0
      if (checked < 0) throw new KnowledgeError("revision_conflict")
      const results = []
      const needle = query.toLowerCase()
      for (let reads = 0; reads < 6 && checked < docs.length; reads++) {
        const doc = docs[checked]!
        this.recheck(actor, access)
        const text = doc.manual
          ? await this.upstream.article?.(kind, upstreamId, doc.id)
          : await this.upstream.chunks?.(kind, upstreamId, doc.id, page, illustratedFile(doc))
        this.recheck(actor, access)
        if (!text) return unavailable()
        if (this.isDeleting(id, doc)) return notFound()
        const source = illustratedFile(doc) ? cleanExcerpt(text.content) : text.content
        const index = source.toLowerCase().indexOf(needle)
        if (index >= 0) results.push({
          documentId: localDocumentId(id, doc.id), documentName: doc.name, part: page,
          excerpt: source.slice(Math.max(0, index - 90), index + query.length + 120),
        })
        if (index < 0 && "more" in text && text.more) page++
        else { checked++; page = 1 }
      }
      const next = docs[checked]
      return { results, checked, total: docs.length, next: next ? { cursor: position(next), page } : null }
    })
  }

  async search(actor: KnowledgeActor, id: string, query: string) {
    const access = this.authorize(actor, id)
    this.charge(`search:${actor.user.id}`, 30, 60_000)
    return await this.operate(async () => {
      this.recheck(actor, access)
      const { kind, upstreamId } = access.row
      const normalized = normalizeQuery(query)
      if (!normalized || normalized.length > 200) throw new KnowledgeError("invalid_request")
      const match = matcher(normalized)
      const hits = await this.upstream.search(kind, upstreamId, normalized)
      const docs = new Map((await this.scopedDocuments(actor, access)).map(doc => [doc.id, doc]))
      const available = [...docs.values()].filter(doc => this.searchable(id, doc))
      const results: Array<{ documentId: string; documentName: string; excerpt: string; rank: number }> = []
      const seen = new Set<string>()
      const collect = (doc: UpstreamDocument, raw: string, semantic = false) => {
        if (!this.searchable(id, doc)) return
        const text = cleanExcerpt(raw)
        const index = match.index(text)
        if (!text.trim() || (index < 0 && (!semantic || match.strict))) return
        const excerpt = index < 0 || text.length <= 400 ? text : normalizeQuery(text).slice(Math.max(0, index - 90), index + normalized.length + 120)
        const key = JSON.stringify([doc.id, normalizeQuery(excerpt)])
        if (seen.has(key)) return
        seen.add(key)
        results.push({ documentId: localDocumentId(id, doc.id), documentName: doc.name, excerpt, rank: index < 0 ? 0 : 1 })
      }
      for (const hit of hits) {
        const doc = docs.get(hit.documentId)
        if (!doc) return unavailable()
        collect(doc, hit.content, true)
      }
      if (!results.some(r => r.rank) && this.upstream.gallery && normalized.length <= 160 && available.some(illustratedFile)) {
        const page = await this.upstream.gallery(kind, upstreamId,
          { keyword: normalized, enabled: true, page: 1, order: "asc", sort: "page" }).catch(() => undefined)
        this.recheck(actor, access)
        for (const image of page?.images ?? []) {
          const doc = docs.get(image.document)
          if (!doc) return unavailable()
          if (image.enabled) {
            if (match.index(image.ocr) >= 0) collect(doc, image.ocr)
            else collect(doc, image.caption)
          }
        }
      }
      // Bound source fallback per request. The separate paginated literal search can scan beyond this window.
      if (match.strict && !results.length) {
        for (const doc of available.slice(0, 6)) {
          this.recheck(actor, access)
          const source = doc.manual ? await this.upstream.article?.(kind, upstreamId, doc.id)
            : await this.upstream.chunks?.(kind, upstreamId, doc.id, 1, illustratedFile(doc))
          this.recheck(actor, access)
          if (source) {
            const blocks = "blocks" in source ? source.blocks : undefined
            const fragment = blocks?.find(b => b.kind === "ocr" && match.index(b.text) >= 0)
              ?? blocks?.find(b => match.index(b.text) >= 0)
            collect(doc, fragment?.text ?? source.content)
          }
        }
      }
      for (const doc of available) {
        const fields = [doc.name, ...Object.entries(doc.meta ?? {}).map(([key, v]) => key + " · " + String(v)),
          ...(doc.tags ?? []).map(t => t.name), !doc.summaryBusy && !doc.issue && doc.summary]
        const field = fields.find(f => f && match.index(f) >= 0)
        if (field && !results.some(r => r.rank && r.documentId === localDocumentId(id, doc.id))) collect(doc, field)
      }
      const allowed = new Set(available.filter(d => this.searchable(id, d)).map(d => localDocumentId(id, d.id)))
      return results.filter(r => allowed.has(r.documentId)).sort((a, b) => b.rank - a.rank)
        .slice(0, WEKNORA_MAX_SEARCH_HITS).map(({ documentId, documentName, excerpt }) => ({ documentId, documentName, excerpt }))
    })
  }

  async download(actor: KnowledgeActor, id: string, documentId: string, preview?: (name: string, source: Buffer) => Promise<Buffer>) {
    const access = this.authorize(actor, id)
    this.charge(`download:${actor.user.id}`, 30, 60_000)
    return await this.operate(async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access), id, documentId)
      if (preview && (doc.web || doc.manual || !/\.(pdf|docx|xlsx|pptx)$/i.test(doc.name))) throw new KnowledgeError("invalid_file")
      let data = doc.manual
        ? Buffer.from((await this.upstream.article?.(access.row.kind, access.row.upstreamId, doc.id) ?? unavailable()).content)
        : await this.upstream.downloadDocument(access.row.kind, doc.id)
      this.recheck(actor, access)
      if (this.isDeleting(id, doc)) return notFound()
      if (preview) {
        data = await preview(doc.name, data)
        this.recheck(actor, access)
        if (this.isDeleting(id, doc)) return notFound()
      }
      return { name: doc.manual ? doc.name + ".md" : doc.name, data }
    })
  }

  async remove(actor: KnowledgeActor, id: string, documentId: string) {
    const access = this.authorize(actor, id, true)
    this.charge(`delete:${actor.user.id}`, 30, 60_000)
    await this.writeInLibrary(access, async () => {
      const doc = this.findDocument(await this.scopedDocuments(actor, access, true), id, documentId)
      const now = this.now()
      for (const [key, until] of this.deleting) if (until <= now) this.deleting.delete(key)
      if (this.deleting.size >= 2000) throw new KnowledgeError("busy")
      // Suppress it as soon as the deletion is submitted, even if the worker has not updated its status yet.
      this.deleting.set(documentId, now + DELETE_GUARD_MS)
      await this.upstream.deleteDocument(access.row.kind, doc.id)
      this.recheck(actor, access, true)
    })
  }
}

export function knowledgeErrorCode(error: unknown): KnowledgeErrorCode {
  if (error instanceof KnowledgeError) return error.code
  if (error instanceof UpstreamError && (error.code === "duplicate_file" || error.code === "wiki_conflict")) return error.code
  if (error instanceof KnowledgeStoreError) return error.code
  return "knowledge_unavailable"
}
