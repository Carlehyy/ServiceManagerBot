import {
  attach,
  Conflict,
  verification,
  type Command,
  type Entry,
  type Review,
  type Snapshot,
} from "./ledger.js"
import { rule } from "./diagnosis.js"

export const related = (s: Snapshot, id: string) =>
  Array.from(s.entries.values()).filter((r) => r.issue === id)
export function review(
  s: Snapshot,
  c: Exclude<Command, { action: "设置" | "分析" | "评估标注" }>,
  now: number,
) {
  const r = "key" in c ? s.entries.get(c.key) : undefined
  const record = (issue: Review, action: string, note: string) => {
    issue.events = [...issue.events.slice(-49), { at: now, action, note }]
    issue.revision++
    return issue.id
  }
  if (c.action === "标记") {
    if (!r || r.issue) throw new Conflict()
    r.manual = true
    r.finding = {
      ...rule(r.ref.source, {
        signal: "人工复核",
        status: r.status,
        version: r.environment,
        evidence: { question: "", answer: "", receipt: "" },
      })!,
      title: c.note.slice(0, 80),
      result: r.status,
      category: "任务达成",
      cause: "管理员标记，待分析",
      suggestion: "对照原始目标和回复核查",
      test: "用合成任务复现并核对实际交付",
    }
    r.tries = 0
    delete r.checked
    return record(attach(s, r, now), c.action, c.note)
  }
  const v = s.reviews.get(c.id)
  if (!v || v.revision !== c.revision) throw new Conflict()
  const rows = related(s, v.id)
  const origin = rows.find((e) => !e.positive)!
  let note = "note" in c ? c.note : ""
  // A group decision is not a ground-truth label for every member or secondary signal.
  if (
    (c.action === "确认" || c.action === "误报") &&
    rows.length === 1 &&
    !origin.parent &&
    !origin.extras?.length &&
    !origin.concealed &&
    !origin.recheck &&
    origin.ai &&
    (!origin.label || origin.label.generated)
  ) {
    origin.label = {
      origin: "管理员",
      expected: c.action === "确认" ? "应告警" : "不告警",
      signals: [],
      at: now,
      generated: true,
    }
    origin.labelVersion = (origin.labelVersion ?? 0) + 1
  }
  switch (c.action) {
    case "确认":
      v.state = "已确认"
      break
    case "误报":
      v.state = "误报"
      break
    case "纠正":
      if (v.state === "误报") v.state = "待复核"
      break
    case "关联反馈":
      v.feedback = c.feedback ?? undefined
      note = c.feedback ? "已关联成员反馈" : "已取消关联"
      break
    case "合并": {
      const target = s.reviews.get(c.target)
      const first = target && related(s, target.id).find((e) => !e.positive)
      if (
        !target ||
        target === v ||
        target.revision !== c.targetRevision ||
        v.change ||
        target.change ||
        target.state === "误报" ||
        v.state === "误报" ||
        !first ||
        origin.ref.source !== first.ref.source ||
        (target.feedback && v.feedback && target.feedback !== v.feedback)
      )
        throw new Conflict()
      rows.forEach((e) => {
        e.issue = target.id
        e.manual = true
      })
      target.feedback ??= v.feedback
      target.events.push(...v.events)
      s.reviews.delete(v.id)
      return record(target, "合并", "已人工核对并合并同类案例")
    }
    case "拆分": {
      if (!r || r.issue !== v.id || rows.filter((e) => !e.positive).length < 2 || r.positive)
        throw new Conflict()
      r.manual = true
      const split = attach(s, r, now)
      record(v, c.action, note)
      return record(split, c.action, note)
    }
    case "登记改动":
      if (v.state !== "已确认" && v.state !== "疑似复发" && v.state !== "待验证") throw new Conflict()
      v.change = { at: now, description: c.note, expected: c.expected, version: c.version }
      v.state = "待验证"
      note = [c.version, c.note, c.expected].join(" · ")
      break
    case "回归通过":
    case "回归失败":
      if (!v.change || v.state !== "待验证") throw new Conflict()
      v.change.passed = c.action === "回归通过"
      break
    case "符合预期":
    case "复发":
      if (
        !v.change ||
        !r ||
        r.ref.at <= v.change.at ||
        r.ref.source !== origin.ref.source ||
        (r.issue && r.issue !== v.id) ||
        rows.some((x) => x.ref.at <= v.change!.at && x.unit === r.unit) ||
        (v.state !== "待验证" && v.state !== "已验证" && v.state !== "疑似复发")
      )
        throw new Conflict()
      r.manual = true
      attach(s, r, now, v.id, c.action === "符合预期")
      if (v.state === "疑似复发" && !verification(related(s, v.id), v).failed) v.state = "待验证"
      break
    case "验证通过": {
      const stats = verification(rows, v)
      if (v.state !== "待验证" || !v.change?.passed || !stats.before || !stats.passed || stats.failed)
        throw new Conflict()
      v.state = "已验证"
      break
    }
  }
  return record(v, c.action, note)
}

export function mainFinding(rows: Entry[]) {
  const current = rows.filter((r) => !r.positive && !r.superseded)
  const active = current.length ? current : rows.filter((r) => !r.positive)
  return active.find((r) => r.ai?.verdict === "问题") ?? active.find((r) => r.finding) ?? active[0]!
}
