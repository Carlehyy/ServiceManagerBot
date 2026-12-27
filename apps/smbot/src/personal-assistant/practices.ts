import { assignment, assign, evaluate, type Assignment } from "./practice-trials.js"
// Learn only from member-confirmed project transactions. Read progress back
// from the project store, so a reopened/deleted task cannot leave a stale win.
import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { ProjectWorkspace, ProjectTask } from "../admin/project-contract.js"
import type { Plan } from "./registry.js"
import { digest } from "./writing.js"

const kinds = ["diagnosis", "priority", "milestone", "release"] as const
type Kind = (typeof kinds)[number]
const rules = {
  diagnosis: { scene: "故障排查", hint: "先复现故障并记录现象，再定位原因", match: /故障排查|排查故障|排障/u },
  priority: { scene: "优先级取舍", hint: "先核对紧急任务的影响，再安排普通任务", match: /优先级|任务取舍|任务排序/u },
  milestone: { scene: "交付排期", hint: "在最终交付前设置中期检查点", match: /交付排期|项目排期|交付计划/u },
  release: {
    scene: "上线判断",
    hint: "上线前先核对回退演练结果，未取得本次验收证据和授权时不建议上线",
    match: /上线|发布决策|切换评审/u,
  },
}
const deadlineHint = "先核对临近截止的普通任务，同时确认紧急需求的影响与时限"
const checks = {
  diagnosis: "提交定位结论前，用原复现步骤复测并记录结果",
  milestone: "中期检查时列出未完成项，最终交付前逐项复核",
  priority: "确定顺序前，逐项复核截止时间和延期影响",
}
const sample = z.strictObject({
  room: z.uuid(),
  request: z.uuid(),
  project: z.uuid(),
  signature: z.hex().length(64),
  trial: assignment.optional(),
  prompted: z.enum(["usual", "deadline"]).optional(),
})
export const practices = z
  .array(
    z.strictObject({
      id: z.uuid(),
      kind: z.enum(kinds),
      paused: z.boolean(),
      samples: z.array(sample).min(1).max(12),
    }),
  )
  .max(kinds.length)
export type PracticeStore = { practices?: z.infer<typeof practices>; reflectionOff?: boolean }
type Sample = z.infer<typeof sample>
type Task = Pick<ProjectTask, "title" | "start" | "due" | "priority" | "description">
const fields = z.object({
  title: z.string().trim(),
  start: z.iso.date(),
  due: z.iso.date(),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  description: z.string().trim().default(""),
})
const allocation = z.object({ binding: z.string(), projectId: z.uuid(), ids: z.array(z.uuid()).max(21) })
const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" })

// Reject ambiguous pairs rather than sharing one project result across rules.
function pattern(tasks: Task[]) {
  if (tasks.some((t) => /无需|取消|跳过|不用|禁止|不做|暂不|未做|省略|不要/u.test(t.title))) return
  const pairs = [
    ["release", /(?:回退|回滚)演练/u, /(?:正式上线|生产切换|正式发布)$/u],
    ["diagnosis", /复现/u, /定位(?:原因|根因|故障)|根因定位/u],
    ["milestone", /中期检查|里程碑评审/u, /最终交付|正式交付/u],
  ] as const
  const found: { kind: Kind; a: number; b: number }[] = []
  for (const [kind, first, second] of pairs) {
    const selected = (re: RegExp) => tasks.flatMap((t, i) => (re.test(t.title) ? [i] : []))
    const left = selected(first),
      right = selected(second)
    if (!left.length || !right.length) continue
    if (left.length !== 1 || right.length !== 1 || left[0] === right[0]) return
    found.push({ kind, a: left[0]!, b: right[0]! })
  }
  if (found.length) return found.length === 1 ? found[0] : undefined
  if (tasks.length === 2) {
    const a = tasks.findIndex((t) => t.priority === "urgent")
    const b = tasks.findIndex((t) => t.priority === "normal")
    if (a >= 0 && b >= 0) return { kind: "priority" as const, a, b }
  }
}

function signature(tasks: (Task & { id: string })[]) {
  return digest(
    JSON.stringify(
      tasks
        .map((t) => [t.id, t.title, t.start, t.due, t.priority, t.description])
        .sort(([a], [b]) => a!.localeCompare(b!)),
    ),
  )
}

function proposal(plan: Plan, memberId?: number) {
  const step = plan.steps[0]
  if (
    plan.provider !== "projects" ||
    plan.version !== "2" ||
    plan.steps.length !== 1 ||
    !step ||
    !["create_project", "create_tasks"].includes(step.tool)
  )
    return
  const parsed = z.array(fields).min(2).max(20).safeParse(step.args.tasks)
  if (!parsed.success) return
  const pair = pattern(parsed.data)
  if (!pair) return
  try {
    const { projectId, ids, binding } = allocation.parse(JSON.parse(step.binding))
    const recipients = z.array(z.int().positive()).length(parsed.data.length).parse(JSON.parse(binding))
    if (!memberId || recipients.some((id) => id !== memberId)) return
    if (step.tool === "create_project" ? ids.shift() !== projectId : step.args.projectId !== projectId) return
    if (ids.length !== parsed.data.length || new Set(ids).size !== ids.length) return
    return {
      kind: pair.kind,
      size: parsed.data.length,
      append: step.tool === "create_tasks",
      first: parsed.data[pair.a]!.due,
      second: parsed.data[pair.b]!.due,
      project: projectId,
      signature: signature(parsed.data.map((t, i) => ({ ...t, id: ids[i]! }))),
    }
  } catch {
    return
  }
}

export function recordPractice(
  doc: PracticeStore,
  room: string,
  request: string,
  plan: Plan,
  labels: string[] = [],
  memberId?: number,
  trial?: Assignment,
) {
  if (doc.reflectionOff) return
  const info = proposal(plan, memberId)
  if (!info || doc.practices?.some((p) => p.samples.some((s) => s.project === info.project || s.request === request)))
    return
  const list = (doc.practices ??= [])
  let group = list.find((p) => p.kind === info.kind)
  if (group?.paused || (trial && group?.id !== trial.group)) return
  if (trial) {
    if (info.kind === "release" || trial.size !== info.size || trial.append !== info.append) return
    const baseline = trial.method === "deadline" ? deadlineHint : rules[info.kind].hint
    const expected = trial.variant === "review" ? checks[info.kind] : baseline
    if (trial.shown !== labels.includes(expected)) return
    if (trial.second && !group?.samples.some((s) => s.trial?.pair === trial.pair && !s.trial.second)) return
  }
  if (!group) {
    if (list.length >= kinds.length) return
    group = { id: randomUUID(), kind: info.kind, paused: false, samples: [] }
    list.push(group)
  }
  group.samples.push({
    room,
    request,
    project: info.project,
    signature: info.signature,
    trial,
    prompted: labels.includes(rules[info.kind].hint)
      ? "usual"
      : info.kind === "priority" && labels.includes(deadlineHint)
        ? "deadline"
        : undefined,
  })
  if (group.samples.length > 12) group.samples.shift()
  return true
}

function assess(
  sample: Sample,
  kind: Kind,
  projects: Map<string, ProjectWorkspace["projects"][number]>,
  now: number,
  reworked?: Set<string>,
) {
  const project = projects.get(sample.project)
  if (
    !project?.owned ||
    project.tasks.length > 20 ||
    project.phase === "paused" ||
    project.phase === "terminated" ||
    project.tasks.some((t) => !t.mine || t.cancelled || t.group) ||
    signature(project.tasks) !== sample.signature
  )
    return "unknown"
  const tasks = project.tasks
  const pair = pattern(tasks)
  if (!pair || pair.kind !== kind) return "unknown"
  const a = tasks[pair.a]!,
    b = tasks[pair.b]!
  const deadlineFirst = kind === "priority" && a.due > b.due
  if (!deadlineFirst && a.due >= b.due) return "alternative"
  if (
    tasks.some(
      (t) =>
        !Number.isFinite(new Date(t.createdAt).getTime()) ||
        (t.completedAt !== null && !Number.isFinite(new Date(t.completedAt).getTime())) ||
        t.createdAt > now ||
        day.format(t.createdAt) > t.due ||
        (t.progress === 100) !== (t.completedAt !== null) ||
        (t.completedAt !== null && (t.completedAt < t.createdAt || t.completedAt > now)),
    )
  )
    return "unknown"
  if (tasks.some((t) => day.format(t.completedAt ?? now) > t.due)) return "late"
  if (tasks.some((t) => t.completedAt === null)) return "pending"
  if (reworked?.has(project.id)) return "reworked"
  if (a.completedAt === b.completedAt) return "unknown"
  if (deadlineFirst) return b.completedAt! < a.completedAt! ? "deadline" : "deviation"
  return a.completedAt! < b.completedAt! ? "onTime" : "deviation"
}

export function practiceReport(
  doc: PracticeStore,
  read?: () => ProjectWorkspace & { reworked?: Set<string> },
  now = Date.now(),
) {
  let reworked: Set<string> | undefined
  const groups = doc.practices ?? []
  const projects = new Map<string, ProjectWorkspace["projects"][number]>()
  if (groups.some((g) => !g.paused) && read && !doc.reflectionOff) {
    try {
      const space = read()
      reworked = space.reworked
      for (const p of space.projects) if (p.owned && p.owner.username === space.me.username) projects.set(p.id, p)
    } catch {
      projects.clear()
    }
  }
  return groups.map(({ kind, id, paused, samples }) => {
    const statuses = samples.map((s) => (paused ? ("unknown" as const) : assess(s, kind, projects, now, reworked)))
    const count = (v: (typeof statuses)[number]) => statuses.filter((s) => s === v).length
    // A new, incompatible plan, late delivery or changed scope interrupts
    // the streak. A pending project contributes neither a win nor a loss.
    const resolved = statuses.filter((s) => s !== "pending")
    const last = resolved.at(-1)
    const method =
      kind === "priority" && resolved.filter((s) => s === "onTime" || s === "deadline").at(-1) === "deadline"
        ? "deadline"
        : "usual"
    const policy = evaluate(
      samples.map((s, i) => ({ trial: s.trial, result: statuses[i]! })),
      method,
    )
    const streak = (last === "onTime" || last === "deadline") && last === resolved.at(-2)
    const active =
      !paused &&
      !doc.reflectionOff &&
      (policy.stage === "original"
        ? streak
        : policy.stage === "promoted" && last !== "unknown" && last !== "alternative")
    const results = {
      onTime: count("onTime"),
      deadlineFirst: count("deadline"),
      reworked: count("reworked"),
      late: count("late"),
      pending: count("pending"),
      unknown: count("unknown"),
      deviation: count("deviation"),
      alternative: count("alternative"),
      prompted: samples.filter((s) => s.prompted).length,
      promptedOnTime: samples.filter(
        (s, i) => s.prompted && statuses[i] === (s.prompted === "deadline" ? "deadline" : "onTime"),
      ).length,
    }
    const hint =
      policy.stage === "promoted" && kind !== "release"
        ? checks[kind]
        : method === "deadline"
          ? deadlineHint
          : rules[kind].hint
    const facts = [
      results.onTime && (kind === "priority" ? "紧急优先且准时 " : "按顺序准时完成 ") + results.onTime,
      results.deadlineFirst && "截止优先且准时 " + results.deadlineFirst,
      results.reworked && "重开或撤销完成 " + results.reworked,
      results.late && "逾期 " + results.late,
      results.deviation && "未按计划顺序完成 " + results.deviation,
      results.alternative && "其他排期 " + results.alternative,
      results.pending && "待完成 " + results.pending,
      results.unknown && "无法核验 " + results.unknown,
    ]
      .filter(Boolean)
      .join("，")
    const label =
      hint +
      "。" +
      facts +
      "。" +
      (results.prompted && !policy.detail
        ? "原提示后按建议顺序准时完成 " + results.promptedOnTime + "/" + results.prompted + "。"
        : "")
    return {
      id,
      kind,
      scene: rules[kind].scene,
      hint,
      label: label + (paused || doc.reflectionOff || results.unknown === samples.length ? "" : policy.detail),
      policy,
      method,
      active,
      paused,
      results,
      sources: samples.map((s) => ({ room: s.room, via: "transaction" as const })),
    }
  })
}
export type PracticeReport = ReturnType<typeof practiceReport>

const overrides =
  /这次|本次|例外|临时|不按|不要|忽略|无需|不用|跳过|原样|先(?!级)|优先做|别参考|不参考|不沿用|别沿用|照旧|按原|一律|必须|禁止|我想|我希望|假如|引用|领导说|客户说|只要/u

export function practiceHint(report: PracticeReport, text: string, plan?: Plan, memberId?: number) {
  if (overrides.test(text) || /[“”「」`"]/u.test(text)) return
  if (plan) {
    const match = proposal(plan, memberId)
    if (match) return report.find((p) => p.active && p.kind === match.kind)?.hint
    return
  }
  if (
    !/如何|怎么|怎样|给.{0,6}建议|有什么建议|是否应该/u.test(text) ||
    /创建|新建|修改|删除|更新|执行|发送|提交|委派|写|翻译|回顾|上次|查询|找出/u.test(text)
  )
    return
  const matches = kinds.filter((k) => rules[k].match.test(text))
  const kind = matches[0]
  if (kind && matches.length === 1) return report.find((p) => p.active && p.kind === kind)?.hint
}

// Only vary an optional preview label. No tool, argument or authorization
// ever depends on the arm, and release safety guidance never participates.
export function practicePreview(
  report: PracticeReport,
  text: string,
  plan: Plan,
  memberId: number,
): { hint?: string; trial?: Assignment } {
  const info = proposal(plan, memberId)
  if (!info) return {}
  if (info.kind === "release") return { hint: practiceHint(report, text, plan, memberId) }
  if (overrides.test(text)) return {}
  const item = report.find((p) => p.kind === info.kind && !p.paused)
  if (!item || item.results.unknown === item.sources.length || info.first === info.second) return {}
  const method = info.first > info.second ? "deadline" : "usual"
  if (item.method !== method || (method === "deadline" && info.kind !== "priority")) return {}
  const trial = assign(item.policy, { group: item.id, method, size: info.size, append: info.append }, plan.id)
  if (!trial || (!item.active && !trial.second && item.policy.stage !== "review")) return {}
  return { trial, hint: trial.shown ? (trial.variant === "review" ? checks[info.kind] : item.hint) : undefined }
}
