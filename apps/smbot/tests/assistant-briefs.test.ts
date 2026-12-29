import { randomUUID } from "node:crypto"
import Fastify from "fastify"
import { expect, it, onTestFinished, vi } from "vitest"
import type { PlatformAccount } from "../src/admin/auth.js"
import { projectAccess } from "../src/admin/projects.js"
import { DailyBriefs, briefQuery, scheduled } from "../src/personal-assistant/briefs.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"

const day = "2026-12-28"
const at = (time: string) => Date.parse(day + "T" + time + ":00+08:00")
function setup() {
  const app = Fastify()
  const store = new SmartRoutingStore()
  onTestFinished(async () => { vi.restoreAllMocks(); store.close(); await app.close() })
  const accounts = ["甲", "乙"].map((name, i): PlatformAccount => ({
    id: i + 1, username: "user" + (i + 1), role: "user", enabled: true, email: "", name, mustChangePassword: false,
  }))
  const projects = projectAccess(app, { listPlatformAccounts: () => accounts }, ":memory:")
  const identity = (id: number) => accounts.find(a => a.id === id && a.enabled)?.username
  const restart = () => new DailyBriefs(store.db, projects, identity)
  const briefs = restart()
  const clock = vi.spyOn(Date, "now").mockReturnValue(at("08:59"))
  const owner = projects(1)
  const project = owner.create({ name: "滨江" }).id
  const fields = { assignee: "user1", title: "复验", priority: "high", start: "", due: day, description: "内部原文" }
  const create = (title: string, assignee = "user1") => owner.saveTask("POST", project, { ...fields, title, assignee }).id!
  const enable = (id = 1) => briefs.apply(id, { action: "settings", automatic: true, mine: true, revision: 0 })
  return { briefs, enable, projects, owner, project, create, restart, clock, accounts, fields, db: store.db }
}

it("工作日按人保存一次，重启、不同时区、重复触发、撤权和同名任务不影响核对", () => {
  const { briefs, enable, owner, create, restart, clock, accounts } = setup()
  const first = create("复验")
  create("另一成员私有任务", "user2")
  expect(enable()).toBe(true)
  expect(enable()).toBe(false)
  briefs.tick()
  expect(briefs.view(1).morning).toBeUndefined()
  clock.mockReturnValue(at("09:00"))
  briefs.tick()
  clock.mockReturnValue(at("12:00"))
  owner.progress(first, { revision: 1, progress: 70, action: "block", note: "缺签收单" })
  create("复验")
  const recovered = restart()
  recovered.tick()
  expect(recovered.view(1).morning?.rows).toMatchObject([{ task: { progress: 0 }, changed: true }])
  clock.mockReturnValue(at("18:05"))
  recovered.tick()
  const saved = recovered.view(1)
  expect(saved.evening?.rows).toMatchObject([
    { group: "原计划", before: { progress: 0 }, task: { progress: 70, reason: "缺签收单" } },
    { group: "临时新增" },
  ])
  expect(JSON.stringify(saved)).not.toMatch(/另一成员|内部原文/)
  const capture = vi.fn()
  expect(briefQuery(recovered, 1, "请解读今天的晚报", capture)).toContain("缺签收单")
  expect(capture).toHaveBeenCalledWith({ day, period: "evening", count: expect.any(Number) })
  briefQuery(recovered, 1, "请解读昨天的晚报", capture)
  expect(capture).toHaveBeenCalledTimes(1)
  expect(briefQuery(recovered, 1, "请解读今天的晚报")).toContain('"明日建议":"核实阻碍"')
  expect(briefQuery(recovered, 1, "请解读昨天的晚报")).toMatchObject({ notice: expect.stringContaining("2026-12-27") })
  clock.mockReturnValue(at("08:00") + 86400000)
  expect(briefQuery(recovered, 1, "看看昨晚的晚报")).toContain("缺签收单")
  expect(briefQuery(recovered, 1, "请解读今天的晚报")).toMatchObject({ notice: expect.stringContaining("2026-12-29") })
  expect(recovered.view(2).dates).toEqual([])
  accounts[0]!.enabled = false
  expect(() => recovered.view(1)).toThrow()
  accounts[0]!.enabled = true
  recovered.apply(1, { action: "settings", revision: 1, automatic: false, mine: false })
  expect(recovered.view(1, day).evening?.rows).toEqual([])
  expect(recovered.view(1, day).hidden).toBe(true)
})

it("没有晨报仅报实际，不倒填计划，拒绝跨日操作，停用成员和周末不补跑", () => {
  const { briefs, create, enable, clock, accounts } = setup()
  create("回访")
  enable()
  enable(2)
  accounts[1]!.enabled = false
  clock.mockReturnValue(at("19:00"))
  briefs.tick()
  const view = briefs.view(1)
  expect(view.morning).toBeUndefined()
  expect(view.evening?.rows[0]).toMatchObject({ group: "当日事项", before: undefined })
  expect(briefs.apply(1, { action: "save", kind: "morning", revision: 1, day })).toBe(false)
  expect(briefs.apply(1, { action: "save", kind: "evening", revision: 1, day: "2026-12-27" })).toBe(false)
  accounts[1]!.enabled = true
  expect(briefs.view(2).dates).toEqual([])
  expect(scheduled(at("19:00") - 86400000)).toBeUndefined()
  clock.mockReturnValue(at("19:00") + 10 * 86400000)
  briefs.tick()
  expect(briefs.view(1).dates).toEqual(["2027-01-07"])
  expect(briefs.view(1, day).evening).toBeUndefined()
})

it("多个事项中午关联同一任务后合并展示，保留本人的决定和归属，任务改派后历史不可见", () => {
  const { briefs, db, create, owner, project, projects, fields, clock } = setup()
  const taskId = create("私有复验", "user2")
  const ids = [randomUUID(), randomUUID()]
  for (const id of ids) {
    db.prepare(`INSERT INTO sr_items(id,owner_id,source,rule_id,revision,title,rule_name,status,updated_at,current_run)
      VALUES(?,2,'tickets','assistant','r','客户改约','助理','decision',?,'run')`).run(id, at("08:30"))
  }
  briefs.apply(2, { action: "save", kind: "morning", revision: 0, day })
  expect(briefs.view(2).morning?.rows).toHaveLength(2)
  clock.mockReturnValue(at("14:00"))
  for (const id of ids) {
    db.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,'answer','仅起草',?)").run(id, Date.now())
    db.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,'event','外部私密原文',?)").run(id, Date.now())
  }
  const access = owner.workspace().projects[0]!
  expect(access.id).toBe(project)
  for (const id of ids) projects(2).linkItem(id, { projectId: project, taskId, taskRevision: 1, projectRevision: access.revision })
  briefs.apply(2, { action: "save", kind: "evening", revision: 0, day })
  const result = briefs.view(2)
  expect(result.evening?.rows).toHaveLength(1)
  expect(result.evening?.rows[0]).toMatchObject({ group: "原计划", items: [{ answer: "仅起草" }, { answer: "仅起草" }] })
  expect(JSON.stringify(result)).not.toContain("外部私密原文")
  owner.saveTask("PUT", taskId, { ...fields, revision: 1 })
  expect(briefs.view(2).evening?.rows[0]?.task).toBeUndefined()
})

it("连续 30 个工作日只保留近期快照，停用后不再保存，重新打开不重复", () => {
  const { briefs, db, create, clock, enable, restart } = setup()
  enable()
  create("持续跟进")
  let days = 0
  for (let d = 0; d < 42; d++) {
    for (const h of ["09:00", "18:00"]) {
      const now = at(h) + d * 86400000
      clock.mockReturnValue(now)
      briefs.tick()
      restart().tick()
      const view = briefs.view(1)
      if (d % 7 < 5) {
        expect(view.morning?.rows).toHaveLength(1)
        if (h === "18:00") {
          expect(view.evening?.rows[0]?.group).toBe("原计划")
          days++
        }
      } else expect(view.morning).toBeUndefined()
    }
    expect(Number(db.prepare("SELECT count(*) n FROM sr_briefs").get()?.n)).toBeLessThanOrEqual(12)
  }
  expect(days).toBe(30)
  briefs.apply(1, { action: "settings", revision: 1, mine: true, automatic: false })
  clock.mockReturnValue(at("09:00") + 42 * 86400000)
  briefs.tick()
  expect(briefs.view(1).morning).toBeUndefined()
})

it("提前结算后不补造当日晨报", () => {
  const { briefs, enable, clock } = setup()
  enable()
  briefs.apply(1, { action: "save", day, kind: "evening", revision: 1 })
  clock.mockReturnValue(at("10:00"))
  briefs.tick()
  expect(briefs.view(1).morning).toBeUndefined()
})

it("高峰期优先向经理展示待决事项、项目进度和本人决定，普通回执不挤掉决定", () => {
  const { briefs, db, create, enable, clock } = setup()
  enable()
  create("补交签收单")
  const add = db.prepare(`INSERT INTO sr_items(id,owner_id,source,revision,title,rule_name,status,updated_at,current_run)
    VALUES(?,1,'tickets','r',?,'助理',?,?,'run')`)
  const id = randomUUID()
  add.run(id, "费用复核", "completed", at("09:10"))
  db.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,'answer','不批准减免',?)").run(id, at("09:10"))
  add.run(randomUUID(), "交付承诺", "decision", at("10:00"))
  for (let i = 0; i < 220; i++) add.run(randomUUID(), "常规回执" + i, "completed", at("16:00") + i)
  clock.mockReturnValue(at("18:00"))
  briefs.tick()
  const report = briefs.view(1).evening!
  expect(report.truncated).toBe(true)
  expect(report.rows).toHaveLength(200)
  expect(report.rows[0]?.items[0]?.title).toBe("交付承诺")
  const input = briefQuery(briefs, 1, "请解读今天的晚报")
  expect(input).toContain("补交签收单")
  expect(input).toContain("不批准减免")
})

it("同为受阻时，当天的项目变化不被积存的旧任务挤出解读", () => {
  const { briefs, owner, clock, create, enable } = setup()
  enable()
  clock.mockReturnValue(at("08:00") - 86400000)
  for (let i = 0; i < 14; i++) owner.progress(create("存量" + i), { revision: 1, action: "block", note: "待确认" })
  clock.mockReturnValue(at("15:00"))
  owner.progress(create("今日复验"), { revision: 1, action: "block", note: "复验未签收" })
  clock.mockReturnValue(at("18:00"))
  briefs.tick()
  expect(briefQuery(briefs, 1, "请解读今天的晚报")).toContain("复验未签收")
})

it("昨日最后一条项目动态的百分比不能冒充今日晨晚报的进度差", () => {
  const { briefs, owner, clock, create, enable } = setup()
  enable()
  clock.mockReturnValue(at("12:00") - 86400000)
  owner.progress(create("线路联调"), { revision: 1, progress: 70, note: "仍待签收" })
  clock.mockReturnValue(at("09:05"))
  briefs.tick()
  clock.mockReturnValue(at("18:05"))
  briefs.tick()
  const input = briefQuery(briefs, 1, "请解读今天的晚报")
  expect(JSON.parse(String(input)).记录[0].任务).toMatchObject({
    晨报到晚报: "70% → 70%", 动态: "仍待签收", 最近动态日期: "2026-12-27",
  })
})
