import { isLibraryCategory } from "./category.js"
import { OfficePreview } from "../admin/employee-preview.js"
import { validMetadata, type QualityCommand } from "./quality.js"
import type { WikiAction } from "./wiki.js"
import { isUtf8 } from "node:buffer"
import { unzipSync } from "fflate"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { parseCookies, SESSION_COOKIE, type AuthService } from "../admin/auth.js"
import { recordAdminAudit } from "../admin/audit.js"
import type { DataMode } from "../paths.js"
import { KNOWLEDGE_ERRORS, KnowledgeError, knowledgeErrorCode, type KnowledgeActor, type KnowledgeErrorCode, type KnowledgeService } from "./service.js"
import { isLocalId, isObject, limitedText, onlyKeys, positiveId, validGrants } from "./store.js"
import { WEKNORA_MAX_DOWNLOAD_BYTES, validWikiSlug, type GalleryQuery } from "./upstream.js"

const MEMBER_ROOT = "/api/knowledge"
const ADMIN_LIBRARIES = "/api/admin/knowledge/libraries"
const LIBRARY = `${MEMBER_ROOT}/libraries/:libraryId`
const DOCS = `${LIBRARY}/documents`
const DOC = `${DOCS}/:documentId`
const UPLOAD_BYTES = WEKNORA_MAX_DOWNLOAD_BYTES
const OFFICE_EXPANSION_LIMIT = 40 * 1024 * 1024
const OFFICE_ENTRY_LIMIT = 500
const DOC_ID = /^[a-f0-9]{64}$/
const NAME_EXT = /\.(pdf|docx|xlsx|pptx|txt|md)$/i
const LOOPBACKS = new Set(["127.0.0.1", "::1", "[::1]", "::ffff:127.0.0.1", "localhost"])

interface Deps {
  observeSearch?: (hits: number) => void
  service: KnowledgeService
  auth: AuthService
  baseDir: string
  dataMode: DataMode
  listenHost: string
  consoleUrl?: string
  uiOrigin?: string | null
  httpsProxyIp?: string
  httpsProxyOrigin?: string | null
}
interface LibParams { libraryId: string }
interface DocParams extends LibParams { documentId: string }

export function readKnowledgeUiOrigin(raw: string | undefined): string | undefined | null {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.href === `${url.origin}/`) return url.origin
  } catch { /* Malformed configuration must not enable host discovery. */ }
  return null
}

function requestOrigin(req: FastifyRequest, deps: Deps): string | undefined {
  const host = req.headers.host
  const peer = req.socket.remoteAddress?.toLowerCase() ?? ""
  if (!host) return undefined
  try {
    const forwarded = req.headers["x-forwarded-proto"]
    const localProxy = LOOPBACKS.has(peer)
    if (forwarded !== undefined && forwarded !== "http" && forwarded !== "https") return undefined
    const protocol = forwarded ?? req.protocol
    const url = new URL(`${protocol}://${host}`)
    if (url.href !== `${url.origin}/` || url.username || url.password || /[\s\\/?#@]/.test(host)) return undefined
    // A host TLS proxy reaches a published Docker loopback port from the bridge gateway.
    // Match the socket peer, never the client-supplied forwarded address chain.
    if (forwarded !== undefined) {
      const pinnedProxy = forwarded === "https" && !!peer && peer === deps.httpsProxyIp
        && url.origin === deps.httpsProxyOrigin
      const trustedLocal = localProxy && (forwarded === "http" || LOOPBACKS.has(deps.listenHost.toLowerCase()))
      if (!trustedLocal && !pinnedProxy) return undefined
    }
    if (deps.uiOrigin === undefined || deps.uiOrigin === url.origin) return url.origin
    if (deps.dataMode === "isolated" && LOOPBACKS.has(deps.listenHost.toLowerCase())
      && localProxy && LOOPBACKS.has(url.hostname.toLowerCase()) && forwarded === undefined) return url.origin
  } catch { /* Invalid host. */ }
  return undefined
}

function reject(reply: FastifyReply, code: KnowledgeErrorCode) {
  const [status, error] = KNOWLEDGE_ERRORS[code]
  return reply.code(status).send({ ok: false, code, error })
}

function invalid(): never { throw new KnowledgeError("invalid_request") }
function badFile(): never { throw new KnowledgeError("invalid_file") }
function body(value: unknown, keys: readonly string[]) {
  if (!isObject(value) || !onlyKeys(value, keys)) return invalid()
  return value
}
function libraryId(value: unknown): string {
  if (!isLocalId(value)) throw new KnowledgeError("not_found")
  return value
}
function documentId(value: unknown): string {
  if (typeof value !== "string" || !DOC_ID.test(value)) throw new KnowledgeError("not_found")
  return value
}
function folderPath(value: unknown) {
  if (!limitedText(value, 0, 240) || /[\\:*?"<>|\p{Cf}]/u.test(value)
    || (value && value.split("/").some(part => !part || part.trim() !== part || part === "." || part === ".."))) return invalid()
  return value
}

function wikiAction(value: unknown): WikiAction {
  const { action, slug, version, title, content, type, page, target, name, from, parent } =
    body(value, ["action", "slug", "version", "title", "content", "type", "page", "target", "name", "from", "parent"])
  const path = (raw: unknown) => {
    if (!limitedText(raw, 0, 1024) || raw.split("/").length > 12 || (raw && raw.split("/").some(p => !p || p === ".." || p === "."))) return invalid()
    return raw
  }
  if (action === "stats" || action === "folders") return { action }
  if (action === "removeFolder" && from) return { action, from: path(from) }
  if (action === "folder" && limitedText(name, 1, 100) && name.trim() && !/[\\/]/.test(name) && ![".", ".."].includes(name.trim())) {
    const before = path(from), after = path(parent)
    if (before && (before === after || after.startsWith(before + "/"))) return invalid()
    return { action, name: name.trim(), from: before, parent: after }
  }
  if (!validWikiSlug(slug) || slug === "index") return invalid()
  if (action === "create" || action === "edit") {
    if (!limitedText(title, 1, 200) || !title.trim() || typeof content !== "string" || !content.trim()
      || content.length > 200000 || content.includes("\0")) return invalid()
    if (action === "create") {
      if (typeof type !== "string" || !["concept", "entity", "synthesis", "comparison"].includes(type)
        || !slug.startsWith(type + "/") || !/^[\p{L}\p{N}][\p{L}\p{N} _/-]*$/u.test(slug)) return invalid()
      return { action, slug, type, title: title.trim(), content, parent: path(parent) }
    }
    if (positiveId(version)) return { action, slug, title: title.trim(), content, version }
  }
  if (action === "history" && positiveId(page) && page <= 10000 && (target === undefined || positiveId(target)))
    return { action, slug, page, target }
  if (!positiveId(version)) return invalid()
  if (action === "delete") return { action, slug, version }
  if (action === "move") return { action, slug, version, parent: path(parent), from: path(from) }
  if (action === "revert" && positiveId(target) && target < version) return { action, slug, version, target }
  return invalid()
}

function uploadFolder(req: FastifyRequest) {
  const raw = req.headers["x-knowledge-folder"]
  if (raw === undefined) return ""
  if (typeof raw !== "string" || raw.length > 3000) return invalid()
  try { return folderPath(decodeURIComponent(raw).normalize("NFC")) }
  catch { return invalid() }
}

// Only pass public web URLs to the upstream importer. It owns DNS, redirect and address checks.
function webAddress(value: unknown) {
  if (!limitedText(value, 1, 2048) || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return invalid()
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.$/, "")
    if (url.username || url.password || url.port || !host.includes(".") || /^[\d.]+$/.test(host)
      || /\.(localhost|internal|local|lan|home|arpa)$/i.test(host)) return invalid()
    url.hash = ""
    return url.href
  } catch { return invalid() }
}

function fileName(req: FastifyRequest) {
  const header = req.headers["x-knowledge-filename"]
  if (typeof header !== "string" || header.length > 2000) return badFile()
  let name: string
  try { name = decodeURIComponent(header).normalize("NFC") }
  catch { return badFile() }
  if (!limitedText(name, 5, 180) || Buffer.byteLength(name) > 220 || name.trim() !== name
    || /^[. ]/.test(name) || /[<>:"/\\|?*\p{Cf}]/u.test(name) || !NAME_EXT.test(name)) return badFile()
  return name
}

/** Inspect the package manifest and links in memory. Never unpack arbitrary entries onto disk. */
function officeArchive(data: Buffer, ext: string) {
  if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) return false
  const names = new Set<string>()
  let bytes = 0
  try {
    let manifestBytes = 0
    const manifest = unzipSync(data, { filter: (entry) => {
      const name = entry.name
      bytes += entry.originalSize
      if (!name || name.length > 240 || names.has(name) || names.size >= OFFICE_ENTRY_LIMIT
        || !Number.isSafeInteger(bytes) || bytes > OFFICE_EXPANSION_LIMIT || ![0, 8].includes(entry.compression)
        || /[\p{Cc}\\:]/u.test(name) || name.startsWith("/") || name.split("/").some((part) => part === ".." || part === ".")) return badFile()
      if (/vbaProject\.bin$|\/activeX\/|\/embeddings\//i.test(name)) return badFile()
      names.add(name)
      if (name !== "[Content_Types].xml" && !/\.rels$/i.test(name)) return false
      manifestBytes += entry.originalSize
      if (manifestBytes > 2 * 1024 * 1024) return badFile()
      return true
    } })
    for (const item of Object.values(manifest)) {
      if (!isUtf8(item)) return false
      const xml = Buffer.from(item).toString()
      if (/\0|<!DOCTYPE|<!ENTITY|macroEnabled|vbaProject|&#/i.test(xml)) return false
      // Hyperlinks are passive. Linked images, templates and data connections are not.
      for (const tag of xml.matchAll(/<[^<>]+>/g)) {
        if (/\bTargetMode\s*=\s*["']External["']/i.test(tag[0]) && !/\bType\s*=\s*["']https?:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/hyperlink["']/i.test(tag[0])) return false
      }
    }
    return names.has("[Content_Types].xml") && names.has(ext === "docx" ? "word/document.xml" : ext === "xlsx" ? "xl/workbook.xml" : "ppt/presentation.xml")
  } catch { return false }
}

// Fit a short table horizontally. Keep Calc pagination for large workbooks and print areas.
export function fitWorksheet(data: Buffer): boolean {
  try {
    const files = unzipSync(data, { filter: f => {
      if (!/^xl\/(workbook|worksheets\/sheet\d+)\.xml$/i.test(f.name)) return false
      if (f.originalSize > 256 * 1024 || (f.name.toLowerCase().startsWith("xl/worksheets/") && f.name !== "xl/worksheets/sheet1.xml")) throw Error()
      return true
    } })
    const book = Buffer.from(files["xl/workbook.xml"] ?? []).toString()
    const sheet = Buffer.from(files["xl/worksheets/sheet1.xml"] ?? []).toString()
    return (book.match(/<sheet\s/g) ?? []).length === 1 && !/hidden|print_area|&#/i.test(book)
      && !/hidden|<pageSetup\b|<rowBreaks|<colBreaks/i.test(sheet)
      && /<dimension\s+ref=["'](?:[A-P]\d{1,2}:)?[A-P]\d{1,2}["']/.test(sheet)
  } catch { return false }
}

function validateUpload(filename: string, value: unknown): Buffer {
  if (!Buffer.isBuffer(value) || value.length === 0) return badFile()
  if (value.length > UPLOAD_BYTES) throw new KnowledgeError("file_too_large")
  const extension = NAME_EXT.exec(filename)?.[1]?.toLowerCase()
  if (extension === "pdf") {
    if (!/^%PDF-[12]\.\d/.test(value.toString("ascii", 0, 8))) return badFile()
  } else if (extension === "docx" || extension === "xlsx" || extension === "pptx") {
    if (!officeArchive(value, extension)) return badFile()
  } else if (!isUtf8(value) || !value.toString("utf8").trim()
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value.toString("utf8"))) return badFile()
  return value
}

function attachment(name: string) {
  // RFC 5987: only the bounded projection of the filename is used. Never forward upstream headers/types.
  const clean = Array.from(name.replace(/[\p{Cc}\p{Cs}<>:"/\\|?*]/gu, "_")).slice(0, 180).join("") || "source"
  const quoted = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="source"; filename*=UTF-8''${quoted}`
}

/** Mount only on the browser application, not the general Bearer or callback listeners. */
export async function registerKnowledgeRoutes(app: FastifyInstance, deps: Deps) {
  const service = deps.service
  if (service.configured) {
    let sweep: Promise<void> | undefined
    const clean = () => {
      sweep ??= service.purgeExpired()
        .catch(() => { app.log.warn("Knowledge trash cleanup incomplete. Retrying on next sweep.") })
        .finally(() => { sweep = undefined })
    }
    const timer = setInterval(clean, 60_000).unref()
    app.addHook("onReady", async () => { clean() })
    app.addHook("onClose", async () => { clearInterval(timer); await sweep })
  }
  const actors = new WeakMap<FastifyRequest, KnowledgeActor>()
  const uploads = new WeakMap<FastifyRequest, { filename: string; timer: NodeJS.Timeout; submit: ReturnType<KnowledgeService["prepareUpload"]> }>()
  const actor = (req: FastifyRequest) => {
    const value = actors.get(req)
    if (!value) throw new KnowledgeError("login_required")
    return value
  }
  const guard = (role: "admin" | "user", diagnostics = false) => async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store, private").header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer")
    const origin = requestOrigin(req, deps)
    if (!origin) return reject(reply, "secure_transport_required")
    if ((req.headers.origin !== undefined && req.headers.origin !== origin) || req.headers["sec-fetch-site"] === "cross-site") {
      return reject(reply, "origin_rejected")
    }
    if (req.headers.authorization !== undefined) return reject(reply, "session_required")
    const session = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    const user = session ? deps.auth.userBySession(session) : null
    if (!user || !session) return reject(reply, "login_required")
    if (user.mustChangePassword) return reject(reply, "password_change_required")
    if (user.role !== role) return reject(reply, "role_required")
    if (!diagnostics && !service.configured) return reject(reply, "knowledge_unavailable")
    actors.set(req, { user, session })
  }
  const user = guard("user")
  const admin = guard("admin")
  const memberRoute = { onRequest: user }
  const adminRoute = { onRequest: admin, bodyLimit: 16 * 1024 }
  const secretRoute = { onRequest: user, bodyLimit: 4 * 1024 }
  app.setErrorHandler((error: Error & { code?: string }, _req, reply) => {
    reject(reply, error.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? "file_too_large"
      : error.code?.startsWith("FST_ERR_CTP_") ? "invalid_request" : knowledgeErrorCode(error))
  })
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, content, done) => done(null, content))

  app.get("/api/admin/knowledge/overview", { onRequest: guard("admin", true) }, async req => {
    let consoleUrl: string | undefined
    if (deps.consoleUrl && URL.canParse(deps.consoleUrl)) {
      const url = new URL(deps.consoleUrl)
      const devLoopback = deps.dataMode === "isolated" && url.protocol === "http:" && LOOPBACKS.has(url.hostname)
      if ((url.protocol === "https:" || devLoopback) && !url.username && !url.password && !url.hash
        && (!url.search || url.search === "?section=models")) consoleUrl = url.href
    }
    return { ok: true, consoleUrl, ...await service.overview(actor(req)) }
  })
  app.post(`${MEMBER_ROOT}/libraries`, secretRoute, async req => {
    const { name, description, category } = body(req.body, ["name", "description", "category"])
    if (category !== undefined && !isLibraryCategory(category)) return invalid()
    if (!limitedText(name, 1, 80) || !name.trim() || !limitedText(description, 0, 240)) return invalid()
    return { ok: true, id: await service.createPersonal(actor(req), name.trim(), description.trim(), category) }
  })
  app.put<{ Params: LibParams }>(LIBRARY, secretRoute, req => {
    const { name, description, category, revision } = body(req.body, ["name", "description", "category", "revision"])
    if (!isLibraryCategory(category) || typeof revision !== "string" || !DOC_ID.test(revision)
      || !limitedText(name, 1, 80) || !name.trim() || !limitedText(description, 0, 240)) return invalid()
    service.updatePersonal(actor(req), libraryId(req.params.libraryId), revision, name.trim(), description.trim(), category)
    return { ok: true }
  })
  for (const action of ["trash", "restore"]) {
    app.post<{ Params: LibParams }>(`${LIBRARY}/${action}`, secretRoute, req => {
      const { revision } = body(req.body, ["revision"])
      if (typeof revision !== "string" || !DOC_ID.test(revision)) return invalid()
      service.movePersonal(actor(req), libraryId(req.params.libraryId), revision, action === "restore")
      return { ok: true }
    })
  }
  app.post<{ Params: LibParams }>(`${LIBRARY}/leave`, secretRoute, req => {
    const { revision } = body(req.body, ["revision"])
    if (typeof revision !== "string" || !DOC_ID.test(revision)) return invalid()
    const id = libraryId(req.params.libraryId)
    const member = actor(req)
    if (service.leaveSharing(member, id, revision) === "shared") {
      recordAdminAudit({ baseDir: deps.baseDir, operator: member.user.username, category: "名单与策略", action: "knowledge-shared-leave", target: id, scope: "成员退出共享知识库" })
    }
    return { ok: true }
  })
  app.get<{ Params: LibParams }>(`${LIBRARY}/sharing`, memberRoute, req =>
    ({ ok: true, ...service.sharing(actor(req), libraryId(req.params.libraryId)) }))
  app.put<{ Params: LibParams }>(`${LIBRARY}/sharing`, { onRequest: user, bodyLimit: 16384 }, req => {
    const { revision, grants } = body(req.body, ["revision", "grants"])
    if (!positiveId(revision) || !validGrants(grants)) return invalid()
    service.share(actor(req), libraryId(req.params.libraryId), revision, grants)
    return { ok: true }
  })
  app.get<{ Params: LibParams }>(`${LIBRARY}/tags`, memberRoute, async req => ({
    ok: true, tags: await service.tags(actor(req), libraryId(req.params.libraryId)),
  }))
  app.post<{ Params: LibParams }>(`${LIBRARY}/tags`, secretRoute, async req => {
    const { id = "", previous = "", name } = body(req.body, ["id", "previous", "name"])
    if (!limitedText(name, 0, 128) || name.trim() !== name || !limitedText(previous, 0, 128)
      || typeof id !== "string" || (id === "" ? !name || previous : !previous || !DOC_ID.test(id))) return invalid()
    return { ok: true, tag: await service.changeTag(actor(req), libraryId(req.params.libraryId), id, previous, name) }
  })
  app.put<{ Params: LibParams }>(`${LIBRARY}/tags`, { onRequest: user, bodyLimit: 65536 }, async req => {
    const { documents, tags, mode } = body(req.body, ["documents", "tags", "mode"])
    if (!Array.isArray(documents) || !documents.length || documents.length > 50 || !Array.isArray(tags) || tags.length > 500
      || (mode !== "add" && mode !== "remove" && mode !== "replace") || (!tags.length && mode !== "replace")) return invalid()
    const items = documents.map(item => {
      const { id, revision } = body(item, ["id", "revision"])
      return { id: documentId(id), revision: documentId(revision) }
    })
    if (new Set(items.map(d => d.id)).size !== items.length || new Set(tags).size !== tags.length) return invalid()
    await service.assignTags(actor(req), libraryId(req.params.libraryId), items, tags.map(documentId), mode)
    return { ok: true }
  })
  app.put<{ Params: LibParams }>(`${LIBRARY}/folders`, secretRoute, async req => {
    const { from, to, count } = body(req.body, ["from", "to", "count"])
    const before = folderPath(from), after = folderPath(to)
    const parent = (path: string) => path.slice(0, path.lastIndexOf("/") + 1)
    if (!before || !after || before === after || parent(before) !== parent(after) || !positiveId(count) || count > 50) return invalid()
    await service.renameFolder(actor(req), libraryId(req.params.libraryId), before, after, count)
    return { ok: true }
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/graph`, secretRoute, async req => {
    const { center = "", depth = 1 } = body(req.body, ["center", "depth"])
    if ((center !== "" && !validWikiSlug(center)) || !positiveId(depth) || depth > 3) return invalid()
    return { ok: true, ...await service.graph(actor(req), libraryId(req.params.libraryId), center, depth) }
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/gallery`, secretRoute, async (req, reply) => {
    const { page, keyword = "", document, order = "desc", sort = "created", enabled, image } =
      body(req.body, ["page", "keyword", "document", "order", "sort", "enabled", "image"])
    if (!positiveId(page) || page > 10000 || !limitedText(keyword, 0, 160) || (order !== "asc" && order !== "desc")
      || (sort !== "created" && sort !== "page") || (enabled !== undefined && typeof enabled !== "boolean")) return invalid()
    const query: GalleryQuery = { page, keyword, document: document === undefined ? undefined : documentId(document), order, sort, enabled }
    const id = libraryId(req.params.libraryId)
    if (image === undefined) return { ok: true, ...await service.gallery(actor(req), id, query) }
    const file = await service.image(actor(req), id, query, documentId(image))
    return reply.type(file.mime).send(file.body)
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/wiki/manage`, { onRequest: user, bodyLimit: 830000 }, async req => {
    const command = wikiAction(req.body)
    return { ok: true, ...await service.wikiAction(actor(req), libraryId(req.params.libraryId), command) }
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/wiki`, secretRoute, async req => {
    const { page, slug } = body(req.body, ["page", "slug"])
    if (!positiveId(page) || page > 10000 || (slug !== undefined && !validWikiSlug(slug))) return invalid()
    return { ok: true, ...await service.wiki(actor(req), libraryId(req.params.libraryId), page, slug) }
  })
  app.put<{ Params: DocParams }>(`${DOC}/folder`, secretRoute, async req => {
    const { previous, folder } = body(req.body, ["previous", "folder"])
    if (!limitedText(previous, 0, 1024)) return invalid()
    await service.move(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId), previous, folderPath(folder))
    return { ok: true }
  })
  app.get<{ Params: DocParams; Querystring: { page?: string } }>(`${DOC}/article`, memberRoute, async req => {
    const page = Number(req.query.page ?? 1)
    if (!positiveId(page) || page > 10000) return invalid()
    return { ok: true, ...await service.article(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId), page) }
  })
  app.post<{ Params: DocParams }>(`${DOC}/figure`, secretRoute, async (req, reply) => {
    const { page, figure } = body(req.body, ["page", "figure"])
    if (!positiveId(page) || page > 10000) return invalid()
    const file = await service.figure(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId), page, documentId(figure))
    return reply.type(file.mime).send(file.body)
  })
  const office = new OfficePreview(false)
  app.get<{ Params: DocParams }>(DOC + "/preview", memberRoute, async (req, reply) => {
    const file = await service.download(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId), async (name, data) => {
      validateUpload(name, data)
      const ext = name.split(".").pop()!.toLowerCase()
      if (ext === "pdf") return data
      try { return await office.convert(data, ext, ext === "xlsx" && fitWorksheet(data)) }
      catch (error) {
        throw new KnowledgeError(error instanceof Error && error.message.includes("正在转换其他文档") ? "busy" : "preview_failed")
      }
    })
    return reply.type("application/pdf").header("content-security-policy", "sandbox; default-src 'none'").send(file.data)
  })
  app.get<{ Params: DocParams; Querystring: { attempt?: string } }>(DOC + "/timeline", memberRoute, async req => {
    const { attempt } = req.query
    if (attempt !== undefined && (typeof attempt !== "string" || !/^[1-9]\d{0,6}$/.test(attempt))) return invalid()
    const result = await service.timeline(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId),
      attempt === undefined ? undefined : Number(attempt))
    return { ok: true, ...result }
  })
  app.put<{ Params: DocParams }>(DOC + "/quality", { onRequest: user, bodyLimit: 64 * 1024 }, async req => {
    const { action, revision, value } = body(req.body, ["action", "revision", "value"])
    let command: QualityCommand
    if (action === "metadata" && validMetadata(value)) command = { action, value }
    else if (action === "summary" && typeof value === "string" && value.length <= 4000 && !/[\u0000\p{Cs}]/u.test(value))
      command = { action, value: value.trim() }
    else if ((action === "regenerate" || action === "cancel") && value === undefined) command = { action }
    else return invalid()
    await service.quality(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId), documentId(revision), command)
    return { ok: true }
  })
  app.post<{ Params: DocParams }>(`${DOC}/reparse`, secretRoute, async req => {
    const { images, revision } = body(req.body === undefined ? {} : req.body, ["images", "revision"])
    if (images !== undefined && images !== true) return invalid()
    await service.reparse(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId), images === true,
      revision === undefined ? undefined : documentId(revision))
    return { ok: true }
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/web`, secretRoute, async req => {
    const { url, folder = "" } = body(req.body, ["url", "folder"])
    return { ok: true, ...await service.importWeb(actor(req), libraryId(req.params.libraryId), webAddress(url), folderPath(folder)) }
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/articles`, { onRequest: user, bodyLimit: 830000 }, async req => {
    const { title, content, id, revision, folder = "" } = body(req.body, ["title", "content", "id", "revision", "folder"])
    if (!limitedText(title, 1, 120) || !title.trim() || typeof content !== "string" || !content.trim()
      || content.length > 200000 || content.includes("\0")) return invalid()
    let edit
    if (id !== undefined || revision !== undefined) {
      if (typeof id !== "string" || !positiveId(revision)) return invalid()
      edit = { documentId: documentId(id), revision }
    }
    return { ok: true, ...await service.publish(actor(req), libraryId(req.params.libraryId), title.trim(), content, edit, folderPath(folder)) }
  })
  app.put(`${MEMBER_ROOT}/catalog-preferences`, { onRequest: user, bodyLimit: 32 * 1024 }, req =>
    ({ ok: true, preferences: service.saveCatalogPreferences(actor(req), req.body) }))
  app.get(`${MEMBER_ROOT}/libraries`, memberRoute, async (req) => ({ ok: true, ...(await service.list(actor(req))) }))
  app.get<{ Params: LibParams }>(DOCS, memberRoute, async (req) => ({
    ok: true, documents: await service.documents(actor(req), libraryId(req.params.libraryId)),
  }))
  app.post<{ Params: LibParams }>(DOCS, {
    bodyLimit: UPLOAD_BYTES,
    onRequest: user,
    preParsing: async (req, reply, payload) => {
      const filename = fileName(req)
      if (req.headers["content-type"] !== "application/octet-stream" || req.headers["content-encoding"] !== undefined) return badFile()
      const length = req.headers["content-length"]
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > UPLOAD_BYTES)) throw new KnowledgeError("file_too_large")
      const submit = service.prepareUpload(actor(req), libraryId(req.params.libraryId), uploadFolder(req))
      const release = service.admitBuffer()
      const timer = setTimeout(() => req.raw.destroy(), 30_000)
      timer.unref()
      uploads.set(req, { filename, timer, submit })
      const finish = () => { clearTimeout(timer); release() }
      reply.raw.once("finish", finish)
      reply.raw.once("close", finish)
      return payload
    },
  }, async (req) => {
    const upload = uploads.get(req)
    if (!upload) return badFile()
    clearTimeout(upload.timer)
    await upload.submit(upload.filename, validateUpload(upload.filename, req.body))
    return { ok: true }
  })
  app.post<{ Params: LibParams }>(`${LIBRARY}/literal`, secretRoute, async (req) => {
    const { query, cursor, page = 1 } = body(req.body, ["query", "cursor", "page"])
    if (typeof query !== "string" || !limitedText(query.trim(), 1, 200)
      || !positiveId(page) || page > 10000 || (cursor === undefined && page !== 1)) return invalid()
    return { ok: true, ...await service.literal(actor(req), libraryId(req.params.libraryId), query.trim(),
      cursor === undefined ? undefined : documentId(cursor), page) }
  })

  app.post<{ Params: LibParams }>(`${LIBRARY}/search`, secretRoute, async (req) => {
    const { query } = body(req.body, ["query"])
    if (typeof query !== "string" || !limitedText(query.trim(), 1, 200)) return invalid()
    const results = await service.search(actor(req), libraryId(req.params.libraryId), query.trim())
    deps.observeSearch?.(results.length)
    return { ok: true, results }
  })
  app.get<{ Params: DocParams }>(`${DOC}/download`, memberRoute, async (req, reply) => {
    const file = await service.download(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId))
    return reply.type("application/octet-stream").header("content-disposition", attachment(file.name))
      .header("content-security-policy", "sandbox; default-src 'none'").send(file.data)
  })
  app.delete<{ Params: DocParams }>(DOC, memberRoute, async (req) => {
    await service.remove(actor(req), libraryId(req.params.libraryId), documentId(req.params.documentId))
    return { ok: true }
  })

  app.get(ADMIN_LIBRARIES, adminRoute, (req) => ({ ok: true, ...service.listShared(actor(req)) }))
  app.post(ADMIN_LIBRARIES, adminRoute, async (req) => {
    const data = body(req.body, ["name", "description", "grants"])
    const name = typeof data.name === "string" ? data.name.trim() : data.name
    const description = typeof data.description === "string" ? data.description.trim() : data.description
    if (!limitedText(name, 1, 80) || !limitedText(description, 0, 240) || !validGrants(data.grants)) return invalid()
    await service.createShared(actor(req), name, description, data.grants)
    recordAdminAudit({ baseDir: deps.baseDir, operator: actor(req).user.username, category: "名单与策略", action: "knowledge-shared-create", scope: "创建共享知识库" })
    return { ok: true }
  })
  app.put<{ Params: LibParams }>(`${ADMIN_LIBRARIES}/:libraryId/grants`, adminRoute, (req) => {
    const data = body(req.body, ["revision", "grants"])
    if (!positiveId(data.revision) || !validGrants(data.grants)) return invalid()
    const id = libraryId(req.params.libraryId)
    service.updateGrants(actor(req), id, data.revision, data.grants)
    recordAdminAudit({ baseDir: deps.baseDir, operator: actor(req).user.username, category: "名单与策略", action: "knowledge-shared-grants", target: id, scope: "更新共享知识库成员授权" })
    return { ok: true }
  })
}
