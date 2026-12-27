import { defaultCategory, isLibraryCategory, type LibraryCategory } from "./category.js"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/atomic-write.js"

export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60_000
export const MAX_GRANTS = 200
// Quotas are counted per kind, never as one pool: a full private quota must not turn an administrator's shared create into
// `library_limit`, nor the reverse. parseState holds a loaded registry to the same two numbers. Both quotas filled with the
// widest valid rows (4-byte UTF-8 name and description, 200 grants of 16-digit ids) take about 6.3 MiB, well under the cap.
export const MAX_PRIVATE_LIBRARIES = 500
export const MAX_SHARED_LIBRARIES = 100
export const KNOWLEDGE_STORE_MAX_BYTES = 10 * 1024 * 1024
const LOCAL_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const UPSTREAM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const CONTROL_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u

export interface Grant {
  userId: number
  access: "read" | "manage"
}

interface BaseLibrary { id: string; upstreamId: string | null }
export interface PrivateLibrary extends BaseLibrary {
  kind: "private"
  ownerId: number
  category?: LibraryCategory
  deletedAt?: number
  purging?: true
  name: string
  description: string
  revision: number
  grants: Grant[]
}
export interface SharedLibrary extends BaseLibrary {
  kind: "shared"
  name: string
  description: string
  revision: number
  grants: Grant[]
}
export type Library = PrivateLibrary | SharedLibrary
export type ReadyLibrary = Library & { upstreamId: string }

type StoreCode = "knowledge_unavailable" | "library_exists" | "library_pending" | "not_found" | "revision_conflict" | "library_limit"
export class KnowledgeStoreError extends Error {
  constructor(readonly code: StoreCode) { super(code) }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function isLocalId(value: unknown): value is string {
  return typeof value === "string" && LOCAL_ID.test(value)
}

function isUpstreamId(value: unknown): value is string {
  return typeof value === "string" && UPSTREAM_ID.test(value)
}

export function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

export function limitedText(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length <= max * 2 && !CONTROL_TEXT.test(value)
    && Array.from(value).length >= min && Array.from(value).length <= max
}

export function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

export function validGrants(value: unknown): value is Grant[] {
  if (!Array.isArray(value) || value.length > MAX_GRANTS) return false
  const ids = new Set<number>()
  for (const grant of value) {
    if (!isObject(grant) || !onlyKeys(grant, ["userId", "access"]) || !positiveId(grant.userId)
      || (grant.access !== "read" && grant.access !== "manage") || ids.has(grant.userId)) return false
    ids.add(grant.userId)
  }
  return true
}

function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase()
}

// 基本信息与授权分开校验，改名不影响正在上传、检索的成员，也不改变旧登记格式。
export function infoRevision(row: PrivateLibrary): string {
  return createHash("sha256").update(JSON.stringify([row.id, row.name, row.description, row.category ?? defaultCategory])).digest("hex")
}

export function trashRevision(row: PrivateLibrary): string {
  return createHash("sha256").update(JSON.stringify([infoRevision(row), row.revision, row.deletedAt])).digest("hex")
}

// 同一浏览器切换账号、共享名单变更或库改名后，旧弹窗不能退出新的授权。
export function leaveRevision(row: Library, accountId: number): string {
  return createHash("sha256").update(JSON.stringify([row.id, row.name, row.revision, accountId])).digest("hex")
}

export function active(row: Library): boolean {
  return row.kind === "shared" || row.deletedAt === undefined
}

function checkPrivateName(rows: Library[], ownerId: number, name: string, exceptId?: string) {
  const key = nameKey(name)
  const prior = rows.find(row => row.kind === "private" && row.ownerId === ownerId && active(row) && row.id !== exceptId && nameKey(row.name) === key)
  if (prior) throw new KnowledgeStoreError(prior.upstreamId ? "library_exists" : "library_pending")
}

function invalid(): never {
  throw new KnowledgeStoreError("knowledge_unavailable")
}

interface KnowledgeState { version: 1; workspaceBinding?: string; libraries: Library[] }

function parseState(value: unknown): KnowledgeState {
  if (!isObject(value) || !onlyKeys(value, ["version", "workspaceBinding", "libraries"]) || value.version !== 1
    || (value.workspaceBinding !== undefined && (typeof value.workspaceBinding !== "string" || !/^[a-f0-9]{64}$/.test(value.workspaceBinding)))
    || !Array.isArray(value.libraries) || value.libraries.length > MAX_PRIVATE_LIBRARIES + MAX_SHARED_LIBRARIES
    || (value.libraries.length > 0 && value.workspaceBinding === undefined)) invalid()
  const ids = new Set<string>()
  const upstreamIds = new Set<string>()
  const owners = new Set<string>()
  const names = new Set<string>()
  const counts = { private: 0, shared: 0 }
  const result: Library[] = []
  for (const item of value.libraries) {
    if (!isObject(item) || !isLocalId(item.id) || ids.has(item.id)
      || (item.upstreamId !== null && (!isUpstreamId(item.upstreamId) || upstreamIds.has(item.upstreamId)))) invalid()
    ids.add(item.id)
    if (item.upstreamId !== null) upstreamIds.add(item.upstreamId)
    const base = { id: item.id, upstreamId: item.upstreamId }
    if (item.kind === "private") {
      // Counted before its fields are read: a row past its quota is refused without further parsing.
      if (++counts.private > MAX_PRIVATE_LIBRARIES) invalid()
      // 旧版登记里私人库还带着 passphraseHash（已不再使用）：读入时忽略，下次写入后就不再保留。
      const legacy = onlyKeys(item, ["id", "kind", "upstreamId", "ownerId", "passphraseHash"])
      const { name, description, revision, grants } = legacy
        ? { name: "我的知识库", description: "", revision: 1, grants: [] } : item
      if ((!legacy && !onlyKeys(item, ["id", "kind", "upstreamId", "ownerId", "name", "description", "category", "revision", "grants", "deletedAt", "purging"]))
        || (item.deletedAt !== undefined && (!positiveId(item.deletedAt) || !item.upstreamId || item.deletedAt > 8640000000000000 - TRASH_RETENTION_MS))
        || (item.purging !== undefined && (item.purging !== true || !item.deletedAt))
        || (item.category !== undefined && !isLibraryCategory(item.category))
        || !positiveId(item.ownerId) || !limitedText(name, 1, 80) || name.trim() !== name
        || !limitedText(description, 0, 240) || !positiveId(revision) || !validGrants(grants)
        || grants.some(g => g.userId === item.ownerId)
        || (item.passphraseHash !== undefined && typeof item.passphraseHash !== "string")) invalid()
      const key = item.ownerId + ":" + nameKey(name)
      if (item.deletedAt === undefined) {
        if (owners.has(key)) invalid()
        owners.add(key)
      }
      result.push({ ...base, kind: "private", ownerId: item.ownerId, name, description, category: item.category, revision, grants,
        ...(item.deletedAt !== undefined && { deletedAt: item.deletedAt }), ...(item.purging && { purging: true as const }) })
    } else if (item.kind === "shared") {
      if (++counts.shared > MAX_SHARED_LIBRARIES) invalid()
      if (!onlyKeys(item, ["id", "kind", "upstreamId", "name", "description", "revision", "grants"])
        || !limitedText(item.name, 1, 80) || item.name.trim() !== item.name || names.has(nameKey(item.name))
        || !limitedText(item.description, 0, 240) || !positiveId(item.revision) || !validGrants(item.grants)) invalid()
      names.add(nameKey(item.name))
      result.push({ ...base, kind: "shared", name: item.name, description: item.description, revision: item.revision, grants: item.grants })
    } else invalid()
  }
  return { version: 1, workspaceBinding: value.workspaceBinding, libraries: result }
}

export interface CatalogPreferences {
  accountId: number
  revision: number
  starred: string[]
  query: string
  sort: string
}

const PREFERENCE_BYTES = 32 * 1024
export function validCatalogPreferences(value: unknown): value is CatalogPreferences {
  return isObject(value) && onlyKeys(value, ["accountId", "revision", "starred", "query", "sort"])
    && positiveId(value.accountId) && (value.revision === 0 || positiveId(value.revision))
    && Array.isArray(value.starred) && value.starred.length <= MAX_PRIVATE_LIBRARIES + MAX_SHARED_LIBRARIES
    && value.starred.every(isLocalId) && new Set(value.starred).size === value.starred.length
    && limitedText(value.query, 0, 240) && value.query.length <= 240
    && (value.sort === "最近更新" || value.sort === "名称升序" || value.sort === "文档数量")
}

/** Single-process registry; neither document contents nor queries are written here. */
export class KnowledgeStore {
  private boundWorkspace?: string

  constructor(private readonly file: string) {}

  private readState(): KnowledgeState {
    try {
      const st = fs.lstatSync(this.file)
      if (!st.isFile() || st.size > KNOWLEDGE_STORE_MAX_BYTES) invalid()
      const state = parseState(JSON.parse(fs.readFileSync(this.file, "utf8")))
      if (this.boundWorkspace && state.workspaceBinding !== this.boundWorkspace) invalid()
      return state
    } catch (error) {
      if (!this.boundWorkspace && (error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { version: 1, libraries: [] }
      return invalid()
    }
  }

  read(): Library[] { return this.readState().libraries }

  // Independent of the registry: a damaged preference file must never hide the user's libraries.
  private preferenceFile(accountId: number) {
    if (!positiveId(accountId)) invalid()
    return path.join(this.file + ".preferences", accountId + ".json")
  }

  private readPreferences(accountId: number): CatalogPreferences {
    const file = this.preferenceFile(accountId)
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.size > PREFERENCE_BYTES) invalid()
      const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
      if (!validCatalogPreferences(saved) || saved.accountId !== accountId) invalid()
      return saved
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { accountId, revision: 0, sort: "最近更新", query: "", starred: [] }
      }
      return invalid()
    }
  }

  preferences(accountId: number, visible: Set<string>): CatalogPreferences {
    const saved = this.readPreferences(accountId)
    return { ...saved, starred: saved.starred.filter(id => visible.has(id)) }
  }

  forgetStar(accountId: number, id: string) {
    const saved = this.readPreferences(accountId)
    if (saved.starred.includes(id)) {
      this.writePreferences({ ...saved, starred: saved.starred.filter(value => value !== id) })
    }
  }

  savePreferences(input: CatalogPreferences, visible: Set<string>): CatalogPreferences {
    if (!validCatalogPreferences(input)) invalid()
    if (input.starred.some(id => !visible.has(id))) throw new KnowledgeStoreError("not_found")
    const previous = this.readPreferences(input.accountId)
    if (previous.revision !== input.revision) throw new KnowledgeStoreError("revision_conflict")
    return this.writePreferences(input)
  }

  private writePreferences(input: CatalogPreferences) {
    const saved = { ...input, revision: input.revision + 1 }
    if (!positiveId(saved.revision)) invalid()
    const file = this.preferenceFile(input.accountId)
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      atomicWriteText(file, JSON.stringify(saved), PREFERENCE_BYTES, 0o600)
      return saved
    } catch { return invalid() }
  }

  bindWorkspace(binding: string) {
    const state = this.readState()
    if (state.workspaceBinding && state.workspaceBinding !== binding) invalid()
    if (!state.workspaceBinding) this.write(state.libraries, binding)
    this.boundWorkspace = binding
  }

  private write(libraries: Library[], workspaceBinding = this.readState().workspaceBinding) {
    const state = { version: 1, workspaceBinding, libraries }
    parseState(state)
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      atomicWriteText(this.file, JSON.stringify(state), KNOWLEDGE_STORE_MAX_BYTES, 0o600)
    } catch { invalid() }
  }

  reservePrivate(ownerId: number, name = "我的知识库", description = "", category?: LibraryCategory): PrivateLibrary {
    const rows = this.read()
    checkPrivateName(rows, ownerId, name)
    if (rows.filter((row) => row.kind === "private").length >= MAX_PRIVATE_LIBRARIES) throw new KnowledgeStoreError("library_limit")
    const row: PrivateLibrary = { id: randomUUID(), kind: "private", ownerId, name, description, category, revision: 1, grants: [], upstreamId: null }
    this.write([...rows, row])
    return row
  }

  updatePrivate(ownerId: number, id: string, revision: string, name: string, description: string, category: LibraryCategory) {
    const rows = this.read()
    const row = rows.find(item => item.id === id)
    if (row?.kind !== "private" || row.ownerId !== ownerId || !active(row) || !row.upstreamId) throw new KnowledgeStoreError("not_found")
    if (infoRevision(row) !== revision) throw new KnowledgeStoreError("revision_conflict")
    checkPrivateName(rows, ownerId, name, id)
    this.write(rows.map(item => item.id === id ? { ...row, name, description, category } : item))
  }

  movePrivate(ownerId: number, id: string, revision: string, restore: boolean, now: number) {
    const rows = this.read()
    const row = rows.find(item => item.id === id)
    if (row?.kind !== "private" || row.ownerId !== ownerId || !row.upstreamId || row.purging
      || restore === active(row) || (row.deletedAt !== undefined && now >= row.deletedAt + TRASH_RETENTION_MS))
      throw new KnowledgeStoreError("not_found")
    if (trashRevision(row) !== revision) throw new KnowledgeStoreError("revision_conflict")
    if (restore) checkPrivateName(rows, ownerId, row.name)
    // 两次切换都更新授权版本，删除前已获准的请求在恢复后也不能继续。
    row.revision++
    if (restore) delete row.deletedAt
    else row.deletedAt = now
    this.write(rows)
  }

  // 先落盘锁定待清理记录，时钟回拨或进程重启都不能再恢复。
  claimExpired(id: string, now: number) {
    const rows = this.read()
    const row = rows.find(item => item.id === id)
    if (row?.kind !== "private" || !row.upstreamId || !row.deletedAt || now < row.deletedAt + TRASH_RETENTION_MS) return
    if (!row.purging) {
      row.purging = true
      this.write(rows)
    }
    return row.upstreamId
  }

  finishPurge(id: string, upstreamId: string) {
    const rows = this.read()
    const row = rows.find(item => item.id === id)
    if (row?.kind !== "private" || !row.purging || row.upstreamId !== upstreamId) invalid()
    this.write(rows.filter(item => item.id !== id))
  }

  reserveShared(name: string, description: string, grants: Grant[]): SharedLibrary {
    const rows = this.read()
    const prior = rows.find((row) => row.kind === "shared" && nameKey(row.name) === nameKey(name))
    if (prior) throw new KnowledgeStoreError(prior.upstreamId ? "library_exists" : "library_pending")
    if (rows.filter((row) => row.kind === "shared").length >= MAX_SHARED_LIBRARIES) throw new KnowledgeStoreError("library_limit")
    const row: SharedLibrary = { id: randomUUID(), kind: "shared", name, description, grants, revision: 1, upstreamId: null }
    this.write([...rows, row])
    return row
  }

  complete(id: string, upstreamId: string) {
    const rows = this.read()
    if (!rows.some((row) => row.id === id && row.upstreamId === null)) invalid()
    this.write(rows.map((row) => row.id === id ? { ...row, upstreamId } : row))
  }

  /** Only for an upstream rejection known to happen before any write. */
  cancelReservation(id: string) {
    this.write(this.read().filter((row) => row.id !== id || row.upstreamId !== null))
  }

  updateGrants(id: string, revision: number, grants: Grant[], ownerId?: number) {
    const rows = this.read()
    const row = rows.find(item => item.id === id && (item.kind === "shared" ? ownerId === undefined : item.ownerId === ownerId))
    if (!row || !active(row)) throw new KnowledgeStoreError("not_found")
    if (!row.upstreamId) throw new KnowledgeStoreError("library_pending")
    if (row.revision !== revision) throw new KnowledgeStoreError("revision_conflict")
    this.write(rows.map((item) => item.id === id ? { ...row, revision: revision + 1, grants } : item))
  }
}
