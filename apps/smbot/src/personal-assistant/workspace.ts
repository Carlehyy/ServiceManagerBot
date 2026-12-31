import type { FolderStore } from "./folder-store.js"
import type { FolderEntry } from "./folder-contract.js"
import { mediaEntry } from "./attachments.js"
import { practices } from "./practices.js"
import { insights, reflectReceipt } from "./reflection.js"
import { sampleWindow } from "./quality.js"
import { z } from "zod"
import { workspaceFile } from "./artifacts.js"
import { room, type History } from "./history.js"
import { followUp, interrupted, processed, recordRequest, settle, type Receipt } from "./harness.js"
import { indexState } from "./hindsight.js"
import { job, learned } from "./learning.js"
import { memories } from "./memory.js"
import type { Plan } from "./registry.js"

export const revision = z.int().nonnegative()
export const memory = z.string().max(4096)
export const skill = z.string().max(4096)
export const assistantName = z
  .string()
  .trim()
  .max(16)
  .regex(/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]*$/u)
export const space = z.strictObject({
  version: z.literal(2),
  owner: z.string().optional(),
  revision,
  model: z.string().max(80),
  fallback: z.string().min(1).max(80).optional(),
  modelRevision: revision,
  chatSince: revision.optional(),
  replySince: revision.optional(),
  assistantName: assistantName.optional(),
  skill: skill.optional(),
  main: z.uuid().optional(),
  run: z
    .strictObject({ id: z.uuid(), folder: z.literal(true).optional(), binding: z.hex().length(64).optional(), room: z.uuid(), text: z.string().max(4096) })
    .optional(),
  index: indexState.optional(),
  samples: sampleWindow.optional(),
  insights: insights.optional(),
  practices: practices.optional(),
  reflectionOff: z.boolean().optional(),
  training: z.array(job).max(8).optional(),
  learned: z.array(learned).max(20).optional(),
  tasks: z.array(followUp).max(32).optional(),
  bindings: z.array(processed).max(128).optional(),
  completed: z.array(z.uuid()).max(128).optional(),
  memory,
  memories: memories.optional(),
  rooms: z.array(room),
  archive: z.array(z.uuid()).optional(),
  media: z.array(mediaEntry).max(32).optional(),
  files: z.array(workspaceFile).max(32),
})
export const storedSpace = z.discriminatedUnion("version", [
  space,
  space.extend({ version: z.literal(1), salt: z.hex().length(32), verifier: z.hex().length(64) }),
])

export type Workspace = z.infer<typeof space>

// Inspect only the recorded prefix. An unknown receipt must never restart a write.
export function folderRecovery(open: () => FolderStore, request: string, plan?: Plan) {
  const folderFiles: FolderEntry[] = []
  const folderSteps: string[] = []
  try {
    const store = open()
    for (let i = 0; i < (plan?.steps.length ?? 20); i++) {
      const result = store.receipt(request + ":" + i)
      if (!result) break
      const removed = plan?.steps[i]?.tool === "trash_file"
      if (!removed && !result.entry.directory) folderFiles.push(result.entry)
      folderSteps.push((removed ? "已移入回收站 " : result.conflict ? "已另存冲突副本 " : "已保存 ") + result.entry.path)
    }
  } catch { /* Keep only verifiable items. */ }
  return { folderFiles, folderSteps }
}

// Rehydrate facts from checkpoints only. This function has no executor.
export function recover(doc: Workspace, history: History, receipt: (plan: Plan) => boolean, memberId?: number,
  folders?: (request: string, plan?: Plan) => ReturnType<typeof folderRecovery>) {
  if (doc.run) {
    const run = doc.run
    let current = doc.rooms.find((r) => r.id === run.room)
    if (!current) {
      current = { id: run.room, title: run.text.slice(0, 48), messages: [] }
      doc.rooms.unshift(current)
    }
    current.messages.push(
      { role: "user", text: run.text },
      { role: "assistant", requestId: run.id, outcome: interrupted, text: "任务已中断，未自动重试。",
        ...(run.folder ? folders?.(run.id) : {}) },
    )
    delete current.plan
    delete current.pending
    history.compact(current)
    recordRequest(doc, run.id, run.binding)
    delete doc.run
  }
  for (const r of doc.rooms)
    if (r.committing) {
      const answer = r.messages.at(-1)!
      let done = r.applied ?? 0
      let status: Receipt = "uncertain"
      if (r.plan?.provider === "folder") {
        const recorded = folders?.(r.plan.id, r.plan)
        if (recorded) {
          Object.assign(answer, recorded)
          done = Math.max(done, recorded.folderSteps.length)
        }
        if (done === r.plan.steps.length) status = "applied"
        answer.text = "已确认完成 " + done + " 项个人目录变更。已中断，请核对目录，未自动重试。"
      } else if (r.plan?.provider === "team_chat") {
        status = receipt(r.plan) ? "applied" : "rejected"
        answer.text = status === "applied" ? "已在「团队沟通」发送私聊。" : "私聊未发送。"
      } else if (r.plan?.provider === "projects") {
        status = receipt(r.plan) ? "applied" : "rejected"
        answer.text = status === "applied" ? "已提交 " + r.plan.steps.length + " 项变更。" : "项目变更未提交。"
      } else if (r.plan?.provider === "memory") {
        // The memory and the finished decision are one atomic document.
        status = "rejected"
        answer.text = "记忆未保存。"
      } else if (answer.outcome?.effect === "accepted" || answer.outcome?.effect === "rejected") {
        status = answer.outcome.effect
        answer.text = status === "accepted" ? "已受理，请核对收件。" : "未受理。"
      } else if (done && done === r.plan?.steps.length) {
        status = "applied"
        answer.text = "已完成 " + done + " 项变更。"
      } else {
        answer.text = (done ? "已完成前 " + done + " 项。" : "") + "执行中断，请核实结果。未自动重试。"
      }
      settle(answer, r.plan, done, status)
      reflectReceipt(doc, r.id, r.plan, answer, memberId)
      delete r.applied
      delete r.committing
      delete r.plan
      delete r.pending
    }
  doc.revision++
}
