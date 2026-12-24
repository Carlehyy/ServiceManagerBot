import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SharedAppsStore, type SharedAppField } from "../src/admin/shared-apps-store.js"

const fields: SharedAppField[] = [
  { id: "field_1", label: "交接事项", type: "text", required: true },
  { id: "field_2", label: "优先级", type: "select", required: true, options: ["高", "普通"] },
]
const dirs: string[] = []

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

// 旧版本已经存下的截止时间，新服务不能再生成或延长它。
function seedLegacyTrash(store: SharedAppsStore, id: string, now = Date.now() / 1000) {
  store.db.prepare("UPDATE shared_apps SET published=0,trash_until=?,revision=revision+1 WHERE id=?")
    .run(now + 30 * 86400, id)
}

describe("SharedAppsStore", () => {
  it("无人访问时也自动清理，关闭实例时停止清理任务", () => {
    vi.useFakeTimers()
    const store = new SharedAppsStore()
    try {
      const app = store.createWeb(11, { name: "空应用", description: "" })
      seedLegacyTrash(store, app.id)
      vi.setSystemTime(Date.now() + 30 * 86400_000)
      vi.advanceTimersByTime(60_000)
      expect(store.db.prepare("SELECT id FROM shared_apps").all()).toEqual([])
      store.close()
      expect(vi.getTimerCount()).toBe(0)
    } finally { store.close(); vi.useRealTimers() }
  })

  it("从 v4 升级保留空应用，删除再恢复跨重启仍生效", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-trash-upgrade-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    const old = new SharedAppsStore(file)
    const app = old.createWeb(11, { name: "空应用", description: "" }, "ops")
    old.db.exec(`DROP INDEX idx_shared_archive; DROP INDEX idx_shared_trash;
      ALTER TABLE shared_apps DROP COLUMN archive_of;
      ALTER TABLE shared_apps DROP COLUMN trash_until; PRAGMA user_version=4`)
    old.close()
    const store = new SharedAppsStore(file)
    try {
      expect(store.list(11)).toEqual([app])
      seedLegacyTrash(store, app.id)
    } finally { store.close() }
    const reopened = new SharedAppsStore(file)
    try {
      expect(reopened.list(11)).toEqual([])
      expect(reopened.changeTrash(11, app.id, 2, "restore")).toBe("ok")
      expect(reopened.get(app.id)).toMatchObject({ name: app.name, revision: 3, category: "ops" })
      expect(readdirSync(dir).filter(name => name.startsWith("shared.db.pre-v5-"))).toHaveLength(1)
    } finally { reopened.close() }
  })

  it("旧库升级不重置恢复期限，图标独立于发布包并在重启后保留", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-icons-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    let now = 100
    const old = new SharedAppsStore(file, () => now)
    const pkg = { name: "工时", description: "", html: "<p>工时</p>", version: "1", releaseNotes: "",
      icon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }
    const app = old.createWeb(11, pkg)
    const version = old.web.list(app.id)[0]!.id
    seedLegacyTrash(old, app.id, now)
    old.db.exec("DROP TABLE shared_app_icons; ALTER TABLE shared_apps DROP COLUMN icon_color")
    old.close()
    now += 29 * 86400
    const store = new SharedAppsStore(file, () => now)
    const basics = { name: pkg.name, description: "", category: "tools" as const }
    try {
      expect(store.listTrash(11)[0]?.expiresAt).toBe(now + 86400)
      expect(store.deleteApp(11, app.id, 2)).toBe("missing")
      expect(store.changeTrash(11, app.id, 2, "restore")).toBe("ok")
      expect(store.updateAppBasics(11, app.id, 3, { ...basics, appIcon: "calculator", iconColor: "teal" }).kind).toBe("saved")
    } finally { store.close() }
    const restarted = new SharedAppsStore(file, () => now)
    try {
      expect(restarted.get(app.id)).toMatchObject({ appIcon: "calculator", iconColor: "teal" })
      expect(restarted.updateAppBasics(11, app.id, 4, { ...basics, appIcon: null }).kind).toBe("saved")
      expect(restarted.get(app.id)?.appIcon).toBeUndefined()
      expect(restarted.web.read(app.id, version)).toEqual(pkg)
    } finally { restarted.close() }
  })

  it("保留满 30 天，重启补清到期版本，过期后不能恢复", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-trash-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    let now = 100
    const store = new SharedAppsStore(file, () => now)
    const app = store.createWeb(11, { name: "工具", version: "1", html: "<p>1</p>", releaseNotes: "", description: "" })
    try {
      seedLegacyTrash(store, app.id, now)
      now += 30 * 86400 - 1
      expect(store.listTrash(11)[0]?.expiresAt).toBe(now + 1)
      expect(store.web.list(app.id)).toHaveLength(1)
      const other = store.create(11, "资讯", "", [], "aihot")
      seedLegacyTrash(store, other.id, now)
      now++
      expect(store.changeTrash(11, app.id, 2, "restore")).toBe("missing")
    } finally { store.close() }
    const next = new SharedAppsStore(file, () => now)
    try {
      expect(next.web.list(app.id)).toEqual([])
      expect(next.listTrash(11).map(x => x.name)).toEqual(["资讯"])
      now += 30 * 86400
      expect(next.listTrash(11)).toEqual([])
      expect(next.db.prepare("SELECT * FROM shared_apps").all()).toEqual([])
    } finally { next.close() }
  })

  it("归档提交记录后写入失败会回滚，应用仍共享且不丢记录", () => {
    const store = new SharedAppsStore()
    try {
      const app = store.create(11, "事项", "", fields)
      store.publish(11, app.id, 1, true)
      const shared = store.get(app.id)!
      const record = store.createRecord(shared, 22, { field_1: "交接", field_2: "高" })
      store.db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON shared_apps
        BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`)
      expect(() => store.deleteApp(11, app.id, 2)).toThrow("synthetic failure")
      expect(store.list(22)).toEqual([shared])
      expect(store.listRecords(app.id, 0, 10).records).toEqual([record])
      expect(store.listTrash(11)).toEqual([])
    } finally { store.close() }
  })

  it("还原旧数据后永久删除仍保护其他提交人，最后一条记录删掉后释放历史", () => {
    const store = new SharedAppsStore(null)
    try {
      const app = store.create(11, "事项", "", fields)
      store.publish(11, app.id, 1, true)
      const shared = store.get(app.id)!
      const [own, member] = [11,22,33].map(id => store.createRecord(shared, id, { field_1: String(id), field_2: "高" }))
      // 模拟旧版已归档的其他成员记录。
      const history = store.create(11, "事项", "", fields)
      store.db.prepare("UPDATE shared_apps SET archive_of=? WHERE id=?").run(app.id, history.id)
      store.db.prepare("UPDATE shared_app_records SET app_id=? WHERE app_id=? AND owner_id<>11").run(history.id, app.id)
      seedLegacyTrash(store, app.id)
      expect(store.list(11)).toEqual([])
      const archive = store.list(22)[0]!
      expect(archive.id).not.toBe(app.id)
      expect(store.publish(11, archive.id, 1, true)).toEqual({ kind: "missing" })
      expect(store.deleteApp(11, archive.id, 1)).toBe("missing")
      expect(store.changeTrash(11, app.id, 3, "restore")).toBe("ok")
      expect(store.listRecords(app.id, 0, 10).total).toBe(3)
      expect(store.list(22).map(x => x.id)).toEqual([app.id])
      expect(store.deleteApp(11, app.id, 4)).toBe("ok")
      expect(store.db.prepare("SELECT id FROM shared_app_records WHERE id=?").get(own!.id)).toBeUndefined()
      const id = store.list(22)[0]!.id
      expect(store.listRecords(id, 0, 20, 22).records).toEqual([{ ...member, appId: id }])
      expect(store.deleteRecord(22, id, member!.id)).toBe(true)
      expect(store.list(22)).toEqual([])
      const last = store.listRecords(id, 0, 20, 33).records[0]!
      expect(store.deleteRecord(33, id, last.id)).toBe(true)
      expect(store.db.prepare("SELECT id FROM shared_apps").all()).toEqual([])
    } finally { store.close() }
  })

  it("保留创建者、发布状态、记录归属与字段快照", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-shared-apps-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    const store = new SharedAppsStore(file, () => 100)
    const app = store.create(11, "交接事项", "团队交接清单", fields)
    expect(store.list(11)).toEqual([app])
    expect(store.list(22)).toEqual([])
    const published = store.publish(11, app.id, app.revision, true)
    expect(published.kind).toBe("saved")
    if (published.kind !== "saved") throw new Error("发布未保存")
    const record = store.createRecord(published.app, 22, { field_1: "检查发布", field_2: "高" })
    expect(store.list(22)).toEqual([published.app])
    expect(store.listRecords(app.id, 0, 20)).toEqual({ records: [record], total: 1 })
    store.close()

    const reopened = new SharedAppsStore(file, () => 200)
    expect(reopened.get(app.id)?.published).toBe(true)
    expect(reopened.listRecords(app.id, 0, 20).records[0]).toMatchObject({ ownerId: 22, values: { field_1: "检查发布" } })
    reopened.close()
  })

  it("私人应用仅创建者可记录，关闭共享后创建者仍可使用", () => {
    const store = new SharedAppsStore(null)
    const app = store.create(11, "事项", "", fields)
    expect(store.createRecord(app, 11, { field_1: "私人记录", field_2: "高" }).ownerId).toBe(11)
    expect(() => store.createRecord(app, 22, { field_1: "不应提交", field_2: "高" })).toThrow()
    const published = store.publish(11, app.id, app.revision, true)
    if (published.kind !== "saved") throw new Error("发布未成功")
    expect(store.createRecord(published.app, 22, { field_1: "共享记录", field_2: "普通" }).ownerId).toBe(22)
    const stopped = store.publish(11, app.id, published.app.revision, false)
    if (stopped.kind !== "saved") throw new Error("停止共享未成功")
    expect(() => store.createRecord(stopped.app, 22, { field_1: "不应提交", field_2: "高" })).toThrow()
    expect(store.createRecord(stopped.app, 11, { field_1: "创建者记录", field_2: "高" }).ownerId).toBe(11)
    store.close()
  })

  it("同一应用保存只接受最新 revision；停止共享后不可再提交", () => {
    const store = new SharedAppsStore(null)
    const app = store.create(11, "事项", "", fields)
    expect(store.update(22, app.id, app.revision, "伪造", "", fields)).toEqual({ kind: "missing" })
    const saved = store.update(11, app.id, app.revision, "新标题", "", fields)
    expect(saved.kind).toBe("saved")
    expect(store.update(11, app.id, app.revision, "过期覆盖", "", fields)).toEqual({ kind: "conflict" })
    if (saved.kind !== "saved") throw new Error("保存未成功")
    const published = store.publish(11, app.id, saved.app.revision, true)
    if (published.kind !== "saved") throw new Error("发布未成功")
    const stopped = store.publish(11, app.id, published.app.revision, false)
    expect(stopped.kind).toBe("saved")
    expect(() => store.createRecord(published.app, 22, { field_1: "不应提交", field_2: "高" })).toThrow()
    store.close()
  })

  it("AI Hot 热点资讯应用不配置字段、不能提交记录，编辑保持类型不变", () => {
    const store = new SharedAppsStore(null)
    const app = store.create(11, "AI 热点资讯", "最近 7 天的热点", [], "aihot")
    expect(app).toMatchObject({ kind: "aihot", fields: [] })
    expect(() => store.create(11, "错误字段", "", fields, "aihot")).toThrow("轻量应用字段无效")
    expect(() => store.create(11, "未知类型", "", [], "unknown" as never)).toThrow("轻量应用字段无效")
    expect(() => store.createRecord(app, 11, {})).toThrow("轻量应用不支持记录")
    expect(() => store.create(11, "空字段表单", "", [])).toThrow("轻量应用字段无效")

    const published = store.publish(11, app.id, app.revision, true)
    if (published.kind !== "saved") throw new Error("发布未成功")
    expect(published.app.kind).toBe("aihot")
    expect(() => store.createRecord(published.app, 22, {})).toThrow("轻量应用不支持记录")
    const updated = store.update(11, app.id, published.app.revision, "AI 热点", "团队共享的资讯页", [])
    if (updated.kind !== "saved") throw new Error("编辑未成功")
    expect(updated.app).toMatchObject({ kind: "aihot", name: "AI 热点", fields: [] })
    expect(() => store.update(11, app.id, updated.app.revision, "AI 热点", "", fields)).toThrow("轻量应用字段无效")
    store.close()
  })

  it("旧版数据库迁移后已有应用默认是表单类型", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-shared-apps-migrate-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    const id = "00000000-0000-4000-8000-000000000001"
    const old = new DatabaseSync(file)
    old.exec(`
      CREATE TABLE shared_apps (
        id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
        fields_json TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL, updated_at REAL NOT NULL
      );
      CREATE TABLE shared_app_records (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES shared_apps(id) ON DELETE CASCADE,
        owner_id INTEGER NOT NULL, values_json TEXT NOT NULL, fields_json TEXT NOT NULL, created_at REAL NOT NULL
      );
      PRAGMA user_version=1;
    `)
    old.prepare("INSERT INTO shared_apps (id,owner_id,name,description,fields_json,published,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, 11, "旧应用", "", JSON.stringify(fields), 1, 1, 100, 100)
    old.close()

    const store = new SharedAppsStore(file, () => 200)
    expect(store.get(id)).toMatchObject({ id, kind: "form", name: "旧应用", published: true })
    expect((store.db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version).toBe(5)
    store.close()
  })

  it("升级前备份 v2 库的已提交记录，重启不重复备份", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-before-upgrade-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    const old = new SharedAppsStore(file)
    const app = old.create(11, "交接", "", fields)
    old.createRecord(app, 11, { field_1: "检查发布", field_2: "高" })
    // Keep the connection open so the snapshot must include the WAL.
    old.close()
    const writer = new DatabaseSync(file)
    writer.exec("DROP TABLE shared_web_versions; PRAGMA user_version=2; UPDATE shared_apps SET name='交接班'")
    try { new SharedAppsStore(file).close() } finally { writer.close() }
    new SharedAppsStore(file).close()
    const backups = readdirSync(dir).filter(name => name.startsWith("shared.db.pre-v5-"))
    expect(backups).toHaveLength(1)
    const copy = new DatabaseSync(path.join(dir, backups[0]!, "backup.db"), { readOnly: true })
    try {
      expect(copy.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 2 })
      expect(copy.prepare("SELECT name FROM shared_apps WHERE id=?").get(app.id)).toMatchObject({ name: "交接班" })
      expect(copy.prepare("SELECT owner_id FROM shared_app_records WHERE app_id=?").get(app.id)).toMatchObject({ owner_id: 11 })
      expect(copy.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" })
    } finally { copy.close() }
  })

  it("已有 v3 库补充分类后保留发布版、私人草稿和成员记录", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "smbot-category-"))
    dirs.push(dir)
    const file = path.join(dir, "shared.db")
    const original = new SharedAppsStore(file, () => 100)
    const form = original.create(11, "交接", "", fields)
    const record = original.createRecord(form, 11, { field_1: "检查发布", field_2: "高" })
    const pkg = { name: "工具", version: "1", html: "<p>1</p>", releaseNotes: "", description: "" }
    const app = original.createWeb(11, pkg)
    original.publish(11, app.id, 1, true)
    original.changeWeb(11, app.id, 2, { type: "upload", pkg: { ...pkg, version: "2" } })
    const versions = original.web.list(app.id)
    original.db.exec("ALTER TABLE shared_apps DROP COLUMN category; PRAGMA user_version=3")
    original.close()

    const upgraded = new SharedAppsStore(file, () => 200)
    try {
      expect(upgraded.categorize(11, app.id, 3, "ops").kind).toBe("saved")
    } finally { upgraded.close() }
    const reopened = new SharedAppsStore(file)
    try {
      expect(readdirSync(dir).filter(name => name.startsWith("shared.db.pre-v5-"))).toHaveLength(1)
      expect(reopened.list(22)).toMatchObject([{ id: app.id, category: "ops", revision: 4, updatedAt: 100 }])
      expect(reopened.web.list(app.id)).toEqual(versions)
      expect(reopened.listRecords(form.id, 0, 20).records).toEqual([record])
    } finally { reopened.close() }
  })

  it("持久化当前网页和草稿，损坏或超限的更新保留原版本", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "web-versions-"))
    dirs.push(dir)
    const file = path.join(dir, "apps.db")
    const original = new SharedAppsStore(file)
    const pkg = { name: "原版", version: "1", html: "<p>1</p>", releaseNotes: "", description: "" }
    const app = original.createWeb(11, pkg)
    original.publish(11, app.id, 1, true)
    original.changeWeb(11, app.id, 2, { type: "upload", pkg: { ...pkg, name: "新版", html: "<p>2</p>" } })
    original.close()
    const store = new SharedAppsStore(file)
    try {
      const versions = store.web.list(app.id)
      const draft = versions.find(v => v.state === "draft")!
      const active = versions.find(v => v.state === "current")!
      expect(store.web.read(app.id, draft.id)?.name).toBe("新版")
      expect(store.list(22)[0]?.name).toBe("原版")
      store.db.prepare("UPDATE shared_web_versions SET html=? WHERE id=?").run("<p>corrupt</p>", draft.id)
      expect(() => store.changeWeb(11, app.id, 3, { type: "activate", versionId: draft.id })).toThrow()
      expect(store.get(app.id)?.revision).toBe(3)
      expect(store.web.read(app.id, active.id)).toEqual(pkg)
      store.db.prepare("UPDATE shared_web_versions SET bytes=? WHERE id=?").run(64 * 1024 * 1024, active.id)
      expect(() => store.changeWeb(11, app.id, 3, { type: "upload", pkg })).toThrow("存储空间")
      expect(store.web.list(app.id)).toEqual(versions)
    } finally { store.close() }
  })

  it("同名应用版本不得混用，删除唯一草稿保留空应用，旧版轮替不误删当前版本", () => {
    const store = new SharedAppsStore()
    const pkg = { name: "同名", version: "1", html: "<p>1</p>", releaseNotes: "", description: "" }
    try {
      const first = store.createWeb(11, pkg)
      const second = store.createWeb(11, pkg)
      const versionId = store.web.summary(first, 11)!.id
      expect(store.changeWeb(11, second.id, 1, { type: "activate", versionId }).kind).toBe("missing")
      expect(store.changeWeb(11, first.id, 1, { type: "remove", versionId }).kind).toBe("saved")
      expect(store.get(first.id)).toMatchObject({ name: "同名", published: false, revision: 2 })
      expect(store.web.list(first.id)).toHaveLength(0)
      store.publish(11, second.id, 1, true)
      for (let i = 1; i <= 12; i++) {
        store.changeWeb(11, second.id, 2 * i, { type: "upload", pkg: { ...pkg, version: String(i + 1) } })
        const draft = store.web.list(second.id).find(v => v.state === "draft")!
        store.changeWeb(11, second.id, 2 * i + 1, { type: "activate", versionId: draft.id })
      }
      expect(store.web.list(second.id)).toHaveLength(11)
      expect(store.web.summary(second, 22)?.version).toBe("13")
    } finally { store.close() }
  })

  it("删除记录同时校验记录提交者和应用", () => {
    const store = new SharedAppsStore(null)
    const app = store.create(11, "事项", "", fields)
    const published = store.publish(11, app.id, app.revision, true)
    if (published.kind !== "saved") throw new Error("发布未成功")
    const record = store.createRecord(published.app, 22, { field_1: "工作", field_2: "普通" })
    expect(store.deleteRecord(11, app.id, record.id)).toBe(false)
    expect(store.deleteRecord(22, "00000000-0000-4000-8000-000000000000", record.id)).toBe(false)
    expect(store.deleteRecord(22, app.id, record.id)).toBe(true)
    expect(store.deleteRecord(22, app.id, record.id)).toBe(false)
    store.close()
  })

  it("存储内容损坏时读取失败关闭，不悄悄返回不完整数据", () => {
    const store = new SharedAppsStore(null)
    const app = store.create(11, "事项", "", fields)
    const published = store.publish(11, app.id, app.revision, true)
    if (published.kind !== "saved") throw new Error("发布未成功")
    const record = store.createRecord(published.app, 22, { field_1: "工作", field_2: "普通" })

    store.db.prepare("UPDATE shared_apps SET fields_json=? WHERE id=?").run("{broken", app.id)
    expect(() => store.get(app.id)).toThrow("轻量应用记录损坏")
    store.db.prepare("UPDATE shared_apps SET fields_json=?, kind=? WHERE id=?").run(JSON.stringify(fields), "weird", app.id)
    expect(() => store.get(app.id)).toThrow("轻量应用记录损坏")
    expect(() => store.list(11)).toThrow("轻量应用记录损坏")
    store.db.prepare("UPDATE shared_apps SET kind=? WHERE id=?").run("form", app.id)
    expect(store.list(11).map(item => item.id)).toEqual([app.id])

    store.db.prepare("UPDATE shared_apps SET fields_json=? WHERE id=?").run(JSON.stringify(fields), app.id)
    store.db.prepare("UPDATE shared_app_records SET values_json=? WHERE id=?").run(JSON.stringify({ field_1: "工作", field_2: "未知" }), record.id)
    expect(() => store.listRecords(app.id, 0, 20)).toThrow("轻量应用记录损坏")
    expect(store.get(app.id)?.published).toBe(true)
    store.close()
  })
})
