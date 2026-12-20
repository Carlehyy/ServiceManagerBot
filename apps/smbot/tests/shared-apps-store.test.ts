import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { SharedAppsStore, type SharedAppField } from "../src/admin/shared-apps-store.js"

const fields: SharedAppField[] = [
  { id: "field_1", label: "交接事项", type: "text", required: true },
  { id: "field_2", label: "优先级", type: "select", required: true, options: ["高", "普通"] },
]
const dirs: string[] = []

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe("SharedAppsStore", () => {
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
    expect((store.db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version).toBe(2)
    store.close()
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
