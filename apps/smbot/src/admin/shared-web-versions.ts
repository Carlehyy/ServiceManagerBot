import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import type { SharedApp } from "./shared-apps-store.js"
import { decodeWebIcon, validateWebPackage, type WebPackage } from "./shared-web-package.js"

// Partial indexes keep a single active release and a single replaceable private draft per app.
export const WEB_VERSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS shared_web_versions (
  id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES shared_apps(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK(state IN ('draft','current','history')),
  created_at REAL NOT NULL, version TEXT NOT NULL, name TEXT NOT NULL,
  description TEXT NOT NULL, notes TEXT NOT NULL, icon TEXT, html TEXT NOT NULL,
  bytes INTEGER NOT NULL, digest TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_web_active ON shared_web_versions(app_id,state) WHERE state!='history';
CREATE INDEX IF NOT EXISTS idx_web_history ON shared_web_versions(app_id,created_at DESC);
`

export class WebLimitError extends Error {}

function digest(pkg: WebPackage) {
  return createHash("sha256").update(JSON.stringify([
    pkg.name, pkg.description, pkg.version, pkg.releaseNotes, pkg.icon ?? null, pkg.html,
  ])).digest("hex")
}

type Version = Omit<WebPackage, "html" | "icon"> & {
  id: string
  state: "current" | "draft" | "history"
  createdAt: number
  hasIcon: number
}

/** All mutations run inside the enclosing SharedAppsStore transaction. */
export class WebVersions {
  constructor(private db: DatabaseSync) {}

  list(appId: string) {
    return this.db.prepare(`SELECT id, state, created_at AS createdAt, version, name, description,
      notes AS releaseNotes, icon IS NOT NULL AS hasIcon FROM shared_web_versions
      WHERE app_id=? ORDER BY created_at DESC,rowid DESC`).all(appId) as Version[]
  }

  summary(app: SharedApp, member: number) {
    const versions = this.list(app.id)
    const current = versions.find(item => item.state === "current")
    const draft = member === app.ownerId ? versions.find(item => item.state === "draft") : undefined
    const shown = current ?? draft
    if (!shown || (app.published && !current) || shown.name !== app.name || shown.description !== app.description) {
      throw new Error("轻量应用版本异常")
    }
    return { id: shown.id, version: shown.version, hasIcon: Boolean(shown.hasIcon), draftId: draft?.id }
  }

  icon(appId: string, id: string) {
    const icon = this.db.prepare("SELECT icon FROM shared_web_versions WHERE app_id=? AND id=?").get(appId, id)?.icon
    return icon == null ? null : decodeWebIcon(icon)
  }

  read(appId: string, id: string) {
    const row = this.db.prepare(`SELECT version, name, description, notes AS releaseNotes, icon, html, digest
      FROM shared_web_versions WHERE app_id=? AND id=?`).get(appId, id)
    if (!row) return null
    const { digest: stored, icon, ...fields } = row
    const pkg = icon === null ? fields : { ...fields, icon }
    if (!validateWebPackage(pkg) || stored !== digest(pkg)) throw new Error("轻量应用内容损坏")
    return pkg
  }

  stage(app: SharedApp, pkg: WebPackage, now: number) {
    if (!validateWebPackage(pkg)) throw new Error("应用文件无效")
    this.db.prepare("DELETE FROM shared_web_versions WHERE app_id=? AND state='draft'").run(app.id)
    const quota = this.db.prepare(`SELECT COALESCE(SUM(v.bytes),0) AS total,
      COALESCE(SUM(CASE WHEN a.owner_id=? THEN v.bytes ELSE 0 END),0) AS owned
      FROM shared_web_versions v JOIN shared_apps a ON a.id=v.app_id`).get(app.ownerId)!
    const bytes = Buffer.byteLength(pkg.html) + (pkg.icon?.length ?? 0)
    if (Number(quota.owned) + bytes > 64 * 1024 * 1024 || Number(quota.total) + bytes > 512 * 1024 * 1024) {
      throw new WebLimitError("应用存储空间不足，请减小文件或清理旧版本")
    }
    this.db.prepare(`INSERT INTO shared_web_versions
      (id,app_id,state,created_at,version,name,description,notes,icon,html,bytes,digest)
      VALUES (?,?,'draft',?,?,?,?,?,?,?,?,?)`).run(randomUUID(), app.id, now, pkg.version, pkg.name,
      pkg.description, pkg.releaseNotes, pkg.icon ?? null, pkg.html, bytes, digest(pkg))
    if (!this.list(app.id).some(item => item.state === "current")) {
      this.db.prepare("UPDATE shared_apps SET name=?,description=? WHERE id=?").run(pkg.name, pkg.description, app.id)
    }
  }

  activate(appId: string, id: string) {
    const pkg = this.read(appId, id)
    if (!pkg) return false
    this.db.prepare("UPDATE shared_web_versions SET state='history' WHERE app_id=? AND state='current'").run(appId)
    this.db.prepare("UPDATE shared_web_versions SET state='current' WHERE app_id=? AND id=?").run(appId, id)
    this.db.prepare("UPDATE shared_apps SET name=?,description=? WHERE id=?").run(pkg.name, pkg.description, appId)
    // Retain the ten most recent previous builds. Never evict the current release or the draft.
    this.db.prepare(`DELETE FROM shared_web_versions WHERE id IN (
      SELECT id FROM shared_web_versions WHERE app_id=? AND state='history'
      ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 10)`).run(appId)
    return true
  }
}
