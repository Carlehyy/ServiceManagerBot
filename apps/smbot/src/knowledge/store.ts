import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { atomicWriteText } from "../config/atomic-write.js"

export const MAX_GRANTS = 200
// Quotas are counted per kind, never as one pool: a full private quota must not turn an administrator's shared create into
// `library_limit`, nor the reverse. parseState holds a loaded registry to the same two numbers. Both quotas filled with the
// widest valid rows (4-byte UTF-8 name and description, 200 grants of 16-digit ids) take about 1.21 MiB, well under the cap.
export const MAX_PRIVATE_LIBRARIES = 500
export const MAX_SHARED_LIBRARIES = 100
export const KNOWLEDGE_STORE_MAX_BYTES = 2 * 1024 * 1024
const LOCAL_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const UPSTREAM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
// Only the KDF parameters produced by admin/auth.ts are accepted, including on disk.
const PASSPHRASE_HASH = /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{86}==$/
export const CONTROL_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u

export interface Grant {
  userId: number
  access: "read" | "manage"
}

interface BaseLibrary { id: string; upstreamId: string | null }
export interface PrivateLibrary extends BaseLibrary {
  kind: "private"
  ownerId: number
  passphraseHash: string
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
  const owners = new Set<number>()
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
      if (!onlyKeys(item, ["id", "kind", "upstreamId", "ownerId", "passphraseHash"])
        || !positiveId(item.ownerId) || owners.has(item.ownerId)
        || typeof item.passphraseHash !== "string" || !PASSPHRASE_HASH.test(item.passphraseHash)) invalid()
      owners.add(item.ownerId)
      result.push({ ...base, kind: "private", ownerId: item.ownerId, passphraseHash: item.passphraseHash })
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

  reservePrivate(ownerId: number, passphraseHash: string): PrivateLibrary {
    const rows = this.read()
    const prior = rows.find((row) => row.kind === "private" && row.ownerId === ownerId)
    if (prior) throw new KnowledgeStoreError(prior.upstreamId ? "library_exists" : "library_pending")
    if (rows.filter((row) => row.kind === "private").length >= MAX_PRIVATE_LIBRARIES) throw new KnowledgeStoreError("library_limit")
    const row: PrivateLibrary = { id: randomUUID(), kind: "private", ownerId, passphraseHash, upstreamId: null }
    this.write([...rows, row])
    return row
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

  updateGrants(id: string, revision: number, grants: Grant[]) {
    const rows = this.read()
    const row = rows.find((item): item is SharedLibrary => item.id === id && item.kind === "shared")
    if (!row) throw new KnowledgeStoreError("not_found")
    if (!row.upstreamId) throw new KnowledgeStoreError("library_pending")
    if (row.revision !== revision) throw new KnowledgeStoreError("revision_conflict")
    this.write(rows.map((item) => item.id === id ? { ...row, revision: revision + 1, grants } : item))
  }

  changePassphrase(id: string, oldHash: string, passphraseHash: string) {
    const rows = this.read()
    const row = rows.find((item): item is PrivateLibrary => item.id === id && item.kind === "private")
    if (!row?.upstreamId || row.passphraseHash !== oldHash) throw new KnowledgeStoreError("not_found")
    this.write(rows.map((item) => item.id === id ? { ...row, passphraseHash } : item))
  }
}
