import { actionScope, commandText } from "./action-scope.js"
import { assignment } from "./practice-trials.js"
import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import { TurnError, type Plan } from "./registry.js"
import type { FolderTarget } from "./folder-contract.js"

// A processed request is a deduplication key, never evidence of task success.
// The assistant message and this checkpoint are committed together.
export const outcome = z.strictObject({
  goal: z.enum(["answered", "waiting", "blocked", "cancelled", "fulfilled", "interrupted", "superseded"]),
  effect: z.enum(["none", "prepared", "committing", "applied", "accepted", "rejected", "uncertain"]),
  evidence: z.enum(["reply", "artifact", "plan", "transaction", "provider", "member", "delegate", "none"]),
  completed: z.int().min(0).max(20).optional(),
  total: z.int().min(1).max(20).optional(),
  planId: z.uuid().optional(),
  learning: z.enum(["pending", "saved", "skipped", "failed", "evaluated", "candidate"]).optional(),
  skillId: z.uuid().optional(),
  skillVersion: z.int().positive().optional(),
  skill: z.string().max(120).optional(),
  candidates: z.int().min(0).max(5).optional(),
  followUpId: z.uuid().optional(),
  followUpError: z.string().max(128).optional(),
  retrieval: z.enum(["local", "shadow", "recall", "fallback"]).optional(),
  feedback: z.enum(["adopted", "rejected"]).optional(),
  canConfirm: z.boolean().optional(),
  draftReview: z.enum(["aligned", "reordered"]).optional(),
  direct: z.boolean().optional(),
  reflection: z.enum(["observed", "pending", "failed", "skipped"]).optional(),
  practiceTrial: assignment.optional(),
  experience: z.array(z.string().max(80)).max(3).optional(),
  natural: z.boolean().optional(),
  corrected: z.boolean().optional(),
  recallMs: z.int().nonnegative().optional(),
  ranked: z.boolean().optional(),
  matched: z.int().nonnegative().optional(),
  learnable: z.boolean().optional(),
  taskId: z.uuid().optional(),
})
export type Outcome = z.infer<typeof outcome>
type Answer = { text: string; outcome?: Outcome }
export const interrupted: Outcome = { goal: "interrupted", effect: "none", evidence: "none" }
export const delegated: Outcome = { goal: "blocked", effect: "uncertain", evidence: "delegate" }

export function requestBinding(cmd: {
  folder?: FolderTarget
  folderPages?: { page: number; text: string }[]
  documents?: { id: string; visual?: boolean; pages?: { page: number; text: string; visual?: boolean }[] }[]
  resumeComputer?: true
  text: string
  room?: string
  file?: string
  edition?: string
  installationId?: string
  readOnly?: boolean
  model: string
  modelRevision: number
  simulateRateLimit?: boolean
  taskId?: string
}) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        cmd.text,
        cmd.room,
        cmd.file,
        cmd.installationId,
        !!cmd.readOnly,
        cmd.model,
        cmd.modelRevision,
        !!cmd.simulateRateLimit,
        cmd.taskId,
        ...(cmd.documents ? ["documents", cmd.documents] : []),
        ...(cmd.edition ? [cmd.edition] : []),
        ...(cmd.resumeComputer ? ["resume-computer"] : []),
        ...(cmd.folder ? ["folder", cmd.folder.path, cmd.folder.version] : []),
        ...(cmd.folderPages ? ["folder-pages", cmd.folderPages.map(p => [p.page, p.text])] : []),
      ]),
    )
    .digest("hex")
}

export const processed = z.strictObject({ id: z.uuid(), binding: z.hex().length(64) })
type Ledger = { completed?: string[]; bindings?: z.infer<typeof processed>[] }
export function recordRequest(d: Ledger, id: string, binding?: string) {
  d.completed = [...(d.completed ?? []), id].slice(-128)
  if (binding) d.bindings = [...(d.bindings ?? []), { id, binding }].slice(-128)
}

export function intentOf(text: string) {
  const subject = commandText(text)
  const scope = actionScope(subject)
  const lookup =
    /找.{0,10}原文|比较|翻译|检索|搜索|区别|叫什么|怎么写|如何|解释|不要写|别写|不要生成|只查|只读|查询|查看|回查/u.test(
      subject,
    )
  const draft =
    !lookup && /写|起草|草拟|拟一|整理|生成|编写|撰写|汇总|总结|复盘|列一份|做一份|出一版|draft\b/iu.test(subject)
  const denyWrite = scope === "read" || scope === "none"
  const mutation = !denyWrite && (scope !== "normal" || (
    !lookup &&
    !/草稿|起草|草拟|示例|假设|如果|请问|怎么|能否|是否|模板/u.test(subject) &&
    /(?:创建|新增|新建|建立|添加|修改|更新|删除|分派|补充).{0,20}(?:任务|项目|进度)|(?:任务|项目|进度).{0,12}(?:更新为|修改为|删除)|(?:发送给|发给|提交到|保存笔记|小鲁班发送)/u.test(
      subject,
    )
  ))
  const delegation = !denyWrite && /委派|委托.{0,8}助手|交给.{0,8}助手|让.{0,8}助手/u.test(subject)
  return { lookup, draft: draft && !mutation && !delegation, denyWrite, mutation }
}

// A rewrite of an uncertain status is not evidence that a test ran.
// Limit this guard to ungrounded text-only assertions. Never replace a
// transaction, a tool result, or an explicit request for fictional copy.
function inventedVerification(request: string, reply: string) {
  if (
    !/改写|改为|改成|润色|表述|措辞|回复|怎么说|怎么写|拟一/u.test(request) ||
    !/应该|可能|估计|大概|看起来|还没验证|尚未验证|未经验证|不确定|待核实/u.test(request) ||
    /假设|虚构|示例|模板|举例|翻译|照抄|原样|逐字/u.test(request)
  )
    return false
  const assertion =
    /已(?:经)?(?:完成)?(?:全部)?(?:自测|验证|测试|复测|验收|通过(?:全部|所有|本轮|回归|测试|验证|验收|用例|复测|[0-9]|$))|(?:自测|验证|测试|复测|验收|用例|结果)(?:已|全部|均|已全部)?(?:完成|通过)|通过率(?:为|达|达到)?[：:]?\s*\d+/u
  if (assertion.test(request)) return false
  return reply
    .split(/[。！？!?；;，,\n]/u)
    .some(
      (part) =>
        assertion.test(part) &&
        !/是否|尚未|还未|未能|并未|不能|不得|不要|不应|无法|假如|如果|若|请确认|待确认|尚不|不代表|不等于|待.{0,8}(?:测试|验证|验收|复测)|(?:完成|通过)(?:后|再|时|前|才能)|需要?先/u.test(
          part,
        ),
    )
}

export function verifyReply(
  request: string,
  result: {
    text: string
    plan?: Plan
    delegate?: unknown
    generated?: unknown
    calls: string[]
    blocked?: boolean
    folder?: boolean
    folderWrite?: boolean
  },
): Answer & { outcome: Outcome } {
  if (result.plan)
    return {
      text: result.text,
      outcome: {
        goal: "waiting",
        effect: "prepared",
        evidence: "plan",
        planId: result.plan.id,
        completed: 0,
        total: result.plan.steps.length,
      },
    }
  if (result.delegate) return { text: "尚未确认委派结果，请先核实执行情况。", outcome: { ...delegated } }
  // A tool call may only have staged a change. Only a receipt returned by
  // folderTurn.finish() or a confirmed plan can supersede this reply.
  if (result.folder) {
    const claim = /(?:已|成功|完成).{0,16}(?:创建|新增|新建|删除|移入|保存|修改|编辑|写入|更新|替换|生成|导出|复制|移动|重命名|改名|恢复|还原)|(?:创建|删除|保存|修改|写入|生成|导出|复制|移动|重命名|恢复)(?:了|成功|完成)|可(?:以)?(?:点击)?下载|\b(?:created|saved|deleted|renamed|moved|restored|exported)\b/iu
    const clarification = /[?？]|请(?:确认|提供|指定|明确|选择|先|核对)|无法|不能|未能|未找到/u.test(result.text)
    if (claim.test(result.text) || ((!result.calls.length || result.folderWrite) && !clarification))
      return { text: "没有可核实的文件操作回执，本轮未提交变更。请核对文件和操作范围。", outcome: { goal: "blocked", effect: "none", evidence: "none" } }
    return { text: result.text, outcome: { goal: "answered", effect: "none", evidence: "reply" } }
  }
  const intent = intentOf(request)
  // A model asking for confirmation cannot produce a usable decision.
  if (intent.mutation && !result.blocked && /(?:请|需要|等待|待)(?:您|你)?确认(?:后|是否|执行|提交|变更)|是否(?:确认)?(?:执行|提交)(?:[？?]|以上|该|此)/u.test(result.text))
    return {
      text: "未生成变更确认卡，本次没有写入。请重新说明操作和目标，看到确认卡后再点「确认执行」。",
      outcome: { goal: "blocked", effect: "none", evidence: "none" },
    }
  const claim =
    /(?:已经?|成功)(?:为你|帮你|帮您)?(?:创建|新增|新建|删除|保存|发送|分派|修改|提交|更新)|(?:创建|发送|提交|更新|保存)成功/u.test(
      result.text,
    )
  if (result.blocked || intent.mutation || (claim && !intent.lookup && (!intent.draft || intent.denyWrite) && !result.generated)) {
    const text =
      result.blocked || (!claim && /[?？]|请(?:确认|提供|明确|检查)|无法|未能/.test(result.text))
        ? result.text
        : "没有生成可确认的变更，本次未执行写入。请核对目标和操作。"
    return { text, outcome: { goal: "blocked", effect: "none", evidence: "none" } }
  }
  if (!result.generated && !result.calls.length && inventedVerification(request, result.text)) {
    return {
      text: "验证结果待核实，请补充测试记录。",
      outcome: { goal: "blocked", effect: "none", evidence: "none" },
    }
  }
  return {
    text: result.text,
    outcome: {
      goal: result.generated ? "fulfilled" : "answered",
      effect: "none",
      evidence: result.generated ? "artifact" : "reply",
      learnable: (intent.draft && !result.generated && !result.calls.length) || undefined,
    },
  }
}

export function supersede(answer?: Answer) {
  if (answer?.outcome?.effect !== "prepared") return
  answer.outcome = { ...answer.outcome, goal: "superseded", effect: "none" }
  answer.text = "此预览已失效，未执行变更。"
}

export type Receipt = "applied" | "accepted" | "rejected" | "uncertain"
export function settle(answer: Answer, plan: Plan | undefined, completed: number, status: Receipt | "cancelled") {
  const applied = status === "applied"
  const cancelled = status === "cancelled"
  answer.outcome = {
    ...answer.outcome,
    goal: applied ? "fulfilled" : cancelled ? "cancelled" : "blocked",
    effect: cancelled ? "none" : status,
    evidence: cancelled
      ? "none"
      : plan?.provider === "projects" && applied
        ? "transaction"
        : plan?.provider === "memory" && applied
          ? "member"
          : completed || status === "accepted"
            ? "provider"
            : "none",
    total: plan?.steps.length ?? 1,
    completed: applied ? (plan?.steps.length ?? 1) : completed,
    planId: plan?.id,
  }
}

export const followUp = z.strictObject({
  id: z.uuid(),
  room: z.uuid(),
  text: z.string().trim().min(1).max(512),
  due: z.iso.date().optional(),
  done: z.boolean(),
  created: z.int().positive(),
})
export type FollowUp = z.infer<typeof followUp>
export function addTask(tasks: FollowUp[], room: string, text: string, due?: string) {
  if ((due && !z.iso.date().safeParse(due).success) || !text.trim() || text.length > 512)
    throw new TurnError("请提供有效日期和 512 字以内的跟进事项。")
  const found = tasks.find((t) => t.room === room && t.text === text && !t.done)
  if (found) {
    found.due = due
    return found
  }
  if (tasks.length >= 32) throw new TurnError("跟进列表已满，请先清理已完成的事项。")
  const task = followUp.parse({ id: randomUUID(), room, text, due, done: false, created: Date.now() })
  tasks.unshift(task)
  return task
}

export function splitRequest(text: string) {
  // Only an explicit standalone command or final reminder line can create a
  // personal follow-up. Quoted/embedded prose and assistant text are inert.
  const lines = text.split("\n")
  const last = lines.at(-1)!.trim()
  const main = lines.slice(0, -1).join("\n").trim()
  if (main && (!intentOf(main).draft || !/^(?:帮我|请|起草|写|整理|汇总|生成|出一版)/u.test(main)))
    return { main: text }
  if (main && intentOf(main).denyWrite && /待办|提醒|跟进|工具|操作|写入|执行|示例/u.test(commandText(main))) return { main: text }
  if (/(?:(?:撤销|取消|撤回|作废)(?:这条|提醒|待办|跟进|了|[。！!]|$)|算了|(?:别|不要|不用|无需|不再)(?:再)?(?:提醒|添加|创建|记下|跟进))/u.test(commandText(last)))
    return { main: text }
  const reminder = taskRequest(last)
  return reminder ? { main, reminder } : { main: text }
}

function taskRequest(text: string) {
  const match = /^(?:记下待办|添加待办|提醒我|跟进事项)[：:]\s*(?:(\d{4}-\d{2}-\d{2})\s+)?(.+)$/u.exec(text)
  if (!match?.[2]) return
  return { text: match[2].trim(), due: match[1] }
}
