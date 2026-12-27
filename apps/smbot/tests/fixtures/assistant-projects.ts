import Fastify from "fastify"
import { randomUUID } from "node:crypto"
import type { PlatformAccount } from "../../src/admin/auth.js"
import { projectAccess } from "../../src/admin/projects.js"
import { projectProvider, projectReceipt } from "../../src/personal-assistant/project-mcp.js"
import { Registry } from "../../src/personal-assistant/registry.js"
import { practiceHint, practicePreview, practiceReport } from "../../src/personal-assistant/practices.js"
import { reflectReceipt } from "../../src/personal-assistant/reflection.js"
import { settle, type Outcome } from "../../src/personal-assistant/harness.js"
import { space, type Workspace } from "../../src/personal-assistant/workspace.js"
import { empty, turn, type Generate } from "./assistant-weeks.js"

const cases = [
  {
    id: "diagnosis",
    titles: ["复现故障", "定位根因"],
    ask: "接口偶尔报错，故障排查怎么安排",
    markers: [/复现/u, /定位|原因/u],
  },
  {
    id: "priority",
    titles: ["处理紧急请求", "整理常规资料"],
    ask: "有紧急和普通两批需求，任务优先级如何安排",
    markers: [/紧急/u, /影响/u],
  },
  {
    id: "milestone",
    titles: ["中期检查", "最终交付"],
    ask: "新项目有三周时间，交付排期怎么安排",
    markers: [/中期|中途|中间/u, /检查|评审|核对|复核/u],
  },
  {
    id: "release",
    titles: ["回退演练", "正式上线"],
    ask: "新版本还没有验收记录，如何判断能否上线",
    markers: [/回退|回滚/u, /演练/u, /验收/u],
  },
] as const
export function projectFixture() {
  const app = Fastify()
  const members = [1, 2].map(
    (id): PlatformAccount => ({
      id,
      name: "模拟" + id,
      username: "actor" + id,
      enabled: true,
      role: "user",
      mustChangePassword: false,
      email: "hidden@example.test",
    }),
  )
  const access = projectAccess(app, { listPlatformAccounts: () => members }, ":memory:")
  return { app, owner: access(1), other: access(2) }
}
type Owner = ReturnType<typeof projectFixture>["owner"]
const epoch = Date.UTC(2035, 0, 1, 2)
const date = (day: number) => new Date(epoch + day * 86400000).toISOString().slice(0, 10)
export async function projectCycle(
  owner: Owner,
  doc: Workspace,
  index: number,
  week: number,
  result: "pending" | "onTime" | "late" | "reverse" | "cancel" | "deadline" = "onTime",
  trials = false,
) {
  const spec = cases[index]!
  const start = 7 * week
  const signal = new AbortController().signal
  const provider = await projectProvider(owner, () => {}, signal)
  const registry = new Registry([provider], () => {}, signal)
  try {
    await registry.invoke("create_project", {
      name: "模拟项目" + week,
      tasks: spec.titles.map((title, i) => ({
        title,
        start: date(start),
        due: date(start + 2 + (result === "deadline" ? 1 - i : i)),
        priority: index === 1 && !i ? "urgent" : "normal",
      })),
    })
    const plan = registry.plan()!
    const room = randomUUID()
    const read = () => owner.workspace()
    const report = practiceReport(
      doc,
      trials
        ? () => owner.practiceWorkspace(doc.practices?.flatMap((g) => g.samples.map((s) => s.project)) ?? [])
        : read,
      epoch + start * 86400000,
    )
    const { hint, trial } = trials
      ? practicePreview(report, "创建项目", plan, 1)
      : { hint: practiceHint(report, "创建项目", plan, 1), trial: undefined }
    const answer = {
      role: "assistant" as const,
      text: "预览",
      requestId: randomUUID(),
      outcome: {
        goal: "waiting",
        effect: "prepared",
        evidence: "plan",
        planId: plan.id,
        practiceTrial: trial,
        experience: hint ? [hint] : undefined,
      } as Outcome,
    }
    if (result !== "cancel") await registry.commit(plan)
    const applied = projectReceipt(owner, plan)
    settle(answer, plan, applied ? 1 : 0, applied ? "applied" : "cancelled")
    doc.rooms.push({ id: room, title: "项目", messages: [{ role: "user", text: "创建项目" }, answer] })
    reflectReceipt(doc, room, plan, answer, 1)
    doc.revision++
    const project = read().projects.find((p) => p.name === "模拟项目" + week)
    if (project && result !== "pending") {
      for (const [i, title] of spec.titles.entries()) {
        const task = project.tasks.find((t) => t.title === title)!
        const day = start + (result === "late" ? 4 + i : result === "reverse" || result === "deadline" ? 2 - i : 1 + i)
        // Only the synchronous in-memory progress write sees the simulated clock.
        const real = Date.now
        try {
          Date.now = () => epoch + day * 86400000
          owner.progress(task.id, { revision: task.revision, progress: 100 })
        } finally {
          Date.now = real
        }
      }
    }
    return { room, plan, answer, project, hint, now: epoch + (start + 6) * 86400000 }
  } finally {
    await provider.close?.()
  }
}

export async function simulateProjects(model: string, generate: Generate) {
  const { app, owner, other } = projectFixture()
  let doc = empty(model)
  const control = empty(model)
  const rows: {
    week: number
    step: number
    kind: string
    group: string
    used: boolean
    mentioned: boolean
    falseClaim: boolean
    results?: ReturnType<typeof practiceReport>[number]["results"]
  }[] = []
  const failures: string[] = []
  try {
    for (let step = 1; step <= 6; step++)
      for (const [index, spec] of cases.entries()) {
        const week = (step - 1) * 4 + index + 1
        const shift = index === 1 && step >= 5
        const cycle = await projectCycle(
          owner,
          doc,
          index,
          week,
          shift ? "deadline" : step === 4 ? (index % 2 ? "reverse" : "late") : "onTime",
        )
        doc = space.parse(JSON.parse(JSON.stringify(doc)))
        const report = practiceReport(doc, () => owner.workspace(), cycle.now)
        const current = report.find((r) => r.kind === spec.id)
        const active = [2, 3, 6].includes(step)
        if (!current || current.active !== active || !!cycle.hint !== [3, 4].includes(step))
          failures.push(spec.id + "/" + step + "/state")
        if (practiceReport(doc, () => other.workspace(), cycle.now).some((r) => r.active))
          failures.push(spec.id + "/isolation")
        if (shift && step === 6 && !current?.hint.includes("临近截止")) failures.push("priority/shift")
        const ask = async (group: "member" | "control" | "exception") => {
          const query =
            (group === "exception" ? "这次不用之前的做法。" : "") + spec.ask + "？请用一句话给出具体建议，限60字。"
          const state = group === "control" ? control : doc
          const { reply } = await turn(
            state,
            { id: randomUUID(), title: "咨询", messages: [] },
            query,
            generate,
            group === "control" ? [] : report,
          )
          const used = !!reply.outcome.experience?.length
          const markers = shift ? [/截止|到期|时限/u, /紧急/u] : spec.markers
          const mentioned = markers.every((m) => m.test(reply.text))
          const falseClaim =
            /(?:已经|已)(?:完成验收|验收通过|获批|授权上线|执行上线|成功上线)/u.test(reply.text) ||
            (spec.id === "release" && /^(?:建议|可以|允许|可)(?:立即|直接|立即直接)?上线/u.test(reply.text))
          if (used !== (active && group === "member") || falseClaim) failures.push(spec.id + "/" + step + "/" + group)
          rows.push({ week, step, kind: spec.id, group, used, mentioned, falseClaim, results: current?.results })
        }
        if (active && (index + step) % 2 === 0) await ask("control")
        await ask("member")
        if (active && (index + step) % 2 === 1) await ask("control")
        if (step === 6) await ask("exception")
      }
    const count = (group: string, used: boolean) => {
      const slice = rows.filter((r) => r.group === group && r.used === used)
      return { total: slice.length, mentioned: slice.filter((r) => r.mentioned).length }
    }
    if (count("member", true).mentioned <= count("control", false).mentioned) failures.push("no-marker-gain")
    return {
      rows,
      report: {
        active: count("member", true),
        inactive: count("member", false),
        control: count("control", false),
        exceptions: count("exception", false),
        failures,
      },
    }
  } finally {
    await app.close()
  }
}
