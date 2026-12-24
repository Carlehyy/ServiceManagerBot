import { defaultAppCategory, isAppCategory, type AppCategory } from "./shared-app-categories.js"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, renameSync } from "node:fs"
import { WebVersions, WEB_VERSION_SCHEMA } from "./shared-web-versions.js"
import { decodeWebIcon } from "./shared-web-package.js"
import { isAppIconColor, isAppIconPreset, type AppIconColor, type AppIconPreset, type WebPackage, type SharedAppBasics } from "./shared-web-contract.js"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  normalizeAppBasics,
  normalizeSharedAppFields,
  normalizeSharedAppKind,
  normalizeSharedAppRecordValues,
  validateStoredSharedApp,
  validateStoredSharedAppRecord,
  type SharedAppField,
  type SharedAppFieldType,
  type SharedAppKind,
} from "./shared-apps-validation.js"

export type { SharedAppField, SharedAppFieldType, SharedAppKind }
export interface SharedApp {
  id: string
  ownerId: number
  kind: SharedAppKind
  iconColor?: AppIconColor
  appIcon?: AppIconPreset | "custom"
  category?: AppCategory
  name: string
  description: string
  fields: SharedAppField[]
  published: boolean
  revision: number
  createdAt: number
  updatedAt: number
}
export interface SharedAppRecord {
  id: string
  appId: string
  ownerId: number
  values: Record<string, string>
  fields: SharedAppField[]
  createdAt: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shared_apps (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'form', name TEXT NOT NULL, description TEXT NOT NULL,
  fields_json TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
  created_at REAL NOT NULL, updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_app_icons (
  app_id TEXT PRIMARY KEY REFERENCES shared_apps(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, png BLOB,
  CHECK ((kind='custom' AND png IS NOT NULL) OR (kind<>'custom' AND png IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_shared_apps_published ON shared_apps(published, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_shared_apps_owner ON shared_apps(owner_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS shared_app_records (
  id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES shared_apps(id) ON DELETE CASCADE,
  owner_id INTEGER NOT NULL, values_json TEXT NOT NULL, fields_json TEXT NOT NULL, created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_app_records_app ON shared_app_records(app_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_shared_app_records_owner ON shared_app_records(app_id, owner_id, created_at DESC);
`

const DB_VERSION = 5
const ICON_KIND = "(SELECT kind FROM shared_app_icons WHERE app_id=a.id) AS app_icon"
const MAX_APP_COUNT = 1000
const MAX_RECORD_COUNT = 20_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export type SaveAppResult = { kind: "saved"; app: SharedApp } | { kind: "missing" } | { kind: "conflict" }

function appRow(value: unknown): SharedApp | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  try {
    const kind = normalizeSharedAppKind(row.kind)
    if (!kind) return null
    const fields = normalizeSharedAppFields(JSON.parse(String(row.fields_json)), kind)
    if (!fields || typeof row.id !== "string" || !UUID_RE.test(row.id) || !Number.isSafeInteger(row.owner_id) || (row.owner_id as number) < 1
      || typeof row.name !== "string" || typeof row.description !== "string"
      || (row.published !== 0 && row.published !== 1) || !Number.isSafeInteger(row.revision) || (row.revision as number) < 1
      || typeof row.created_at !== "number" || !Number.isFinite(row.created_at)
      || typeof row.updated_at !== "number" || !Number.isFinite(row.updated_at)) return null
    if (row.category != null && !isAppCategory(row.category)) return null
    if (row.icon_color != null && !isAppIconColor(row.icon_color)) return null
    if (row.app_icon != null && row.app_icon !== "custom" && !isAppIconPreset(row.app_icon)) return null
    const app: SharedApp = {
      ...(row.icon_color != null ? { iconColor: row.icon_color } : {}),
      ...(row.app_icon != null ? { appIcon: row.app_icon } : {}),
      ...(row.category != null ? { category: row.category } : {}),
      id: row.id, ownerId: row.owner_id as number, kind, name: row.name, description: row.description,
      fields, published: row.published === 1, revision: row.revision as number,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }
    return validateStoredSharedApp(app) ? app : null
  } catch { return null }
}

function recordRow(value: unknown): SharedAppRecord | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  try {
    const fields = normalizeSharedAppFields(JSON.parse(String(row.fields_json)))
    const values = JSON.parse(String(row.values_json)) as unknown
    if (!fields || typeof row.id !== "string" || !UUID_RE.test(row.id) || typeof row.app_id !== "string" || !UUID_RE.test(row.app_id)
      || !Number.isSafeInteger(row.owner_id) || (row.owner_id as number) < 1 || typeof row.created_at !== "number" || !Number.isFinite(row.created_at)) return null
    const normalized = normalizeSharedAppRecordValues({ fields }, values, true)
    if (!normalized) return null
    const record: SharedAppRecord = {
      id: row.id, appId: row.app_id, ownerId: row.owner_id as number,
      values: normalized, fields, createdAt: row.created_at,
    }
    return validateStoredSharedAppRecord(record) ? record : null
  } catch { return null }
}

export class SharedAppsStore {
  readonly db: DatabaseSync
  readonly web: WebVersions
  private readonly cleanup: NodeJS.Timeout
  private closed = false
  private lock: DatabaseSync | null = null

  constructor(file: string | null = null, private readonly now = () => Date.now() / 1000) {
    let db: DatabaseSync | null = null
    try {
      if (file && file !== ":memory:") {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        db = new DatabaseSync(file)
        try { chmodSync(file, 0o600) } catch { /* Windows ACL 由运行账号控制 */ }
        this.lock = new DatabaseSync(`${file}.lock`)
        try {
          this.lock.exec("PRAGMA journal_mode=MEMORY")
          this.lock.exec("PRAGMA busy_timeout=1000")
          this.lock.exec("BEGIN IMMEDIATE")
        } catch (error) {
          const code = (error as { errcode?: unknown }).errcode
          try { this.lock.close() } catch { /* 锁库收尾不覆盖占用判断 */ }
          this.lock = null
          // 另一个服务正在使用同一份库时，继续打开数据库但不持有启动锁；轻量应用没有需要在启动时收敛的运行态。
          // 锁库打不开或损坏仍然是初始化故障，不能悄悄降级。
          if (!(typeof code === "number" && (code & 0xff) === 5)) {
            throw new Error(`轻量应用锁库不可用（${file}.lock）: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
          }
        }
      } else db = new DatabaseSync(":memory:")
      this.db = db
      this.web = new WebVersions(db)
      this.db.exec("PRAGMA foreign_keys=ON")
      this.db.exec("PRAGMA busy_timeout=5000")
      this.db.exec("PRAGMA journal_mode=WAL")
      const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0)
      if (version > DB_VERSION) throw new Error("轻量应用数据库版本高于当前服务支持版本")
      if (file && file !== ":memory:" && version > 0 && version < DB_VERSION) {
        // Capture committed WAL data before migrating.
        const directory = mkdtempSync(`${file}.pre-v${DB_VERSION}-`)
        const pending = path.join(directory, "backup.tmp")
        this.db.prepare("VACUUM INTO ?").run(pending)
        renameSync(pending, path.join(directory, "backup.db"))
      }
      this.db.exec("BEGIN IMMEDIATE")
      try {
        this.db.exec(SCHEMA)
        this.db.exec(WEB_VERSION_SCHEMA)
        const hasKind = () => (this.db.prepare("PRAGMA table_info(shared_apps)").all() as Array<{ name?: unknown }>)
          .some(column => column.name === "kind")
        if (!hasKind()) {
          try { this.db.exec("ALTER TABLE shared_apps ADD COLUMN kind TEXT NOT NULL DEFAULT 'form'") }
          catch (error) {
            // 多个进程同时启动时可能有一个已经补上列；确认列存在后继续，否则按初始化失败处理。
            if (!hasKind()) throw error
          }
        }
        // Nullable, additive metadata. Earlier v3 builds use named columns and ignore it.
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('shared_apps') WHERE name='category'").get()) {
          this.db.exec("ALTER TABLE shared_apps ADD COLUMN category TEXT")
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('shared_apps') WHERE name='icon_color'").get()) {
          this.db.exec("ALTER TABLE shared_apps ADD COLUMN icon_color TEXT")
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('shared_apps') WHERE name='trash_until'").get()) {
          this.db.exec("ALTER TABLE shared_apps ADD COLUMN trash_until REAL CHECK(trash_until IS NULL OR (published=0 AND typeof(trash_until)='real' AND trash_until>0))")
          this.db.exec("ALTER TABLE shared_apps ADD COLUMN archive_of TEXT CHECK(archive_of IS NULL OR (published=0 AND kind='form' AND trash_until IS NULL))")
        }
        this.db.exec("CREATE INDEX IF NOT EXISTS idx_shared_trash ON shared_apps(trash_until) WHERE trash_until IS NOT NULL")
        this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_archive ON shared_apps(archive_of) WHERE archive_of IS NOT NULL")
        this.purgeExpired()
        this.db.exec(`PRAGMA user_version=${DB_VERSION}`)
        this.db.exec("COMMIT")
      } catch (error) {
        try { this.db.exec("ROLLBACK") } catch { /* 保留原始初始化错误 */ }
        throw error
      }
      this.cleanup = setInterval(() => {
        try { this.purgeExpired() } catch { /* Retry on next tick or trash request. */ }
      }, 60_000).unref()
    } catch (error) {
      try { this.lock?.close() } catch { /* 初始化收尾不覆盖原始错误 */ }
      this.lock = null
      try { db?.close() } catch { /* 初始化收尾不覆盖原始错误 */ }
      throw error
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch { /* 连接失效时仍抛出原始错误 */ }
      throw error
    }
  }

  private purgeExpired(): void {
    const now = this.now()
    if (this.db.prepare("SELECT 1 FROM shared_apps WHERE trash_until<=? LIMIT 1").get(now)) {
      this.db.prepare("DELETE FROM shared_apps WHERE trash_until<=?").run(now)
    }
  }

  hasRecoverable(ownerId: number) {
    return !!this.db.prepare("SELECT 1 FROM shared_apps WHERE owner_id=? AND trash_until>? LIMIT 1").get(ownerId, this.now())
  }

  listTrash(ownerId: number) {
    this.purgeExpired()
    return this.db.prepare(`SELECT * FROM shared_apps WHERE owner_id=? AND trash_until IS NOT NULL
      ORDER BY trash_until DESC,id`).all(ownerId).map(row => {
      const app = appRow(row)
      if (!app || typeof row.trash_until !== "number" || !Number.isFinite(row.trash_until)) throw new Error("回收站记录损坏")
      return { id: app.id, name: app.name, kind: app.kind, revision: app.revision, expiresAt: row.trash_until }
    })
  }

  // Keep each contributor's records accessible through history, never through the deleted link.
  // This private form is a record container only. It cannot be opened or published by the creator.
  private detachRecords(app: SharedApp) {
    if (!this.db.prepare("SELECT 1 FROM shared_app_records WHERE app_id=? AND owner_id<>? LIMIT 1").get(app.id, app.ownerId)) return
    if (app.kind !== "form") throw new Error("轻量应用记录损坏")
    const historyId = randomUUID()
    this.db.prepare(`INSERT INTO shared_apps (id,owner_id,kind,name,description,fields_json,created_at,updated_at,archive_of)
      SELECT ?,owner_id,kind,name,'',fields_json,created_at,updated_at,id FROM shared_apps WHERE id=?`).run(historyId, app.id)
    this.db.prepare("UPDATE shared_app_records SET app_id=? WHERE app_id=? AND owner_id<>?").run(historyId, app.id, app.ownerId)
  }

  deleteApp(ownerId: number, id: string, revision: number) {
    return this.transaction(() => {
      const app = this.get(id)
      if (!app || app.ownerId !== ownerId) return "missing"
      if (app.revision !== revision) return "conflict"
      this.detachRecords(app)
      this.db.prepare("DELETE FROM shared_apps WHERE id=?").run(id)
      return "ok"
    })
  }

  changeTrash(ownerId: number, id: string, revision: number, action: "restore" | "purge") {
    return this.transaction(() => {
      const now = this.now()
      const row = this.db.prepare("SELECT * FROM shared_apps WHERE id=? AND owner_id=? AND archive_of IS NULL").get(id, ownerId)
      if (!row) return "missing"
      if (typeof row.trash_until !== "number" || row.trash_until <= now) return "missing"
      const app = appRow(row)
      if (!app) throw new Error("轻量应用记录损坏")
      if (app.revision !== revision) return "conflict"
      if (action === "restore") {
        const history = this.db.prepare("SELECT id FROM shared_apps WHERE archive_of=? AND owner_id=?").get(id, ownerId)
        if (history) {
          this.db.prepare("UPDATE shared_app_records SET app_id=? WHERE app_id=?").run(id, history.id!)
          this.db.prepare("DELETE FROM shared_apps WHERE id=?").run(history.id!)
        }
        this.db.prepare("UPDATE shared_apps SET published=0,trash_until=NULL,revision=revision+1,updated_at=? WHERE id=?").run(now, id)
      } else if (action === "purge") {
        this.db.prepare("DELETE FROM shared_apps WHERE id=?").run(id)
      } else return "missing"
      return "ok"
    })
  }

  private ensureAppCapacity(): void {
    this.purgeExpired()
    const total = Number((this.db.prepare("SELECT COUNT(*) AS total FROM shared_apps WHERE archive_of IS NULL").get() as { total: number }).total)
    if (total >= MAX_APP_COUNT) throw new Error("轻量应用数量已达上限")
  }

  private ensureRecordCapacity(appId: string): void {
    const total = Number((this.db.prepare("SELECT COUNT(*) AS total FROM shared_app_records WHERE app_id=?").get(appId) as { total: number }).total)
    if (total >= MAX_RECORD_COUNT) throw new Error("轻量应用记录数量已达上限")
  }

  create(ownerId: number, name: string, description: string, fields: SharedAppField[], kind: SharedAppKind = "form"): SharedApp {
    const normalizedKind = normalizeSharedAppKind(kind)
    const normalizedFields = normalizedKind ? normalizeSharedAppFields(fields, normalizedKind) : null
    if (!normalizedKind || normalizedKind === "web" || !normalizedFields) throw new Error("轻量应用字段无效")
    return this.transaction(() => {
      this.ensureAppCapacity()
      const now = this.now()
      const app: SharedApp = {
        id: randomUUID(), ownerId, kind: normalizedKind, name, description, fields: normalizedFields,
        published: false, revision: 1, createdAt: now, updatedAt: now,
      }
      this.db.prepare(`INSERT INTO shared_apps (id,owner_id,kind,name,description,fields_json,published,revision,created_at,updated_at)
        VALUES (?,?,?,?,?,?,0,1,?,?)`).run(app.id, ownerId, normalizedKind, name, description, JSON.stringify(normalizedFields), now, now)
      return app
    })
  }

  list(userId: number): SharedApp[] {
    const rows = this.db.prepare(`
      SELECT a.*, ${ICON_KIND} FROM shared_apps a
      WHERE a.trash_until IS NULL AND ((a.archive_of IS NULL AND (a.published=1 OR a.owner_id=?)) OR (a.kind='form' AND EXISTS (
        SELECT 1 FROM shared_app_records r WHERE r.app_id=a.id AND r.owner_id=?
      ))) ORDER BY a.updated_at DESC,a.id DESC`).all(userId, userId)
    const apps = rows.map(appRow)
    if (apps.some(app => !app)) throw new Error("轻量应用记录损坏")
    return apps as SharedApp[]
  }

  get(id: string, contributorId?: number): SharedApp | null {
    const row = this.db.prepare(`SELECT a.*, ${ICON_KIND} FROM shared_apps a WHERE id=? AND trash_until IS NULL
      AND (archive_of IS NULL OR EXISTS (SELECT 1 FROM shared_app_records WHERE app_id=a.id AND owner_id=?))`)
      .get(id, contributorId ?? null)
    if (!row) return null
    const app = appRow(row)
    if (!app) throw new Error("轻量应用记录损坏")
    return app
  }

  hasRecordOwner(appId: string, ownerId: number): boolean {
    const row = this.db.prepare("SELECT 1 AS found FROM shared_app_records WHERE app_id=? AND owner_id=? LIMIT 1").get(appId, ownerId)
    return Boolean(row)
  }

  update(ownerId: number, id: string, revision: number, name: string, description: string, fields: SharedAppField[]): SaveAppResult {
    return this.transaction(() => {
      const app = this.get(id)
      if (!app || app.ownerId !== ownerId) return { kind: "missing" }
      if (app.kind === "web") return { kind: "missing" }
      const normalizedFields = normalizeSharedAppFields(fields, app.kind)
      if (!normalizedFields) throw new Error("轻量应用字段无效")
      if (app.revision !== revision) return { kind: "conflict" }
      const nextRevision = revision + 1
      const now = this.now()
      this.db.prepare("UPDATE shared_apps SET name=?,description=?,fields_json=?,revision=?,updated_at=? WHERE id=? AND owner_id=? AND revision=?")
        .run(name, description, JSON.stringify(normalizedFields), nextRevision, now, id, ownerId, revision)
      return { kind: "saved", app: { ...app, name, description, fields: normalizedFields, revision: nextRevision, updatedAt: now } }
    })
  }

  categorize(ownerId: number, id: string, revision: number, category: AppCategory): SaveAppResult {
    if (!isAppCategory(category)) throw new Error("应用分类无效")
    return this.transaction(() => {
      const app = this.get(id)
      if (!app || app.ownerId !== ownerId) return { kind: "missing" }
      if (app.revision !== revision) return { kind: "conflict" }
      this.db.prepare("UPDATE shared_apps SET category=?, revision=revision+1 WHERE id=? AND owner_id=? AND revision=?")
        .run(category, id, ownerId, revision)
      return { kind: "saved", app: this.get(id)! }
    })
  }

  private saveIcon(id: string, icon: SharedAppBasics["appIcon"]) {
    if (icon === undefined) return
    if (icon === null) {
      this.db.prepare("DELETE FROM shared_app_icons WHERE app_id=?").run(id)
      return
    }
    const preset = isAppIconPreset(icon)
    this.db.prepare(`INSERT INTO shared_app_icons(app_id,kind,png) VALUES (?,?,?)
      ON CONFLICT(app_id) DO UPDATE SET kind=excluded.kind,png=excluded.png`)
      .run(id, preset ? icon : "custom", preset ? null : decodeWebIcon(icon))
  }

  customIcon(id: string) {
    const row = this.db.prepare("SELECT png FROM shared_app_icons WHERE app_id=? AND kind='custom'").get(id)
    return row?.png instanceof Uint8Array ? Buffer.from(row.png) : null
  }

  updateAppBasics(ownerId: number, id: string, revision: number, input: SharedAppBasics): SaveAppResult {
    const basics = normalizeAppBasics(input)
    if (!basics) throw new Error("应用信息无效")
    return this.transaction(() => {
      const app = this.get(id)
      if (!app || app.ownerId !== ownerId) return { kind: "missing" }
      if (app.revision !== revision) return { kind: "conflict" }
      this.db.prepare("UPDATE shared_apps SET name=?,description=?,category=?,icon_color=?,revision=revision+1,updated_at=? WHERE id=?")
        .run(basics.name, basics.description, basics.category, basics.iconColor === undefined ? app.iconColor ?? null : basics.iconColor, this.now(), id)
      this.saveIcon(id, basics.appIcon)
      return { kind: "saved", app: this.get(id)! }
    })
  }

  createWeb(ownerId: number, pkg: WebPackage | Omit<SharedAppBasics, "category">, category?: AppCategory): SharedApp {
    const iconColor = "html" in pkg ? null : pkg.iconColor ?? null
    if (!normalizeAppBasics({ name: pkg.name, description: pkg.description, category: category ?? defaultAppCategory("web"), iconColor })) {
      throw new Error("应用信息无效")
    }
    return this.transaction(() => {
      this.ensureAppCapacity()
      const id = randomUUID()
      const now = this.now()
      this.db.prepare(`INSERT INTO shared_apps (id,owner_id,kind,name,description,fields_json,created_at,updated_at,category,icon_color)
        VALUES (?,?,'web',?,?,'[]',?,?,?,?)`).run(id, ownerId, pkg.name, pkg.description, now, now, category ?? null, iconColor)
      if (!("html" in pkg)) this.saveIcon(id, pkg.appIcon)
      const app = this.get(id)!
      if ("html" in pkg) this.web.stage(app, pkg, now)
      return app
    })
  }

  changeWeb(ownerId: number, id: string, revision: number, action:
    { type: "upload"; pkg: WebPackage } | { type: "activate" | "remove"; versionId: string }
  ): SaveAppResult {
    return this.transaction(() => {
      const app = this.get(id)
      if (!app || app.kind !== "web" || app.ownerId !== ownerId) return { kind: "missing" }
      if (app.revision !== revision) return { kind: "conflict" }
      const now = this.now()
      if (action.type === "upload") this.web.stage(app, action.pkg, now)
      else {
        const versions = this.web.list(id)
        const target = versions.find(item => item.id === action.versionId)
        if (!target || target.state === "current") return { kind: "missing" }
        if (action.type === "activate") {
          if (!this.web.activate(id, target.id)) return { kind: "missing" }
        } else {
          this.db.prepare("DELETE FROM shared_web_versions WHERE app_id=? AND id=?").run(id, target.id)
        }
      }
      // A private draft must not move a published card to the top of everybody's directory.
      const updatedAt = action.type === "activate" || !app.published ? now : app.updatedAt
      this.db.prepare("UPDATE shared_apps SET revision=revision+1,updated_at=? WHERE id=?").run(updatedAt, id)
      return { kind: "saved", app: this.get(id)! }
    })
  }

  publish(ownerId: number, id: string, revision: number, published: boolean): SaveAppResult | { kind: "empty" } {
    return this.transaction(() => {
      const app = this.get(id)
      if (!app || app.ownerId !== ownerId) return { kind: "missing" }
      if (app.revision !== revision) return { kind: "conflict" }
      if (published && app.kind === "web") {
        const version = this.web.summary(app, ownerId)
        if (!version) return { kind: "empty" }
        if (version.id === version.draftId) {
          if (!this.web.activate(id, version.id)) return { kind: "missing" }
        } else if (!this.web.read(id, version.id)) return { kind: "missing" }
      }
      const nextRevision = revision + 1
      const now = this.now()
      this.db.prepare("UPDATE shared_apps SET published=?,revision=?,updated_at=? WHERE id=? AND owner_id=? AND revision=?")
        .run(published ? 1 : 0, nextRevision, now, id, ownerId, revision)
      return { kind: "saved", app: { ...app, published, revision: nextRevision, updatedAt: now } }
    })
  }

  createRecord(app: SharedApp, ownerId: number, values: Record<string, string>): SharedAppRecord {
    if (app.kind !== "form") throw new Error("轻量应用不支持记录")
    const normalized = normalizeSharedAppRecordValues(app, values, true)
    if (!normalized) throw new Error("轻量应用记录内容无效")
    return this.transaction(() => {
      this.ensureRecordCapacity(app.id)
      const actual = this.get(app.id)
      if (!actual || (!actual.published && actual.ownerId !== ownerId) || actual.revision !== app.revision) throw new Error("轻量应用已更新，请刷新后重试")
      if (actual.kind !== "form") throw new Error("轻量应用不支持记录")
      const record: SharedAppRecord = {
        id: randomUUID(), appId: app.id, ownerId, values: normalized, fields: actual.fields, createdAt: this.now(),
      }
      this.db.prepare("INSERT INTO shared_app_records (id,app_id,owner_id,values_json,fields_json,created_at) VALUES (?,?,?,?,?,?)")
        .run(record.id, record.appId, record.ownerId, JSON.stringify(record.values), JSON.stringify(record.fields), record.createdAt)
      return record
    })
  }

  listRecords(appId: string, offset: number, limit: number, ownerId?: number): { records: SharedAppRecord[]; total: number } {
    const where = ownerId === undefined ? "app_id=?" : "app_id=? AND owner_id=?"
    const args = ownerId === undefined ? [appId] : [appId, ownerId]
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS total FROM shared_app_records WHERE ${where}`).get(...args) as { total: number }).total)
    const rows = this.db.prepare(`SELECT * FROM shared_app_records WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset)
    const records = rows.map(recordRow)
    if (records.some(record => !record)) throw new Error("轻量应用记录损坏")
    return { records: records as SharedAppRecord[], total }
  }

  updateRecord(ownerId: number, appId: string, id: string, values: Record<string, string>): SharedAppRecord | null {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM shared_app_records WHERE id=? AND app_id=? AND owner_id=?").get(id, appId, ownerId)
      if (!row) return null
      const current = recordRow(row)
      if (!current) throw new Error("轻量应用记录损坏")
      const app = this.get(appId, ownerId)
      if (!app) return null
      if (app.kind !== "form") throw new Error("轻量应用不支持记录")
      const normalized = normalizeSharedAppRecordValues(app, values, true)
      if (!normalized) throw new Error("轻量应用记录内容无效")
      this.db.prepare("UPDATE shared_app_records SET values_json=?,fields_json=? WHERE id=? AND app_id=? AND owner_id=?")
        .run(JSON.stringify(normalized), JSON.stringify(app.fields), id, appId, ownerId)
      return { ...current, values: normalized, fields: app.fields }
    })
  }

  deleteRecord(ownerId: number, appId: string, id: string): boolean {
    return this.transaction(() => {
      if (!this.get(appId, ownerId)) return false
      const result = this.db.prepare("DELETE FROM shared_app_records WHERE id=? AND app_id=? AND owner_id=?").run(id, appId, ownerId)
      if (!result.changes) return false
      this.db.prepare(`DELETE FROM shared_apps WHERE id=? AND archive_of IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM shared_app_records WHERE app_id=?)`).run(appId, appId)
      return true
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.cleanup)
    try { this.db.close() } finally {
      try { this.lock?.exec("ROLLBACK") } catch { /* 已提交或连接关闭 */ }
      try { this.lock?.close() } catch { /* 关闭幂等 */ }
      this.lock = null
    }
  }
}
